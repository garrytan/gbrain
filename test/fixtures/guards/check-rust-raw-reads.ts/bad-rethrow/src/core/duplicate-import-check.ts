declare function rethrowCapabilityRefusal(err: unknown): void;
export async function findPrior(engine: any) {
  if (typeof engine.executeRaw !== 'function') return [];
  try {
    return await engine.executeRaw('SELECT DISTINCT source_id FROM pages');
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return [];
  }
}
