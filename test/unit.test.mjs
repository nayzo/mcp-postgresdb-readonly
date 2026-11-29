import assert from "node:assert/strict";
import test from "node:test";
import { headerHostname, loadConfig, SQL_BYTES } from "../dist/config.js";
import { databaseError } from "../dist/errors.js";
import { rateLimiter } from "../dist/rate-limit.js";
import { assertReadOnlySelect } from "../dist/sql.js";

const settings = {
  POSTGRES_TEST_HOST: "127.0.0.1",
  POSTGRES_TEST_USER: "reader",
  POSTGRES_TEST_PASSWORD: "fixture-password",
  POSTGRES_TEST_DATABASE: "sample",
};

test("configuration enables only named connections and defaults to stdio with verified TLS", () => {
  const config = loadConfig(settings);
  assert.deepEqual([...config.databases.keys()], ["test"]);
  assert.equal(config.databases.get("test").port, 5432);
  assert.equal(config.databases.get("test").ssl, true);
  assert.equal(config.http, undefined);
  assert.throws(() => loadConfig({}), /at least one POSTGRES/);
});

test("invalid configuration names the setting without echoing its value", () => {
  for (const variable of ["PORT", "MAX_ROWS", "QUERY_TIMEOUT_MS", "POSTGRES_TEST_PORT", "POSTGRES_TEST_SSL"]) {
    const invalid = "22fixture-secret";
    assert.throws(() => loadConfig({ ...settings, [variable]: invalid }), (error) => {
      assert.ok(error.message.includes(variable));
      assert.ok(!error.message.includes(invalid));
      return true;
    });
  }
});

test("HTTP requires explicit opt-in, binds to loopback by default and requires auth for other hosts", () => {
  const config = loadConfig({ ...settings, PORT: "3000" });
  assert.equal(config.http.host, "127.0.0.1");
  assert.throws(() => loadConfig({ ...settings, PORT: "3000", MCP_HTTP_HOST: "0.0.0.0" }), /MCP_AUTH_TOKEN is required/);
  assert.throws(() => loadConfig({ ...settings, PORT: "3000", MCP_ALLOWED_HOSTS: "mcp.example.com" }), /requires MCP_AUTH_TOKEN/);
  const token = "a".repeat(64);
  assert.throws(() => loadConfig({ ...settings, PORT: "3000", MCP_AUTH_TOKEN: "short" }), /MCP_AUTH_TOKEN must be/);
  assert.ok(loadConfig({ ...settings, PORT: "3000", MCP_AUTH_TOKEN: token,
    MCP_ALLOWED_HOSTS: " MCPP.Example.com " }).http.allowedHosts.has("mcpp.example.com"));
  assert.equal(headerHostname("[::1]:3000"), "[::1]");
  assert.equal(headerHostname("example.com:3000"), "example.com");
  assert.equal(headerHostname("invalid/path"), undefined);
});

test("SQL parser accepts read-only syntax, nested comments, literals and bound parameters", async () => {
  for (const sql of ["SELECT $1::text", "/* outer /* inner */ outer */ SELECT 'LIMIT; DELETE --' AS value;",
    "WITH items(n) AS (VALUES (1), (2)) SELECT n FROM items ORDER BY n", "SELECT 1 UNION ALL SELECT 2"]) {
    await assertReadOnlySelect(sql);
  }
});

test("SQL parser rejects writes, locking reads, transaction statements and multiple statements", async () => {
  for (const sql of ["UPDATE sample SET value = 1", "WITH changed AS (DELETE FROM sample RETURNING *) SELECT * FROM changed",
    "SELECT 1 INTO sample", "SELECT * FROM sample FOR UPDATE", "BEGIN", "EXPLAIN ANALYZE SELECT 1", "SELECT 1; SELECT 2"]) {
    await assert.rejects(assertReadOnlySelect(sql), { code: "READ_ONLY" });
  }
  for (const sql of ["SELECT FROM", "SELECT \0", " ", "SELECT " + "x".repeat(SQL_BYTES)]) {
    await assert.rejects(assertReadOnlySelect(sql), { code: "INVALID_SQL" });
  }
});

test("database errors map to actionable categories without exposing driver details", () => {
  assert.equal(databaseError({ code: "25006", message: "fixture-secret" }).code, "READ_ONLY");
  const error = databaseError(new Error("fixture-secret"));
  assert.equal(error.code, "DATABASE");
  assert.doesNotMatch(error.message, /fixture-secret/);
});

test("rate limiting expires accepted requests at the sliding-window boundary", () => {
  let now = 0;
  const allow = rateLimiter(2, () => now);
  assert.ok(allow());
  now = 60;
  assert.ok(allow());
  now = 59_999;
  assert.equal(allow(), false);
  now = 60_000;
  assert.ok(allow());
  assert.equal(allow(), false);
});
