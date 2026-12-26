/**
 * Postgres-only `chunk_fts` projection config keys, pure validators, and
 * exhaustive engine-kind predicate (OREGON-281393 PR D1 / GST-7032 Bucket B +
 * GST-2558).
 *
 * Runtime catalog/privilege readiness probing lives in
 * `src/core/postgres-engine/chunk-fts-readiness.ts` so this module stays
 * pure (zero raw SQL, zero module-level caches).
 */
import type { EngineKind } from '../sql-engine-kind.ts';
import { KEYWORD_RANK_CANDIDATES } from './keyword-chunk-match.ts';

/** Binary operator routing kill switch: `on` (default) or `off` (<1 ms routing reversal). */
export const USE_CHUNK_FTS_KEY = 'search.use_chunk_fts';
export const USE_CHUNK_FTS_DEFAULT = 'on' as const;
export type UseChunkFtsMode = 'on' | 'off';

/** Opt-in candidate cap for btree_gin chunk_fts ranking (default 50,000 in PR D1). */
export const CHUNK_FTS_CANDIDATE_CAP_KEY = 'search.chunk_fts_candidate_cap';
export const CHUNK_FTS_CANDIDATE_CAP_DEFAULT = KEYWORD_RANK_CANDIDATES;
export const CHUNK_FTS_CANDIDATE_CAP_MIN = KEYWORD_RANK_CANDIDATES;
export const CHUNK_FTS_CANDIDATE_CAP_MAX = 500_000;

/** Internal projection state keys (written by v354 and chunk-fts-builder, not user-facing knobs). */
export const CHUNK_FTS_STATE_KEY = 'search.chunk_fts_state';
export const CHUNK_FTS_VERSION_KEY = 'search.chunk_fts_version';
export const CHUNK_FTS_BACKFILL_CURSOR_KEY = 'search.chunk_fts_backfill_cursor';
export const CHUNK_FTS_RECONCILE_CURSOR_KEY = 'search.chunk_fts_reconcile_cursor';
export const CHUNK_FTS_RECONCILE_PASS_KEY = 'search.chunk_fts_reconcile_pass';
export const CHUNK_FTS_RECONCILE_DIRTY_KEY = 'search.chunk_fts_reconcile_dirty';
export const CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY = 'search.chunk_fts_reconcile_pass_clean';
export const CHUNK_FTS_INDEX_MODE_KEY = 'search.chunk_fts_index_mode';

export const CHUNK_FTS_SCHEMA_VERSION = '1';

export type ChunkFtsState = 'pending' | 'building' | 'indexing' | 'ready';
export type ChunkFtsIndexMode = 'btree_gin' | 'gin_only';

export const CHUNK_FTS_SEED_CONFIG_KEYS: readonly string[] = [
  CHUNK_FTS_STATE_KEY,
  CHUNK_FTS_VERSION_KEY,
  CHUNK_FTS_BACKFILL_CURSOR_KEY,
  CHUNK_FTS_RECONCILE_CURSOR_KEY,
  CHUNK_FTS_RECONCILE_PASS_KEY,
  CHUNK_FTS_RECONCILE_DIRTY_KEY,
  CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY,
  CHUNK_FTS_INDEX_MODE_KEY,
];

/** All chunk_fts config keys (projection state + operational switches) excluded from search-mode bundle override/reset lists. */
export const CHUNK_FTS_NON_MODE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...CHUNK_FTS_SEED_CONFIG_KEYS,
  USE_CHUNK_FTS_KEY,
  CHUNK_FTS_CANDIDATE_CAP_KEY,
]);

/** Exhaustive engine-kind guard: returns true only for Postgres engines. */
export function isPostgresChunkFtsEngine(engine: { kind: EngineKind }): boolean {
  switch (engine.kind) {
    case 'postgres':
      return true;
    case 'pglite':
    case 'rust':
      return false;
    default: {
      const unreachable: never = engine.kind;
      return unreachable;
    }
  }
}

/** Parse `search.use_chunk_fts`: returns `'on'`, `'off'`, or undefined when unset/invalid. */
export function parseUseChunkFts(raw: unknown): UseChunkFtsMode | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const v = String(raw).trim().toLowerCase();
  if (v === 'on' || v === 'off') return v;
  return undefined;
}

/** `config set` refusal text for `search.use_chunk_fts`, or null when valid. */
export function useChunkFtsValueProblem(value: string): string | null {
  return parseUseChunkFts(value) !== undefined
    ? null
    : `${USE_CHUNK_FTS_KEY} must be 'on' or 'off' (got '${value}'). Nothing was written.`;
}

/** Parse `search.chunk_fts_candidate_cap`: integer in 50000..500000, else undefined. */
export function parseChunkFtsCandidateCap(raw: unknown): number | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const n = typeof raw === 'string' ? Number(raw.trim()) : Number(raw);
  return Number.isInteger(n) && n >= CHUNK_FTS_CANDIDATE_CAP_MIN && n <= CHUNK_FTS_CANDIDATE_CAP_MAX ? n : undefined;
}

/** `config set` refusal text for `search.chunk_fts_candidate_cap`, or null when valid. */
export function chunkFtsCandidateCapValueProblem(value: string): string | null {
  return parseChunkFtsCandidateCap(value) !== undefined
    ? null
    : `${CHUNK_FTS_CANDIDATE_CAP_KEY} must be an integer from ${CHUNK_FTS_CANDIDATE_CAP_MIN} to ${CHUNK_FTS_CANDIDATE_CAP_MAX} (got '${value}'). Nothing was written.`;
}

export function resolveUseChunkFts(fileValue: unknown, dbValue: unknown): UseChunkFtsMode {
  return parseUseChunkFts(fileValue) ?? parseUseChunkFts(dbValue) ?? USE_CHUNK_FTS_DEFAULT;
}

export function resolveChunkFtsCandidateCap(
  indexMode: ChunkFtsIndexMode | null,
  fileValue: unknown,
  dbValue: unknown,
): number {
  if (indexMode !== 'btree_gin') return KEYWORD_RANK_CANDIDATES;
  return parseChunkFtsCandidateCap(fileValue) ?? parseChunkFtsCandidateCap(dbValue) ?? CHUNK_FTS_CANDIDATE_CAP_DEFAULT;
}

export interface ChunkFtsRouting {
  active: boolean;
  indexMode: ChunkFtsIndexMode | null;
  candidateCap: number;
  reason: string;
  legacyFtsIndexValid?: boolean;
  /** Planner estimate of the chunks in the projection; 0 or less when unknown. */
  chunkEstimate?: number;
}

export interface ChunkFtsFileConfig {
  use_chunk_fts?: string;
  chunk_fts_candidate_cap?: number;
}
