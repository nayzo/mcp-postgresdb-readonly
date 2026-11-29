import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import pg from "pg";
import { loadConfig } from "../dist/config.js";
import { Database } from "../dist/database.js";
import { startHttpServer } from "../dist/http/server.js";
import { mcpFactory } from "../dist/mcp.js";

const { PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE, TEST_DATABASE_URL } = process.env;
const ready = [PGHOST, PGPORT, PGUSER, PGPASSWORD, PGDATABASE, TEST_DATABASE_URL].every(Boolean);

test("PostgreSQL integration over real authenticated Streamable HTTP", {
  skip: ready ? false : "Set TEST_DATABASE_URL and the PG* connection variables for a disposable database.",
  timeout: 30_000,
}, async (t) => {
  const namespace = `mcp_test_${randomBytes(6).toString("hex")}`;
  const token = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("hex");
  // The fixture role can write to one table, so the tests exercise the read-only transaction itself.
  const fixture = new pg.Client({ connectionString: TEST_DATABASE_URL, connectionTimeoutMillis: 5_000 });
  await fixture.connect();
  t.after(async () => {
    try { await fixture.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE; DROP ROLE IF EXISTS ${namespace}`); }
    finally { await fixture.end(); }
  });
  assert.equal((await fixture.query("SELECT current_user = $1::text AND current_database() = $2::text AS same_target",
    [PGUSER, PGDATABASE])).rows[0].same_target, true, "Point both variable formats to the same disposable database.");
  await fixture.query(`
    CREATE ROLE ${namespace} LOGIN PASSWORD '${password}';
    CREATE SCHEMA ${namespace};
    CREATE TABLE ${namespace}.example (id integer PRIMARY KEY, label text NOT NULL);
    INSERT INTO ${namespace}.example VALUES (1, 'one'), (2, 'two'), (3, 'three');
    CREATE FUNCTION ${namespace}.write_fixture() RETURNS integer LANGUAGE sql VOLATILE AS
      $$ INSERT INTO ${namespace}.example VALUES (4, 'four') RETURNING id $$;
    GRANT USAGE ON SCHEMA ${namespace} TO ${namespace};
    GRANT SELECT, INSERT ON ${namespace}.example TO ${namespace};
  `);

  const config = loadConfig({
    POSTGRES_TEST_HOST: PGHOST,
    POSTGRES_TEST_PORT: PGPORT,
    POSTGRES_TEST_USER: namespace,
    POSTGRES_TEST_PASSWORD: password,
    POSTGRES_TEST_DATABASE: PGDATABASE,
    POSTGRES_TEST_SCHEMA: namespace,
    POSTGRES_TEST_SSL: "false",
    MAX_ROWS: "2",
    QUERY_TIMEOUT_MS: "500",
    PORT: "3000",
    MCP_AUTH_TOKEN: token,
  });
  const db = new Database(config);
  t.after(() => db.close());
  const server = await startHttpServer({ ...config.http, port: 0 }, mcpFactory(config, db), config.timeoutMs);
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const client = new Client({ name: "postgres-integration", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.address().port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));

  const invoke = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: { env: "test", ...args } });
    return { isError: result.isError === true, data: JSON.parse(result.content[0].text) };
  };
  const query = (sql, params) => invoke("query", { sql, params });

  await t.test("discovers schemas, tables and columns through MCP", async () => {
    const schemas = await invoke("list-schemas");
    assert.ok(schemas.data.some((row) => row.schema_name === namespace && row.table_count === "1"));
    const tables = await invoke("list-tables");
    assert.deepEqual(tables.data, [{ table_schema: namespace, table_name: "example", column_count: "2" }]);
    const columns = await invoke("describe-table", { table: "example" });
    assert.deepEqual(columns.data.map((column) => [column.column_name, column.data_type]), [["id", "integer"], ["label", "text"]]);
  });

  await t.test("binds parameters and returns fields even for an empty result", async () => {
    const bound = await query(`SELECT id, label FROM ${namespace}.example WHERE id = $1`, [2]);
    assert.deepEqual(bound.data, {
      rowCount: 1, rows: [{ id: 2, label: "two" }], fields: [{ name: "id", dataTypeID: 23 }, { name: "label", dataTypeID: 25 }],
      truncated: false,
    });
    const empty = await query(`SELECT id FROM ${namespace}.example WHERE id = $1`, [0]);
    assert.equal(empty.data.rowCount, 0);
    assert.deepEqual(empty.data.fields, [{ name: "id", dataTypeID: 23 }]);
  });

  await t.test("enforces row limits regardless of SQL and bounds the response size", async () => {
    const limited = await query(`SELECT id, 'LIMIT' AS literal FROM ${namespace}.example ORDER BY id LIMIT 100`);
    assert.equal(limited.data.rowCount, 2);
    assert.equal(limited.data.truncated, true);
    const exact = await query(`SELECT id FROM ${namespace}.example ORDER BY id LIMIT 2`);
    assert.equal(exact.data.truncated, false);
    const wide = await query("SELECT repeat('a', 1048576) AS large_value");
    assert.equal(wide.data.rowCount, 0);
    assert.equal(wide.data.truncated, true);
  });

  await t.test("sets both read-only flags and PostgreSQL rejects writes from a SELECT function", async () => {
    const flags = await query(`SELECT current_setting('transaction_read_only') AS current_mode,
      current_setting('default_transaction_read_only') AS default_mode`);
    assert.deepEqual(flags.data.rows, [{ current_mode: "on", default_mode: "on" }]);
    const denied = await query(`SELECT ${namespace}.write_fixture()`);
    assert.equal(denied.isError, true);
    assert.equal(denied.data.error, "READ_ONLY");
    assert.equal(await fixture.query(`SELECT id FROM ${namespace}.example WHERE id = 4`).then((r) => r.rowCount), 0);
  });

  await t.test("rejects an administrative connection before running user SQL", async () => {
    const elevated = new Database({ ...config, databases: new Map([["test", {
      ...config.databases.get("test"), user: PGUSER, password: PGPASSWORD,
    }]]) });
    try {
      await assert.rejects(elevated.read("test", "SELECT 1", [], new AbortController().signal), { code: "ROLE" });
    } finally {
      await elevated.close();
    }
  });

  await t.test("reads across cursor batches and stops at the configured row cap", async () => {
    const batched = new Database({ ...config, maxRows: 32 });
    try {
      const result = await batched.read("test", "SELECT id FROM generate_series(1, 40) AS id", [], new AbortController().signal);
      assert.equal(result.rows.length, 32);
      assert.deepEqual(result.rows.at(-1), { id: 32 });
      assert.deepEqual(result.fields, [{ name: "id", dataTypeID: 23 }]);
      assert.equal(result.truncated, true);
    } finally {
      await batched.close();
    }
  });

  await t.test("rolls back and clears session-level settings before pool reuse", async () => {
    const configured = await query("SELECT set_config('application_name', 'transient-application', false) AS value");
    assert.deepEqual(configured.data.rows, [{ value: "transient-application" }]);
    assert.deepEqual((await query("SELECT current_setting('application_name') AS value")).data.rows,
      [{ value: "mcp-postgresdb-readonly" }]);
  });

  await t.test("PostgreSQL errors are redacted and timeouts do not taint later calls", async () => {
    const privateMarker = "private-value-for-test";
    const invalid = await query("SELECT $1::text::integer", [privateMarker]);
    assert.equal(invalid.data.error, "DATABASE");
    assert.ok(!JSON.stringify(invalid).includes(privateMarker));
    const slow = await query("SELECT pg_sleep(3)");
    assert.equal(slow.data.error, "TIMEOUT");
    assert.deepEqual((await query("SELECT 1 AS value")).data.rows, [{ value: 1 }]);
  });
});
