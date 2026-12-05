declare function servesRawSql(engine: unknown): boolean;
export async function names(engine: any) {
  if (!servesRawSql(engine)) return [];
  return engine.executeRaw('SELECT slug FROM pages');
}
