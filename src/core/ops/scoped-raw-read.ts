import type { BrainEngine } from '../engine.ts';
import { rlsScopeBindingEnabled } from '../postgres-engine/rls-scope-binding.ts';

/**
 * Run a raw read query while honoring opt-in Postgres RLS source-scope binding
 * (`GBRAIN_RLS_SCOPE_BINDING=1|true`), matching `PostgresEngine.withScopedReadTransaction`.
 * When the flag is off, runs `engine.executeRaw` directly with zero transaction overhead.
 */
export async function scopedRawRead<T>(
  engine: BrainEngine,
  scope: { sourceId?: string; sourceIds?: string[] },
  sql: string,
  params: unknown[],
): Promise<T[]> {
  const run = (target: BrainEngine) => target.executeRaw<T>(sql, params);
  if (rlsScopeBindingEnabled() && typeof engine.transaction === 'function') {
    const scopesValue = scope.sourceIds && scope.sourceIds.length > 0
      ? scope.sourceIds.join(',')
      : (scope.sourceId ?? '*');
    const nested = Boolean((engine as { _pageTransaction?: boolean })._pageTransaction);
    const setScopes = (tx: BrainEngine, value: string) =>
      tx.executeRaw("SELECT set_config('app.scopes', $1, true)", [value]);
    return engine.transaction(async (tx) => {
      const prior = nested
        ? (await tx.executeRaw<{ v: string | null }>("SELECT current_setting('app.scopes', true) AS v", []))[0]?.v ?? ''
        : undefined;
      await setScopes(tx, scopesValue);
      const rows = await run(tx);
      if (prior !== undefined) {
        await setScopes(tx, prior);
      }
      return rows;
    }, { readOnly: true });
  }
  return run(engine);
}
