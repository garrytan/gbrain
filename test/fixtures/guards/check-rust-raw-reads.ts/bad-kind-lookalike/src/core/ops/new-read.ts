// Each function below carries a `.kind` test that is not a test of the engine kind, so none of them keeps a Rust brain off its raw read.
export async function connectorLookalike(engine: any, config: { kind?: string }) {
  if (typeof config.kind === 'string') return null;
  return engine.executeRaw('SELECT config FROM sources');
}
export async function refLookalike(engine: any, ref: { kind: string }) {
  if (ref.kind !== 'page') return null;
  return engine.executeRaw('SELECT 1');
}
export async function otherReceiver(engine: any, other: { kind: string }) {
  if (other.kind === 'postgres') return [];
  return engine.executeRaw('SELECT 2');
}
export async function wrongLiteral(engine: any) {
  if (engine.kind === 'string') return [];
  return engine.executeRaw('SELECT 3');
}
export async function testAfterTheCall(engine: any) {
  const rows = await engine.executeRaw('SELECT 4');
  return engine.kind === 'pglite' ? rows : [];
}
export async function testOnAnotherPath(engine: any, flag: boolean) {
  if (flag && engine.kind === 'postgres') return [];
  return engine.executeRaw('SELECT 5');
}
