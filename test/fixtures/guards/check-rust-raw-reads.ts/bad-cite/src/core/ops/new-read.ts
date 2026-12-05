export async function readNames(engine: any) {
  return engine.executeRaw('SELECT slug FROM pages');
}
