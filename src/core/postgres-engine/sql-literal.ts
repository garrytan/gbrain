/** Escape a string inside a PostgreSQL single-quoted literal; the caller supplies its quotes. */
export function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}
