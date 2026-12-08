export async function q(engine: any) {
  return engine.executeRaw('SELECT 1');
}
