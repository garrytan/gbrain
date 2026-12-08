export async function bestEffortHint(engine: any) {
  try { return await engine.executeRaw('SELECT 1 AS hint'); }
  catch { return null; }
}
