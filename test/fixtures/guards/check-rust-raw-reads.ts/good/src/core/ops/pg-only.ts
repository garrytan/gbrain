export async function pgSettings(engine: any) {
  return engine.executeRaw('SHOW all');
}
export async function settingsFor(engine: any) {
  return engine.kind === 'postgres' ? pgSettings(engine) : [];
}
