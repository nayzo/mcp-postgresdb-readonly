import pg, { type FieldDef, type PoolClient } from "pg";
import Cursor from "pg-cursor";
import { CONNECT_TIMEOUT_MS, RESPONSE_BYTES, type Config, type Environment } from "./config.js";
import { databaseError, ToolError } from "./errors.js";

export type Param = string | number | boolean | null;
type Row = Record<string, unknown>;

const cursorTypes = {
  getTypeParser: ((oid: number, format: "text" | "binary" = "text") => {
    const parse = pg.types.getTypeParser(oid, format);
    return (value: string | Buffer): unknown => {
      // A decoder must not throw from the driver's row event handler.
      try { return parse(value); }
      catch { return value.toString(); }
    };
  }) as typeof pg.types.getTypeParser,
};

export interface Rows {
  rows: Row[];
  fields: Pick<FieldDef, "name" | "dataTypeID">[];
  truncated: boolean;
}

// Reserve space for the result envelope and field metadata.
const ROW_BYTES = RESPONSE_BYTES - 65_536;
const BATCH_ROWS = 16;

function readBatch(cursor: Cursor<Row>, limit: number) {
  return new Promise<{ rows: Row[]; fields: FieldDef[] }>((resolve, reject) => {
    cursor.read(limit, (error, rows, result) => {
      if (error) reject(error);
      else resolve({ rows, fields: result?.fields ?? [] });
    });
  });
}

export class Database {
  readonly #pools = new Map<Environment, pg.Pool>();

  constructor(private readonly config: Config) {
    for (const [name, db] of config.databases) {
      const pool = new pg.Pool({
        host: db.host,
        port: db.port,
        database: db.database,
        user: db.user,
        password: db.password,
        ssl: db.ssl ? { rejectUnauthorized: true } : false,
        application_name: "mcp-postgresdb-readonly",
        max: 5,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        idleTimeoutMillis: 30_000,
        options: [
          "-c default_transaction_read_only=on",
          "-c standard_conforming_strings=on",
          "-c client_encoding=UTF8",
          `-c statement_timeout=${config.timeoutMs}`,
          `-c lock_timeout=${config.timeoutMs}`,
          `-c idle_in_transaction_session_timeout=${config.timeoutMs}`,
        ].join(" "),
      });
      pool.on("error", () => console.error("An idle PostgreSQL connection was closed."));
      this.#pools.set(name, pool);
    }
  }

  async read(env: Environment, sql: string, params: Param[], signal: AbortSignal): Promise<Rows> {
    const pool = this.#pools.get(env);
    if (!pool) throw new ToolError("CONNECTION");
    if (signal.aborted) throw new ToolError("CANCELLED");

    const client = await pool.connect().catch(() => { throw new ToolError("CONNECTION"); });
    const deadline = AbortSignal.timeout(this.config.timeoutMs + 1_000);
    const stop = AbortSignal.any([signal, deadline]);
    const cancelled = () => new ToolError(deadline.aborted ? "TIMEOUT" : "CANCELLED");
    let onAbort!: () => void;
    let onError!: (error: Error) => void;
    const interrupted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(cancelled());
      onError = () => reject(new ToolError("CONNECTION"));
      stop.addEventListener("abort", onAbort, { once: true });
      client.on("error", onError);
    });

    let reusable = false;
    try {
      if (stop.aborted) throw cancelled();
      const result = await Promise.race([interrupted, this.#readTransaction(client, sql, params)]);
      reusable = true;
      return result;
    } catch (error) {
      throw databaseError(error);
    } finally {
      stop.removeEventListener("abort", onAbort);
      client.removeListener("error", onError);
      // A failed, cancelled or disconnected transaction is rolled back when the connection closes.
      client.release(!reusable);
    }
  }

  async #readTransaction(client: PoolClient, sql: string, params: Param[]): Promise<Rows> {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    // This first read fixes the snapshot before any caller-controlled expression is planned.
    const role = await client.query<{ elevated: boolean }>(`
      SELECT EXISTS (
        SELECT FROM pg_catalog.pg_roles
        WHERE (rolsuper OR rolreplication OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolname IN (
          'pg_read_server_files', 'pg_write_server_files', 'pg_execute_server_program',
          'pg_signal_backend', 'pg_signal_autovacuum_worker', 'pg_checkpoint', 'pg_maintain', 'pg_create_subscription'
        )) AND pg_catalog.pg_has_role(session_user, oid, 'MEMBER')
      ) AS elevated`);
    if (role.rows[0]?.elevated !== false) throw new ToolError("ROLE");

    // A portal uses PostgreSQL's extended protocol, which parses exactly one statement.
    const cursor = client.query(new Cursor<Row>(sql, params, { types: cursorTypes }));
    const result: Rows = { rows: [], fields: [], truncated: false };
    let bytes = 0;
    let firstBatch = true;
    while (!result.truncated) {
      const requested = Math.min(BATCH_ROWS, this.config.maxRows - result.rows.length + 1);
      const batch = await readBatch(cursor, requested);
      if (firstBatch) {
        result.fields = batch.fields.map(({ name, dataTypeID }) => ({ name, dataTypeID }));
        firstBatch = false;
      }
      for (const row of batch.rows) {
        bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (result.rows.length === this.config.maxRows || bytes > ROW_BYTES) {
          result.truncated = true;
          break;
        }
        result.rows.push(row);
      }
      if (batch.rows.length < requested) break;
    }

    await cursor.close();
    await client.query("ROLLBACK");
    // Reset session state (including advisory locks and session settings) before reuse.
    await client.query("DISCARD ALL");
    return result;
  }

  async close(): Promise<void> {
    await Promise.all([...this.#pools.values()].map((pool) => pool.end()));
  }
}
