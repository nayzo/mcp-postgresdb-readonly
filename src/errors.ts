const messages = {
  INVALID_SQL: "Use valid PostgreSQL SELECT syntax.",
  READ_ONLY: "Send a single read-only SELECT without row locks or data-modifying clauses.",
  RATE_LIMIT: "Database tool rate limit reached. Try again in a minute.",
  CONNECTION: "Could not connect to PostgreSQL. Check the configured connection, TLS and permissions.",
  ROLE: "Use a dedicated PostgreSQL reader without administrative roles or attributes.",
  TIMEOUT: "The database operation timed out.",
  CANCELLED: "The database operation was cancelled.",
  PERMISSION: "The database role does not have permission for this operation.",
  REFERENCE: "A referenced relation or column was not found. Check schema and object names.",
  DATABASE: "PostgreSQL rejected the operation. Check SQL, parameter types and database permissions.",
} as const;

type FailureCode = keyof typeof messages;

export class ToolError extends Error {
  constructor(readonly code: FailureCode) {
    super(messages[code]);
  }
}

export function databaseError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  switch (code) {
    case "25006": return new ToolError("READ_ONLY");
    case "57014":
    case "55P03": return new ToolError("TIMEOUT");
    case "42501": return new ToolError("PERMISSION");
    case "42P01":
    case "42703": return new ToolError("REFERENCE");
    default: return new ToolError("DATABASE");
  }
}
