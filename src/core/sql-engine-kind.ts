/**
 * Narrow an engine kind to the two SQL engines before a SQL-only path picks
 * per-dialect values. Any other kind is refused with `engine_capability_missing`
 * (reason `raw_sql`) instead of falling silently into the Postgres or PGLite branch.
 */
import type { SqlEngineKind } from './engine-capabilities.ts';
import { capabilityMissing } from './engine-capability-errors.ts';

/** Every engine kind a config file can hold: `rust` names the retired first Rust engine, which no release opens. */
export type EngineKind = SqlEngineKind | 'rust';

export function isSqlEngineKind(kind: EngineKind | undefined | null): kind is SqlEngineKind {
  return kind === 'pglite' || kind === 'postgres';
}

/** `kind` when it is pglite or postgres; otherwise throws `engine_capability_missing` naming `member`. */
export function sqlEngineKind(kind: EngineKind, member: string): SqlEngineKind {
  if (isSqlEngineKind(kind)) return kind;
  throw capabilityMissing('raw_sql', member);
}
