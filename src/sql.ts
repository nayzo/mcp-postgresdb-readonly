import { parse } from "libpg-query";
import { SQL_BYTES } from "./config.js";
import { ToolError } from "./errors.js";

export async function assertReadOnlySelect(sql: string): Promise<void> {
  if (!sql.trim() || sql.includes("\0") || Buffer.byteLength(sql) > SQL_BYTES) {
    throw new ToolError("INVALID_SQL");
  }

  const tree = await parse(sql).catch(() => { throw new ToolError("INVALID_SQL"); });
  const statement = tree.stmts?.[0]?.stmt;
  if (tree.stmts?.length !== 1 || !statement || !("SelectStmt" in statement)) {
    throw new ToolError("READ_ONLY");
  }

  const pending: unknown[] = [statement];
  while (pending.length) {
    const node = pending.pop();
    if (node === null || typeof node !== "object") continue;

    // Inspect nested queries and CTEs as well as the outer SELECT.
    if ("intoClause" in node || "LockingClause" in node || "InsertStmt" in node ||
        "UpdateStmt" in node || "DeleteStmt" in node || "MergeStmt" in node) {
      throw new ToolError("READ_ONLY");
    }
    for (const child of Object.values(node)) if (typeof child === "object") pending.push(child);
  }
}
