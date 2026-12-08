export async function check(engine: any) {
  return engine.executeRaw('SELECT 1');
}
