import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import info from "../package.json" with { type: "json" };
import { IDENTIFIER_BYTES, PARAM_BYTES, PARAM_COUNT, RESPONSE_BYTES, SQL_BYTES, type Config } from "./config.js";
import type { Database } from "./database.js";
import { databaseError, ToolError } from "./errors.js";
import { rateLimiter } from "./rate-limit.js";
import { assertReadOnlySelect } from "./sql.js";

// Do not include unrecognized property names or values in validation errors.
const strict = <Shape extends z.ZodRawShape>(shape: Shape) => z.strictObject(shape, {
  error: (issue) => issue.code === "unrecognized_keys" ? "Unexpected arguments." : undefined,
});

function boundedString(maxBytes: number) {
  return z.string().max(maxBytes).refine(
    (value) => !value.includes("\0") && Buffer.byteLength(value) <= maxBytes,
    `Use at most ${maxBytes} UTF-8 bytes and no NUL characters.`,
  );
}

const identifier = boundedString(IDENTIFIER_BYTES).min(1).refine((value) => value.trim().length > 0,
  "Identifier must not be blank.");
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: true };

const userSchema = `NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
  AND left(table_schema, 8) <> 'pg_temp_' AND left(table_schema, 14) <> 'pg_toast_temp_'`;

function output(data: unknown, truncated = false): CallToolResult {
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > RESPONSE_BYTES) {
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify({
        error: "RESULT_SIZE", message: "Result metadata is too large. Select fewer columns.",
      }) }],
    };
  }
  const content: CallToolResult["content"] = [{ type: "text", text }];
  if (truncated) content.push({ type: "text", text: "Result truncated by the server's row or size limit." });
  return { content };
}

export function mcpFactory(config: Config, database: Database): () => McpServer {
  const allowedEnvironments = [...config.databases.keys()];
  const env = z.enum(allowedEnvironments, { error: "Choose a configured environment." });
  const schema = identifier.optional().describe("Schema name, or use the configured default.");
  const allow = rateLimiter(config.rateLimit);

  async function run(tool: () => Promise<CallToolResult>): Promise<CallToolResult> {
    try {
      if (!allow()) throw new ToolError("RATE_LIMIT");
      return await tool();
    } catch (error) {
      const { code, message } = databaseError(error);
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: code, message }) }] };
    }
  }

  return () => {
    const server = new McpServer({ name: info.name, version: info.version }, { maxToolInputElements: 128 });

    server.registerTool("list-environments", {
      description: "List the names of configured PostgreSQL environments.",
      inputSchema: strict({}),
      annotations,
    }, () => output(allowedEnvironments.map((name) => ({ name, readOnly: true }))));

    server.registerTool("query", {
      description: "Run one read-only PostgreSQL SELECT. Use schema-qualified names and bind values with $1, $2, and so on.",
      inputSchema: strict({
        env,
        sql: boundedString(SQL_BYTES).min(1).describe("A single PostgreSQL SELECT statement."),
        params: z.array(z.union([boundedString(PARAM_BYTES), z.number(), z.boolean(), z.null()]))
          .max(PARAM_COUNT).optional().describe("Values for the positional parameters."),
      }),
      annotations,
    }, ({ env, sql, params }, { signal }) => run(async () => {
      await assertReadOnlySelect(sql);
      const result = await database.read(env, sql, params ?? [], signal);
      return output({ rowCount: result.rows.length, ...result });
    }));

    server.registerTool("list-tables", {
      description: "List visible base tables and their column counts.",
      inputSchema: strict({ env, schema }),
      annotations,
    }, ({ env, schema }, { signal }) => run(async () => {
      const selected = schema ?? config.databases.get(env)?.schema ?? null;
      const result = await database.read(env, `
        SELECT t.table_schema, t.table_name,
          (SELECT count(*) FROM information_schema.columns AS c
           WHERE c.table_schema = t.table_schema AND c.table_name = t.table_name) AS column_count
        FROM information_schema.tables AS t
        WHERE ($1::text IS NOT NULL AND t.table_schema = $1 OR $1 IS NULL AND t.table_schema ${userSchema})
          AND t.table_type = 'BASE TABLE'
        ORDER BY t.table_schema, t.table_name`, [selected], signal);
      return output(result.rows, result.truncated);
    }));

    server.registerTool("describe-table", {
      description: "Describe the columns, types, nullability and defaults of a visible table.",
      inputSchema: strict({ env, table: identifier, schema }),
      annotations,
    }, ({ env, table, schema }, { signal }) => run(async () => {
      const selected = schema ?? config.databases.get(env)?.schema ?? null;
      const result = await database.read(env, `
        SELECT table_schema, column_name, data_type, character_maximum_length,
          numeric_precision, numeric_scale, is_nullable, column_default
        FROM information_schema.columns
        WHERE ($1::text IS NOT NULL AND table_schema = $1 OR $1 IS NULL AND table_schema ${userSchema})
          AND table_name = $2
        ORDER BY table_schema, ordinal_position`, [selected, table], signal);
      return output(result.rows, result.truncated);
    }));

    server.registerTool("list-schemas", {
      description: "List visible user-defined schemas and their base table counts.",
      inputSchema: strict({ env }),
      annotations,
    }, ({ env }, { signal }) => run(async () => {
      const result = await database.read(env, `
        SELECT s.schema_name,
          (SELECT count(*) FROM information_schema.tables AS t
           WHERE t.table_schema = s.schema_name AND t.table_type = 'BASE TABLE') AS table_count
        FROM information_schema.schemata AS s
        WHERE s.schema_name NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
          AND left(s.schema_name, 8) <> 'pg_temp_' AND left(s.schema_name, 14) <> 'pg_toast_temp_'
        ORDER BY s.schema_name`, [], signal);
      return output(result.rows, result.truncated);
    }));

    return server;
  };
}
