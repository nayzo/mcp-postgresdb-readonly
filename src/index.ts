#!/usr/bin/env node

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import info from "../package.json" with { type: "json" };
import { ConfigError, HTTP_BODY_BYTES, loadConfig } from "./config.js";
import { Database } from "./database.js";
import { startHttpServer } from "./http/server.js";
import { mcpFactory } from "./mcp.js";

async function main(): Promise<void> {
  if (process.argv[2] === "--version") {
    console.log(info.version);
    return;
  }
  if (process.argv[2] === "--help") {
    console.log("Usage: mcp-postgresdb-readonly [--version]\nConfigure a POSTGRES_* connection and optionally set PORT for HTTP.");
    return;
  }
  if (process.argv.length > 2) throw new ConfigError("Unexpected command-line arguments. Use --help.");

  const config = loadConfig(process.env);
  const database = new Database(config);
  const createMcpServer = mcpFactory(config, database);
  let close: () => Promise<void>;
  try {
    if (config.http) {
      const server = await startHttpServer(config.http, createMcpServer, config.timeoutMs);
      close = () => new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
      console.error("PostgreSQL read-only MCP server started (HTTP).");
    } else {
      const server = createMcpServer();
      await server.connect(new StdioServerTransport(undefined, undefined, { maxBufferSize: HTTP_BODY_BYTES }));
      close = () => server.close();
      console.error("PostgreSQL read-only MCP server started (stdio).");
    }
  } catch {
    await database.close();
    throw new ConfigError(config.http ? "Could not start the HTTP listener. Check PORT and MCP_HTTP_HOST." :
      "Could not start the stdio transport.");
  }

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    try {
      await close();
      await database.close();
    } catch {
      console.error("Could not close the server cleanly.");
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  if (!config.http) process.stdin.once("end", shutdown);
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError ? error.message : "Could not start the MCP server.");
  process.exitCode = 1;
});
