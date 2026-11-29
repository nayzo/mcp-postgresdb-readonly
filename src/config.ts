import { isIP } from "node:net";

const names = ["staging", "test", "prod"] as const;
export type Environment = (typeof names)[number];

export interface DatabaseConfig {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  schema?: string;
  ssl: boolean;
}

export interface HttpConfig {
  host: string;
  port: number;
  token?: string;
  allowedHosts: ReadonlySet<string>;
}

const localhostNames = ["localhost", "127.0.0.1", "[::1]"];
// A hostname (including bracketed IPv6), optionally followed by a port.
const authority = /^(\[[a-f0-9:]+\]|[a-z0-9.-]+)(?::[0-9]{1,5})?$/i;

export function headerHostname(value: string | undefined): string | undefined {
  return value?.match(authority)?.[1]?.toLowerCase();
}

export const SQL_BYTES = 16_384;
export const PARAM_BYTES = 4_096;
export const PARAM_COUNT = 16;
export const IDENTIFIER_BYTES = 63;
export const RESPONSE_BYTES = 1_048_576;
export const HTTP_BODY_BYTES = 131_072;
export const CONNECT_TIMEOUT_MS = 5_000;

export interface Config {
  databases: ReadonlyMap<Environment, DatabaseConfig>;
  rateLimit: number;
  timeoutMs: number;
  maxRows: number;
  http?: HttpConfig;
}

export class ConfigError extends Error {}

function integer(input: NodeJS.ProcessEnv, name: string, fallback: number, max: number): number {
  const raw = input[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new ConfigError(`${name} must be an integer from 1 to ${max}.`);
  }
  return value;
}

function required(input: NodeJS.ProcessEnv, name: string): string {
  const value = input[name];
  if (!value?.trim()) throw new ConfigError(`${name} is required.`);
  return value;
}

export function loadConfig(input: NodeJS.ProcessEnv): Config {
  const databases = new Map<Environment, DatabaseConfig>();
  for (const name of names) {
    const prefix = `POSTGRES_${name.toUpperCase()}`;
    if (!input[`${prefix}_HOST`]) continue;

    const ssl = input[`${prefix}_SSL`] ?? "true";
    if (ssl !== "true" && ssl !== "false") {
      throw new ConfigError(`${prefix}_SSL must be true or false.`);
    }
    const schema = input[`${prefix}_SCHEMA`] || undefined;
    if (schema && (schema.includes("\0") || Buffer.byteLength(schema) > IDENTIFIER_BYTES)) {
      throw new ConfigError(`${prefix}_SCHEMA must be a valid PostgreSQL identifier.`);
    }

    databases.set(name, {
      host: required(input, `${prefix}_HOST`),
      port: integer(input, `${prefix}_PORT`, 5432, 65535),
      database: required(input, `${prefix}_DATABASE`),
      user: required(input, `${prefix}_USER`),
      password: required(input, `${prefix}_PASSWORD`),
      schema,
      ssl: ssl === "true",
    });
  }
  if (databases.size === 0) throw new ConfigError("Configure at least one POSTGRES_* connection.");

  let http: HttpConfig | undefined;
  if (input.PORT !== undefined) {
    const port = integer(input, "PORT", 3000, 65535);
    const host = input.MCP_HTTP_HOST ?? "127.0.0.1";
    if (!isIP(host)) throw new ConfigError("MCP_HTTP_HOST must be an IP address.");
    const token = input.MCP_AUTH_TOKEN;
    if (token !== undefined && !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) {
      throw new ConfigError("MCP_AUTH_TOKEN must be 32 to 256 URL-safe characters.");
    }
    if (!token && host !== "127.0.0.1" && host !== "::1") {
      throw new ConfigError("MCP_AUTH_TOKEN is required for non-loopback HTTP listeners.");
    }
    const extra = input.MCP_ALLOWED_HOSTS?.split(",").map((name) => name.trim().toLowerCase()) ?? [];
    if (extra.some((name) => headerHostname(name) !== name)) {
      throw new ConfigError("MCP_ALLOWED_HOSTS must contain hostnames without ports.");
    }
    if (extra.length && !token) throw new ConfigError("MCP_ALLOWED_HOSTS requires MCP_AUTH_TOKEN.");
    http = { port, host, token, allowedHosts: new Set([...localhostNames, ...extra]) };
  }

  return {
    databases,
    rateLimit: integer(input, "RATE_LIMIT_PER_MINUTE", 60, 600),
    timeoutMs: integer(input, "QUERY_TIMEOUT_MS", 30_000, 60_000),
    maxRows: integer(input, "MAX_ROWS", 1_000, 10_000),
    http,
  };
}
