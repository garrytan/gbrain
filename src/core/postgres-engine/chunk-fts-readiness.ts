/**
 * Postgres-only `chunk_fts` projection readiness cache and catalog/privilege
 * probe (OREGON-281393 PR D1 / GST-7032 Bucket B + GST-2558).
 *
 * Readiness state is stored directly on each engine instance via a private
 * Symbol slot (zero process-global collections) and overlaid with the active
 * AsyncLocalStorage `requestConfigValue` snapshot so `search.use_chunk_fts =
 * 'off'` takes effect in <1 ms across all request paths.
 *
 * Probes use zero bound parameters (preserving pg-types cache silence on
 * read-only commands like `gbrain graduate --plan`) and separate
 * `has_table_privilege` / `pg_policy` checks from touching `chunk_fts` so
 * non-owner NOBYPASSRLS roles without SELECT degrade cleanly to `content_chunks`
 * instead of failing with SQLSTATE 42501.
 */
import { requestConfigValue, type BulkConfigReader } from '../config-snapshot.ts';
import {
  CHUNK_FTS_CANDIDATE_CAP_KEY,
  CHUNK_FTS_INDEX_MODE_KEY,
  CHUNK_FTS_STATE_KEY,
  USE_CHUNK_FTS_KEY,
  parseUseChunkFts,
  resolveChunkFtsCandidateCap,
  resolveUseChunkFts,
  type ChunkFtsFileConfig,
  type ChunkFtsIndexMode,
  type ChunkFtsRouting,
} from '../search/chunk-fts-config.ts';
import { KEYWORD_RANK_CANDIDATES } from '../search/keyword-chunk-match.ts';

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
const CHUNK_FTS_READINESS_SYM = Symbol('gbrain.chunkFtsReadiness');

type EngineWithReadinessSlot = object & { [CHUNK_FTS_READINESS_SYM]?: CachedProbe };

function getOwnReadiness(engine: object): CachedProbe | undefined {
  return Object.hasOwn(engine, CHUNK_FTS_READINESS_SYM)
    ? (engine as EngineWithReadinessSlot)[CHUNK_FTS_READINESS_SYM]
    : undefined;
}

/** Clear the cached `chunk_fts` readiness probe for `engine` and any prototype parent (e.g. txEngine -> PostgresEngine). */
export function invalidateChunkFtsReadiness(engine: object | null | undefined): void {
  let cur: object | null = engine ?? null;
  for (let depth = 0; cur && depth < 4; depth++) {
    if (Object.hasOwn(cur, CHUNK_FTS_READINESS_SYM)) {
      delete (cur as EngineWithReadinessSlot)[CHUNK_FTS_READINESS_SYM];
    }
    cur = Object.getPrototypeOf(cur);
  }
}

/** Synchronous peek of a warm readiness cache entry (used to fold `enable_seqscan` into the opening settings statement). */
export function peekChunkFtsRouting(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
): ChunkFtsRouting | undefined {
  if (!engine) return undefined;
  const cached = getOwnReadiness(engine);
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

// engine-sql-ok: Postgres-only catalog and privilege probe for chunk_fts routing; zero bound params
const CHUNK_FTS_CATALOG_PROBE_SQL = `-- chunk-visibility-ok: existence probe on content_chunks only; no chunk rows are returned
SELECT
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
const CHUNK_FTS_NONEMPTY_PROBE_SQL = `-- chunk-visibility-ok: existence probe on chunk_fts only; no chunk rows are returned
SELECT EXISTS (SELECT 1 FROM chunk_fts LIMIT 1) AS ok`;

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
  const cached = getOwnReadiness(engine);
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
      // silent-read-ok: non-empty probe failure degrades cleanly to content_chunks instead of failing search
      const rows = await runProbeSql<{ ok: boolean }>(db, CHUNK_FTS_NONEMPTY_PROBE_SQL).catch(() => [] as { ok: boolean }[]);
      hasProjectionRows = rows[0]?.ok === true;
    }
    (engine as EngineWithReadinessSlot)[CHUNK_FTS_READINESS_SYM] = { at: now, catalog, hasProjectionRows };
    return evaluateRouting(catalog, hasProjectionRows, fileConfig, snapUse, snapState, snapCap);
  } catch {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'probe_failed' };
  }
}

/** Convenience wrapper returning the `KeywordChunkFtsDialect` when active, else undefined. */
export async function resolveChunkFtsDialect(
  engine: ChunkFtsProbeReader,
  db: ChunkFtsProbeExecutor = engine,
  fileConfig?: ChunkFtsFileConfig,
): Promise<{ indexMode: ChunkFtsIndexMode } | undefined> {
  const routing = await resolveChunkFtsRouting(engine, db, fileConfig);
  return routing.active && routing.indexMode ? { indexMode: routing.indexMode } : undefined;
}
