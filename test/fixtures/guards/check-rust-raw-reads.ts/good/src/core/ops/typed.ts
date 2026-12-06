export async function names(engine: any) {
  if (engine.readFoo) return engine.readFoo();
  return engine.executeRaw('SELECT slug FROM pages');
}
