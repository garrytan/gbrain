/**
 * Postgres-only `chunk_fts` projection config keys, validation, and readiness
 * resolution (OREGON-281393 PR D1 / GST-7032 Bucket B + GST-2558).
 *
 * Keeps the binary kill switch (`search.use_chunk_fts`, default `on`) and
 * opt-in candidate cap (`search.chunk_fts_candidate_cap`, default 50,000 =
 * KEYWORD_RANK_CANDIDATES) decoupled from `PostgresEngine` lifecycle fields
 * via a per-engine WeakMap cache + AsyncLocalStorage `requestConfigValue`
 * overlay.
 *
 * Readiness checks run lazily on the first Postgres keyword search using
 * zero-parameter SQL (preserving pg-types cache silence on read-only commands
 * like `gbrain graduate --plan`) and separate catalog/privilege inspection from
 * touching `chunk_fts` directly so non-owner NOBYPASSRLS roles without SELECT
 * on `chunk_fts` degrade cleanly to `content_chunks` instead of failing with
 * SQLSTATE 42501.
 */
import { requestConfigValue, type BulkConfigReader } from '../config-snapshot.ts';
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
export const CHUNK_FTS_INDEX_MODE_KEY = 'search.chunk_fts_index_mode';

export const CHUNK_FTS_SCHEMA_VERSION = '1';

export type ChunkFtsState = 'pending' | 'building' | 'ready';
export type ChunkFtsIndexMode = 'btree_gin' | 'gin_only';

export const CHUNK_FTS_SEED_CONFIG_KEYS: readonly string[] = [
  CHUNK_FTS_STATE_KEY,
  CHUNK_FTS_VERSION_KEY,
  CHUNK_FTS_BACKFILL_CURSOR_KEY,
  CHUNK_FTS_INDEX_MODE_KEY,
];

/** All chunk_fts config keys (projection state + operational switches) excluded from search-mode bundle override/reset lists. */
export const CHUNK_FTS_NON_MODE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  ...CHUNK_FTS_SEED_CONFIG_KEYS,
  USE_CHUNK_FTS_KEY,
  CHUNK_FTS_CANDIDATE_CAP_KEY,
]);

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
}

export interface ChunkFtsFileConfig {
  use_chunk_fts?: string;
  chunk_fts_candidate_cap?: number;
}

export interface ChunkFtsProbeReader extends BulkConfigReader {
  kind: string;
  executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

/** Transaction-scoped SQL runner accepted by `resolveChunkFtsRouting`: engine, postgres tx, or ScopedRead. */
export type ChunkFtsProbeExecutor =
  | { executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> }
  | { unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[] | { rows: T[] }> };

async function runProbeSql<T>(db: ChunkFtsProbeExecutor, sql: string): Promise<T[]> {
  if ('executeRaw' in db && typeof db.executeRaw === 'function') {
    return db.executeRaw<T>(sql);
  }
  const res = await (db as { unsafe<R>(s: string): Promise<R[] | { rows: R[] }> }).unsafe<T>(sql);
  return Array.isArray(res) ? res : res.rows;
}

interface CatalogProbeRow {
  use_flag: string | null;
  state: string | null;
  index_mode: string | null;
  candidate_cap: string | null;
  table_exists: boolean;
  selectable: boolean;
  rls_active: boolean;
  rls_readable: boolean;
  index_valid: boolean;
  index_is_composite: boolean;
  has_source_chunks: boolean;
}

interface CachedProbe {
  at: number;
  catalog: CatalogProbeRow;
  hasProjectionRows: boolean;
}

const READINESS_CACHE_TTL_MS = 15_000;
const readinessCache = new WeakMap<object, CachedProbe>();

/** Clear the cached `chunk_fts` readiness probe for `engine` (called on config writes & builder completion). */
export function invalidateChunkFtsReadiness(engine: object | null | undefined): void {
  if (engine) readinessCache.delete(engine);
}

/** Synchronous peek of a warm readiness cache entry (used to fold `enable_seqscan` into the opening settings statement). */
export function peekChunkFtsRouting(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
): ChunkFtsRouting | undefined {
  if (!engine) return undefined;
  const cached = readinessCache.get(engine);
  if (!cached || (Date.now() - cached.at) > READINESS_CACHE_TTL_MS) return undefined;
  return evaluateRouting(cached.catalog, cached.hasProjectionRows, fileConfig, undefined, undefined, undefined);
}

/** Synchronous peek of a warm readiness dialect for `keyword-pages.ts`. */
export function peekChunkFtsDialect(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
): { indexMode: ChunkFtsIndexMode } | undefined {
  const routing = peekChunkFtsRouting(engine, fileConfig);
  return routing?.active && routing.indexMode ? { indexMode: routing.indexMode } : undefined;
}

/**
 * Catalog-only readiness probe with zero bound parameters (never writes
 * pg-types cache) and zero direct reads of `chunk_fts` (never throws 42501
 * when a non-owner NOBYPASSRLS role lacks SELECT privilege on `chunk_fts`).
 */
// engine-sql-ok: Postgres-only catalog and privilege probe for chunk_fts routing; zero bound params
// chunk-visibility-ok: existence probe on content_chunks only; no chunk rows are returned
const CHUNK_FTS_CATALOG_PROBE_SQL = `SELECT
  (SELECT value FROM config WHERE key = '${USE_CHUNK_FTS_KEY}') AS use_flag,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_STATE_KEY}') AS state,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_INDEX_MODE_KEY}') AS index_mode,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_CANDIDATE_CAP_KEY}') AS candidate_cap,
  (pg_catalog.to_regclass('chunk_fts') IS NOT NULL) AS table_exists,
  (CASE WHEN pg_catalog.to_regclass('chunk_fts') IS NOT NULL
        THEN pg_catalog.has_table_privilege(pg_catalog.to_regclass('chunk_fts'), 'SELECT')
        ELSE false END) AS selectable,
  (CASE WHEN pg_catalog.to_regclass('chunk_fts') IS NOT NULL
        THEN pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts'))
        ELSE false END) AS rls_active,
  (CASE WHEN pg_catalog.to_regclass('chunk_fts') IS NOT NULL
             AND pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts'))
        THEN EXISTS (
          SELECT 1 FROM pg_catalog.pg_policy p
           WHERE p.polrelid = pg_catalog.to_regclass('chunk_fts')
             AND p.polpermissive
             AND p.polcmd::text IN ('*', 'r')
             AND EXISTS (
               SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id)
                WHERE CASE WHEN r.id = 0::oid THEN true ELSE pg_catalog.pg_has_role(r.id, 'USAGE') END
             )
        )
        ELSE true END) AS rls_readable,
  COALESCE((SELECT i.indisvalid FROM pg_catalog.pg_index i
             WHERE i.indexrelid = pg_catalog.to_regclass('idx_chunk_fts_l8b')), false) AS index_valid,
  COALESCE((SELECT i.indnatts >= 3 FROM pg_catalog.pg_index i
             WHERE i.indexrelid = pg_catalog.to_regclass('idx_chunk_fts_l8b')), false) AS index_is_composite,
  (EXISTS (SELECT 1 FROM content_chunks WHERE search_vector IS NOT NULL LIMIT 1)) AS has_source_chunks`;

// engine-sql-ok: Postgres-only non-empty sanity probe run only after has_table_privilege('chunk_fts', 'SELECT') succeeds
// chunk-visibility-ok: existence probe on chunk_fts only; no chunk rows are returned
const CHUNK_FTS_NONEMPTY_PROBE_SQL = `SELECT EXISTS (SELECT 1 FROM chunk_fts LIMIT 1) AS ok`;

function evaluateRouting(
  catalog: CatalogProbeRow,
  hasProjectionRows: boolean,
  fileConfig: ChunkFtsFileConfig | undefined,
  liveUseFlag: string | null | undefined,
  liveState: string | null | undefined,
  liveCap: string | null | undefined,
): ChunkFtsRouting {
  const useFlag = resolveUseChunkFts(fileConfig?.use_chunk_fts, liveUseFlag !== undefined ? liveUseFlag : catalog.use_flag);
  if (useFlag === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_config' };
  }
  const state = (liveState !== undefined ? liveState : catalog.state) ?? 'pending';
  if (state !== 'ready') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: `state_${state}` };
  }
  if (!catalog.table_exists) {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'table_missing' };
  }
  if (!catalog.selectable) {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'privilege_denied' };
  }
  if (catalog.rls_active && !catalog.rls_readable) {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'rls_unreadable' };
  }
  if (!catalog.index_valid) {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'index_invalid' };
  }
  if (catalog.has_source_chunks && !hasProjectionRows) {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'projection_empty' };
  }
  const indexMode: ChunkFtsIndexMode = catalog.index_is_composite ? 'btree_gin' : 'gin_only';
  const candidateCap = resolveChunkFtsCandidateCap(
    indexMode,
    fileConfig?.chunk_fts_candidate_cap,
    liveCap !== undefined ? liveCap : catalog.candidate_cap,
  );
  return { active: true, indexMode, candidateCap, reason: 'ready' };
}

/**
 * Resolve whether Postgres keyword queries should route through `chunk_fts`
 * for this engine. Fails safely back to `content_chunks` on any missing
 * table, invalid index, unready state, empty replica, or denied privilege.
 */
export async function resolveChunkFtsRouting(
  engine: ChunkFtsProbeReader,
  db: ChunkFtsProbeExecutor = engine,
  fileConfig?: ChunkFtsFileConfig,
): Promise<ChunkFtsRouting> {
  if (engine.kind !== 'postgres') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'not_postgres' };
  }
  if (parseUseChunkFts(fileConfig?.use_chunk_fts) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_file_config' };
  }

  // Zero-round-trip overlay when a request config snapshot is open (every MCP serve request).
  const snapUse = await requestConfigValue(engine, USE_CHUNK_FTS_KEY);
  if (parseUseChunkFts(snapUse) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_config' };
  }
  const snapState = await requestConfigValue(engine, CHUNK_FTS_STATE_KEY);
  if (snapState !== undefined && snapState !== 'ready') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: `state_${snapState ?? 'pending'}` };
  }
  const snapCap = await requestConfigValue(engine, CHUNK_FTS_CANDIDATE_CAP_KEY);

  const now = Date.now();
  const cached = readinessCache.get(engine);
  const needsReprobe = !cached
    || (now - cached.at) > READINESS_CACHE_TTL_MS
    || (snapState === 'ready' && cached.catalog.state !== 'ready');

  if (!needsReprobe && cached) {
    return evaluateRouting(cached.catalog, cached.hasProjectionRows, fileConfig, snapUse, snapState, snapCap);
  }

  try {
    const [catalog] = await runProbeSql<CatalogProbeRow>(db, CHUNK_FTS_CATALOG_PROBE_SQL);
    if (!catalog) {
      return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'probe_empty' };
    }
    let hasProjectionRows = false;
    if (
      catalog.table_exists
      && catalog.selectable
      && (!catalog.rls_active || catalog.rls_readable)
      && catalog.index_valid
      && catalog.has_source_chunks
      && resolveUseChunkFts(fileConfig?.use_chunk_fts, snapUse !== undefined ? snapUse : catalog.use_flag) === 'on'
      && ((snapState !== undefined ? snapState : catalog.state) === 'ready')
    ) {
      const rows = await runProbeSql<{ ok: boolean }>(db, CHUNK_FTS_NONEMPTY_PROBE_SQL).catch(() => [] as { ok: boolean }[]);
      hasProjectionRows = rows[0]?.ok === true;
    }
    readinessCache.set(engine, { at: now, catalog, hasProjectionRows });
    return evaluateRouting(catalog, hasProjectionRows, fileConfig, snapUse, snapState, snapCap);
  } catch {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'probe_failed' };
  }
}

/** Narrow dialect view for `keyword-pages.ts` / `keyword-statement.ts`. */
export async function resolveChunkFtsDialect(
  engine: ChunkFtsProbeReader,
  db: ChunkFtsProbeExecutor = engine,
  fileConfig?: ChunkFtsFileConfig,
): Promise<{ indexMode: ChunkFtsIndexMode } | undefined> {
  const routing = await resolveChunkFtsRouting(engine, db, fileConfig);
  return routing.active && routing.indexMode ? { indexMode: routing.indexMode } : undefined;
}
