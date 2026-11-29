import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HTTP_BODY_BYTES, loadConfig } from "../dist/config.js";
import { Database } from "../dist/database.js";
import { startHttpServer } from "../dist/http/server.js";
import { mcpFactory } from "../dist/mcp.js";

const settings = {
  POSTGRES_TEST_HOST: "127.0.0.1",
  POSTGRES_TEST_USER: "fixture-reader",
  POSTGRES_TEST_DATABASE: "fixture-database",
  POSTGRES_TEST_PASSWORD: "fixture-password",
  POSTGRES_TEST_SSL: "false",
};
const tools = ["describe-table", "list-environments", "list-schemas", "list-tables", "query"];
const environments = [{ name: "test", readOnly: true }];

test("compiled stdio bin works with the SDK and exposes no connection details", { timeout: 10_000 }, async (t) => {
  const client = new Client({ name: "stdio-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
    env: settings,
    stderr: "pipe",
  });
  t.after(() => client.close());
  let stderr = "";
  transport.stderr.on("data", (chunk) => { stderr += chunk; });
  await client.connect(transport);
  const { tools: listed } = await client.listTools();
  assert.deepEqual(listed.map(({ name }) => name).sort(), tools);
  assert.ok(listed.every(({ inputSchema, annotations }) => inputSchema.additionalProperties === false && annotations.readOnlyHint));
  const result = await client.callTool({ name: "list-environments" });
  assert.deepEqual(JSON.parse(result.content[0].text), environments);
  assert.doesNotMatch(stderr, /fixture-(reader|password|database)/);

  const invalid = [
    { env: "fixture-password", sql: "SELECT 1" },
    { env: "test", sql: "SELECT 1", "fixture-password": true },
    { env: "test", sql: "SELECT 1", params: [{ secret: true }] },
    { env: "test", sql: "x".repeat(16_385) },
    { env: "test", sql: "SELECT 1", params: Array(17).fill(null) },
  ];
  for (const args of invalid) {
    const denied = await client.callTool({ name: "query", arguments: args });
    assert.equal(denied.isError, true);
    assert.doesNotMatch(JSON.stringify(denied), /fixture-password/);
  }
});

function post(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("real Streamable HTTP endpoint applies authentication, request limits and DNS rebinding protection", { timeout: 15_000 }, async (t) => {
  const token = randomBytes(32).toString("hex");
  const config = loadConfig({ ...settings, PORT: "3000", MCP_AUTH_TOKEN: token, RATE_LIMIT_PER_MINUTE: "1" });
  const db = new Database(config);
  const server = await startHttpServer({ ...config.http, port: 0 }, mcpFactory(config, db), config.timeoutMs);
  t.after(async () => {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await db.close();
  });
  const { address, port } = server.address();
  assert.equal(address, "127.0.0.1");
  assert.equal(server.requestTimeout, 10_000);
  assert.equal(server.headersTimeout, 5_000);
  const base = `http://127.0.0.1:${port}`;
  const url = new URL("/mcp", base);
  const headers = { Authorization: `Bearer ${token}` };
  const json = { ...headers, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

  const health = await fetch(`${base}/health`);
  assert.deepEqual(await health.json(), { status: "ok" });
  assert.equal(health.headers.get("cache-control"), "no-store");
  assert.equal((await fetch(url, { method: "GET", headers })).status, 405);
  assert.equal((await fetch(url, { method: "DELETE", headers })).status, 405);
  assert.equal((await fetch(`${base}/MCP`, { method: "POST", headers })).status, 404);
  assert.equal((await post(url, "invalid", { "Content-Type": "application/json" })).status, 401);
  assert.equal((await post(url, "{}", { ...json, Authorization: "Bearer " + "x".repeat(64) })).status, 401);
  assert.equal((await post(url, "{}", { ...json, Host: "unlisted.example.com" })).status, 403);
  assert.equal((await post(url, "{}", { ...json, Origin: "https://unlisted.example.com" })).status, 403);
  assert.equal((await post(url, "{}", { ...json, "Content-Type": "text/plain" })).status, 415);
  assert.equal((await post(url, "{}", { ...json, "Content-Encoding": "gzip" })).status, 415);
  assert.equal((await post(url, "[{}]", json)).status, 400);
  assert.equal((await post(url, "x".repeat(HTTP_BODY_BYTES + 1), json)).status, 413);
  const malformed = await post(url, `{ "private": "${token}"`, json);
  assert.equal(malformed.status, 400);
  assert.ok(!malformed.text.includes(token));
  const unsupported = await post(url, "{}", { ...json, "MCP-Protocol-Version": token });
  assert.equal(unsupported.status, 400);
  assert.ok(!unsupported.text.includes(token));

  const client = new Client({ name: "http-test", version: "1.0.0" });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  assert.deepEqual((await client.listTools()).tools.map(({ name }) => name).sort(), tools);
  const result = await client.callTool({ name: "list-environments", arguments: {} });
  assert.deepEqual(JSON.parse(result.content[0].text), environments);
  const invalid = await client.callTool({ name: "query", arguments: { env: "test", sql: "UPDATE sample SET value = 1" } });
  assert.equal(JSON.parse(invalid.content[0].text).error, "READ_ONLY");
  const limited = await client.callTool({ name: "list-tables", arguments: { env: "test" } });
  assert.equal(JSON.parse(limited.content[0].text).error, "RATE_LIMIT");
});
