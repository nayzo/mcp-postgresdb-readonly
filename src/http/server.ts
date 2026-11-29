import { timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import express, { type ErrorRequestHandler, type Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { CONNECT_TIMEOUT_MS, HTTP_BODY_BYTES, headerHostname, type HttpConfig } from "../config.js";

function httpError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", id: null, error: { code, message } });
}

export async function startHttpServer(
  config: HttpConfig,
  createMcpServer: () => McpServer,
  queryTimeoutMs: number,
): Promise<Server> {
  const app = express();
  app.disable("x-powered-by");
  app.set("strict routing", true);
  app.set("case sensitive routing", true);
  const expected = config.token ? Buffer.from(`Bearer ${config.token}`) : undefined;

  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    const hostname = headerHostname(req.headers.host);
    if (!hostname || !config.allowedHosts.has(hostname) || req.headers.origin !== undefined) {
      httpError(res, 403, -32000, "Host or Origin not allowed.");
      return;
    }
    next();
  });

  app.get("/health", (_req, res) => { res.json({ status: "ok" }); });

  app.all("/mcp", (req, res, next) => {
    if (expected) {
      const supplied = Buffer.from(req.headers.authorization ?? "");
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        res.set("WWW-Authenticate", "Bearer");
        httpError(res, 401, -32000, "Authentication required.");
        return;
      }
    } else if (req.socket.remoteAddress !== "127.0.0.1" && req.socket.remoteAddress !== "::1") {
      httpError(res, 403, -32000, "Loopback clients only.");
      return;
    }
    if (req.method !== "POST") {
      res.set("Allow", "POST");
      httpError(res, 405, -32000, "Only POST is supported in stateless mode.");
      return;
    }
    if (!req.is("application/json")) {
      httpError(res, 415, -32000, "Content-Type must be application/json.");
      return;
    }
    const version = req.headers["mcp-protocol-version"];
    if (version !== undefined && (typeof version !== "string" || !SUPPORTED_PROTOCOL_VERSIONS.includes(version))) {
      httpError(res, 400, -32000, "Unsupported MCP protocol version.");
      return;
    }
    next();
  });

  app.post("/mcp", express.json({ limit: HTTP_BODY_BYTES, inflate: false }), async (req, res) => {
    if (Array.isArray(req.body) || req.body === undefined) {
      httpError(res, 400, -32600, "Send one JSON-RPC message.");
      return;
    }

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    const mcp = createMcpServer();
    try {
      await mcp.connect(transport);
      res.once("close", () => { void mcp.close().catch(() => {}); });
      if (res.destroyed) {
        await mcp.close();
        return;
      }
      await transport.handleRequest(req, res, req.body);
    } catch {
      await mcp.close().catch(() => {});
      if (!res.headersSent && !res.destroyed) httpError(res, 500, -32603, "MCP request failed.");
      else if (!res.writableEnded) res.destroy();
    }
  });

  app.use((_req, res) => { httpError(res, 404, -32000, "Not found."); });
  // Express requires all four parameters to recognize error middleware.
  const handleError: ErrorRequestHandler = (error: { status?: number }, _req, res, _next) => {
    if (res.headersSent || res.destroyed) {
      res.destroy();
    } else if (error.status === 413) {
      httpError(res, 413, -32000, "Request body is too large.");
    } else if (error.status === 415) {
      httpError(res, 415, -32000, "Unsupported encoding.");
    } else if (error.status === 400) {
      httpError(res, 400, -32700, "Invalid JSON request body.");
    } else {
      httpError(res, 500, -32603, "MCP request failed.");
    }
  };
  app.use(handleError);

  const server = createServer({
    maxHeaderSize: 8_192,
    headersTimeout: 5_000,
    requestTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
    keepAliveTimeout: 5_000,
  }, app);
  server.maxConnections = 128;
  server.setTimeout(10_000 + CONNECT_TIMEOUT_MS + queryTimeoutMs);

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}
