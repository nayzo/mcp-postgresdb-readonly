# Changelog

## [1.0.0]

### Breaking changes

- The package is now `@nayzo/mcp-postgresdb-readonly` and requires Node.js 22.12 or later. The executable remains `mcp-postgresdb-readonly`.
- Configuration comes from the process environment. To load a local file explicitly, use `node --env-file=.env dist/index.js`; Docker Compose still loads `.env`.
- PostgreSQL TLS verifies certificates and hostnames. Use a dedicated non-administrative database role.
- HTTP binds to loopback by default. Non-loopback listeners require a bearer token, and reverse proxies need an allowlisted Host header. HTTP uses stateless JSON responses with one JSON-RPC message per POST.
- `query` accepts one read-only `SELECT`, including read-only CTEs. It rejects locking reads and caps results even with an explicit SQL `LIMIT`. `rowCount` counts returned rows; `truncated` marks an incomplete result.
- `list-environments` returns only logical names and their read-only status. Table and column listings consistently include `table_schema`. `/health` reports liveness only.

### Added

- PostgreSQL read-only transactions, SQL syntax validation, bounded result fetching and safer diagnostics.
- Unit tests and MCP integration tests against real HTTP and PostgreSQL 17.
- GitHub Actions for Node 22 and 24, npm Trusted Publishing, and a non-root Docker image.
- MIT license and client configuration examples.

## [0.1.0]

- Initial tagged release, with PostgreSQL discovery and querying over stdio and Streamable HTTP.

[1.0.0]: https://github.com/nayzo/mcp-postgresdb-readonly/compare/v0.1.0...v1.0.0
[0.1.0]: https://github.com/nayzo/mcp-postgresdb-readonly/releases/tag/v0.1.0
