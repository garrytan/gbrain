// Real capability tests stay exempt: stripping comments must not eat code, strings or templates around them.
export async function afterUrlString(engine: any) {
  const url = 'http://example.test/a'; if (lacksRawSql(engine)) return null; // comment
  return engine.executeRaw('SELECT 1');
}
export async function afterTemplate(engine: any) {
  const note = `// not a comment ${1} /* nor this */`;
  if (!servesRawSql(engine)) return note;
  return engine.executeRaw('SELECT 2');
}
export async function capabilityString(engine: any) {
  if (!engine.hasCapability('raw_sql')) return [];
  return engine.executeRaw('SELECT 3');
}
declare function lacksRawSql(e: any): boolean;
declare function servesRawSql(e: any): boolean;
