export async function countThings(engine: any) {
  return engine.executeRaw('SELECT count(*) FROM things');
}
