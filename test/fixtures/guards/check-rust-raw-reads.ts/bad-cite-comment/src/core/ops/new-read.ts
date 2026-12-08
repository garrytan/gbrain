export async function readNames(engine: any) {
  // The caller wraps this in try/catch and calls servesRawSql(engine) first.
  // refused with 'raw_sql' on a Rust brain, so the catch answers without the read.
  return engine.executeRaw('SELECT 1');
}
