// Every raw call below sits behind a real test of the engine kind: engine.kind, ctx.engine.kind, this.engine.kind or a variable
// that holds it, compared with 'postgres', 'pglite' or 'rust', and the test covers the call.
export async function earlyReturn(engine: any) {
  if (engine.kind !== 'postgres') return [];
  return engine.executeRaw('SELECT 1');
}
export async function insideBranch(ctx: { engine: any }) {
  if (ctx.engine.kind === 'postgres') {
    return ctx.engine.executeRaw('SELECT 2');
  }
  return [];
}
export async function ternary(engine: any) {
  return engine.kind === 'pglite' ? engine.executeRaw('SELECT 3') : [];
}
export async function shortCircuit(engine: any) {
  return engine.kind === 'postgres' && engine.executeRaw('SELECT 4');
}
export async function viaVariable(engine: any) {
  const kind = engine.kind;
  if (kind !== 'postgres') return [];
  return engine.executeRaw('SELECT 5');
}
export class Holder {
  engine: any;
  async read() {
    if (this.engine.kind !== 'postgres' || this.engine.cached) return [];
    return this.engine.executeRaw('SELECT 6');
  }
}
export async function otherEngineKind(engine: any) {
  if (engine.kind === 'rust') throw new Error('not on rust');
  return engine.executeRaw('SELECT 7');
}
