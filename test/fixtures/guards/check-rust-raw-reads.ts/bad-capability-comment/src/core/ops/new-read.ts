// A comment that names a capability test is not a capability test, so none of these functions keeps a Rust brain off its raw read.
export async function lineComment(engine: any) {
  // TODO: call lacksRawSql(engine) before this read
  return engine.executeRaw('SELECT 1');
}
export async function blockComment(engine: any) {
  /* servesRawSql(engine) is checked by the caller */
  return engine.executeRaw('SELECT 2');
}
/**
 * Runs on every brain. Callers use requireRawSql(engine) first, and hasCapability(engine, 'raw_sql') too.
 */
export async function docComment(engine: any) {
  return engine.executeRaw('SELECT 3');
}
export async function trailingComment(engine: any) {
  const rows = await engine.executeRaw('SELECT 4'); // lacksRawSql(engine) is false here
  return rows;
}
export async function quotedInComment(engine: any) {
  // refused with reason 'raw_sql' on a Rust brain
  return engine.executeRaw('SELECT 5');
}
