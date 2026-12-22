import type { BrainEngine } from '../engine.ts';
import { rlsScopeBindingEnabled } from '../postgres-engine/rls-scope-binding.ts';

/**
 * Run a read callback while honoring opt-in Postgres RLS source-scope binding
 * (`GBRAIN_RLS_SCOPE_BINDING=1|true`), matching `PostgresEngine.withScopedReadTransaction`.
 * When the flag is off, runs `fn(engine)` directly with zero transaction overhead.
 */
export async function withScopedEngineRead<T>(
  engine: BrainEngine,
  scope: { sourceId?: string; sourceIds?: string[] },
  fn: (target: BrainEngine) => Promise<T>,
): Promise<T> {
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
      // #13166: the private-page rule is priced past Postgres' JIT threshold; the setting ends with this transaction.
      if (nested) await setScopes(tx, scopesValue);
      else await tx.executeRaw("SELECT set_config('app.scopes', $1, true), set_config('jit', 'off', true)", [scopesValue]);
      const result = await fn(tx);
      if (prior !== undefined) {
        await setScopes(tx, prior);
      }
      return result;
    }, { readOnly: true });
  }
  return fn(engine);
}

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
  return withScopedEngineRead(engine, scope, (tx) => tx.executeRaw<T>(sql, params));
}
