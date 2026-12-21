import type { BrainEngine } from '../engine.ts';
import { rlsScopeBindingEnabled } from '../postgres-engine/rls-scope-binding.ts';

function supportsPostgresRlsBinding(engine: BrainEngine): boolean {
  const kind = (engine as { kind?: BrainEngine['kind'] }).kind;
  if (kind !== undefined) {
    switch (kind) {
      case 'postgres':
        break;
      case 'pglite':
      case 'rust':
        return false;
      default: {
        const unreachable: never = kind;
        return Boolean(unreachable);
      }
    }
  }
  const caps = (engine as { capabilities?: ReadonlySet<string> }).capabilities;
  if (caps && !caps.has('raw_sql')) return false;
  return typeof engine.transaction === 'function';
}

/**
 * Run a read callback while honoring opt-in Postgres RLS source-scope binding
 * (`GBRAIN_RLS_SCOPE_BINDING=1|true`), matching `PostgresEngine.withScopedReadTransaction`.
 * When the flag is off, or on non-Postgres engines (PGLite/Rust without RLS raw SQL),
 * runs `fn(engine)` directly with zero transaction overhead.
 */
export async function withScopedEngineRead<T>(
  engine: BrainEngine,
  scope: { sourceId?: string; sourceIds?: string[] },
  fn: (target: BrainEngine) => Promise<T>,
): Promise<T> {
  if (rlsScopeBindingEnabled() && supportsPostgresRlsBinding(engine)) {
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
 * Wrap `readRowTrustRows` so `stampRowTrust`'s fail-closed `try/catch` runs
 * outside the Postgres read transaction rather than catching inside `sql.begin`.
 */
export function scopedRowTrustEngine(
  engine: BrainEngine,
  scope: { sourceId?: string; sourceIds?: string[] },
): Pick<BrainEngine, 'readRowTrustRows'> {
  return {
    readRowTrustRows: (lookup) => withScopedEngineRead(engine, scope, tx => tx.readRowTrustRows(lookup)),
  };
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
