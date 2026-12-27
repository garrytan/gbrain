/**
 * Local-operator and size-gated default-ON lifecycle manager for the Postgres
 * halfvec expression HNSW index (`idx_chunks_embedding_halfvec`,
 * HALFVEC-289839 / DEFAULT-290115 / AUTOPLAN-290144).
 *
 * Canonical storage (`content_chunks.embedding vector(N)`) is never altered.
 * All index builds and drops run CONCURRENTLY on a single pinned Postgres
 * connection serialized by session advisory lock `pg_try_advisory_lock(289839)`
 * so reads and writes continue uninterrupted:
 *   - Resource-gated default-ON: small warm brains stay fp32-only; auto-enables
 *     when fp32 HNSW exceeds `50% of shared_buffers` OR for dims
 *     2,001..4,000 where halfvec is the only ANN index.
 *   - Fail-closed disk & /dev/shm DSM headroom guards run BEFORE any DDL.
 *   - Phase 1 (`build`): builds `idx_chunks_embedding_halfvec` beside
 *     `idx_chunks_embedding` (~1.5x peak HNSW disk during coexistence).
 *   - Phase 2 (`build --drop-fp32-index`): drops `idx_chunks_embedding` ONLY
 *     after `idx_chunks_embedding_halfvec` is verified valid and dim-matched.
 *   - Rollback (`drop [--restore-fp32-index]`): validates dims, restores
 *     `idx_chunks_embedding` CONCURRENTLY first when requested, persists
 *     `search.vector_halfvec_index = false` BEFORE dropping so background
 *     builders never re-create it, then drops `idx_chunks_embedding_halfvec`
 *     CONCURRENTLY.
 */
import { existsSync, statfsSync } from 'node:fs';
import type { BrainEngine, ReservedConnection } from './engine.ts';
import { opError } from './ops/contract.ts';
import { annIndexValidity } from './embedding-ann-build.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { isReadOnlyEngine } from './read-only-state.ts';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  MIN_VECTOR_HALFVEC_VERSION,
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  PGVECTOR_HNSW_VECTOR_MAX_DIMS,
  checkActiveBuild,
  halfvecChunkIndexSql,
  hnswIndexExpected,
  isPostgresEngineKind,
  parseHalfvecChunkIndexDef,
  stripChunkEmbeddingHnswIndexSql,
  supportsHalfvec,
  withSessionDdlConnection,
} from './vector-index.ts';
import { quoteIdentifier } from './search/embedding-column.ts';
// Keep 0.50 literal local so v359/migrate never eagerly imports core/vector-prewarm.ts on serve boot (pinned by test/serve-vector-prewarm-off.test.ts and test/search/vector-halfvec-index.test.ts).
import { FILE_CONFIG_BY_ENGINE, MERGED_CONFIG_BY_ENGINE } from './published-config.ts';
import type { GBrainConfig } from './config.ts';
import {
  VECTOR_HALFVEC_INDEX_ENV,
  VECTOR_HALFVEC_INDEX_KEY,
  VECTOR_HALFVEC_STATE_KEY,
  invalidateHalfvecCatalogCache,
  isFullCorpusHalfvecWhere,
  parseVectorHalfvecFlag,
  readVectorHalfvecIndex,
  type VectorHalfvecIndexSetting,
} from './search/vector-halfvec-index.ts';

/** Dedicated session advisory lock key serializing all halfvec index builds/drops. */
export const HALFVEC_BUILD_ADVISORY_LOCK_KEY = 289839;
/** Minimum free disk headroom floor (64 MiB) before running CONCURRENTLY build. */
export const HALFVEC_MIN_DISK_HEADROOM_BYTES = 64 * 1024 * 1024;
/** Multiplier over estimated halfvec bytes (2.5x covers coexistence + WAL + temp sort). */
export const HALFVEC_DISK_HEADROOM_MULTIPLIER = 2.5;
/** Share of Postgres shared_buffers reserved as the in-cache HNSW budget (shared with vector-prewarm.ts: 50%). */
export const HALFVEC_AUTO_CACHE_SHARE = 0.5;
/** Absolute estimated halfvec index size cap (16 GiB) for unattended automatic builds. */
export const HALFVEC_AUTO_MAX_INDEX_BYTES = 16 * 1024 * 1024 * 1024;
/** Bounded maximum retry attempts for interrupted background builds. */
export const HALFVEC_BUILD_MAX_ATTEMPTS = 3;
/** Default Docker /dev/shm size floor (64 MiB) for unverified remote parallel builds. */
export const HALFVEC_REMOTE_PARALLEL_SHM_FLOOR_BYTES = 64 * 1024 * 1024;

export type StatfsProbe = (path: string) => { bavail: number | bigint; bsize: number | bigint };

export interface HalfvecDiskCheckOpts {
  /** Direct override for available disk bytes (operator CLI flag or test seam). */
  availableDiskBytes?: number;
  /** Optional database storage quota in bytes; free space = max(0, quota - pg_database_size). */
  diskLimitBytes?: number;
  /** Optional statfs implementation override for Postgres data_directory (test seam). */
  statfs?: StatfsProbe;
  /** Absolute maximum estimated halfvec index size allowed for unattended builds. */
  maxAutoIndexBytes?: number;
  /** Skip disk headroom guard (internal only when caller already verified headroom). */
  skipDiskCheck?: boolean;
}

export interface HalfvecDsmCheckOpts {
  /** Direct override for available /dev/shm bytes (operator CLI flag or test seam). */
  shmAvailableBytes?: number;
  /** Optional statfs implementation override for /dev/shm (test seam). */
  shmStatfs?: StatfsProbe;
  /** Optional maintenance_work_mem override in bytes (test seam). */
  maintenanceWorkMemBytes?: number;
  /** Optional max_parallel_maintenance_workers override (test seam). */
  maxParallelMaintenanceWorkers?: number;
  /** Optional host platform override (test seam; defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Skip /dev/shm DSM headroom guard (internal only when caller already verified). */
  skipDsmCheck?: boolean;
}

export interface HalfvecDiskHeadroom {
  ok: boolean;
  required_bytes: number;
  available_bytes: number | null;
  source: 'empty_table' | 'override' | 'disk_limit' | 'statfs' | 'size_cap' | 'unverified';
  reason?: string;
}

export interface HalfvecDsmHeadroom {
  ok: boolean;
  maintenance_work_mem_bytes: number;
  shm_available_bytes: number | null;
  max_parallel_maintenance_workers: number;
  source: 'empty_table' | 'override' | 'statfs' | 'serial_build' | 'non_posix_dsm' | 'below_remote_shm_floor' | 'unverified';
  reason?: string;
}

export interface HalfvecAutoEligibility {
  eligible: boolean;
  reason:
    | 'explicit_opt_in'
    | 'dims_above_fp32_cap'
    | 'exceeds_cache_threshold'
    | 'below_size_threshold'
    | 'cache_capacity_unknown'
    | 'opted_out'
    | 'extension_unsupported'
    | 'dims_unsupported';
  effective_fp32_bytes: number;
  threshold_bytes: number | null;
}

export interface ChunkIndexEntry {
  name: string;
  valid: boolean;
  ready: boolean;
  bytes: number;
  dims?: number;
  def: string;
}

export interface HalfvecIndexStatus {
  pgvector_version: string | null;
  halfvec_supported: boolean;
  column_type: string | null;
  column_dims: number | null;
  embedded_chunks_estimate: number;
  table_bytes: number;
  row_security_active?: boolean | null;
  shared_buffers_bytes: number | null;
  maintenance_work_mem_bytes: number | null;
  max_parallel_maintenance_workers: number | null;
  fp32_index: ChunkIndexEntry | null;
  halfvec_index: ChunkIndexEntry | null;
  halfvec_ready_for_search: boolean;
  upgrade_state: string | null;
  estimated_halfvec_bytes: number | null;
  estimated_peak_temp_bytes: number | null;
  auto_threshold_bytes: number | null;
  auto_eligible: boolean;
  auto_eligibility_reason: HalfvecAutoEligibility['reason'];
  disk_headroom?: HalfvecDiskHeadroom;
  dsm_headroom?: HalfvecDsmHeadroom;
}

export interface HalfvecBuildOpts extends HalfvecDiskCheckOpts, HalfvecDsmCheckOpts {
  dryRun?: boolean;
  dropFp32Index?: boolean;
  force?: boolean;
  /** Optional abort signal threaded into reserved connection acquisition and cancellation. */
  signal?: AbortSignal;
  /** Optional process env override for explicit opt-out checks (test seam). */
  env?: NodeJS.ProcessEnv;
  /** Optional explicit file-plane config (distinguished from DB-plane opt-out persisted on rollback). */
  fileConfig?: Pick<GBrainConfig, 'search'> | null;
  /** Internal: caller already holds HALFVEC_BUILD_ADVISORY_LOCK_KEY on reservedConn. */
  skipAdvisoryLock?: boolean;
  /** Internal: pinned connection holding HALFVEC_BUILD_ADVISORY_LOCK_KEY. */
  reservedConn?: ReservedConnection;
}

export interface HalfvecBuildResult {
  action: 'build';
  dry_run: boolean;
  built: boolean;
  already_valid: boolean;
  dropped_fp32_index: boolean;
  elapsed_ms: number;
  status: HalfvecIndexStatus;
}

export interface HalfvecDropOpts {
  dryRun?: boolean;
  restoreFp32Index?: boolean;
  force?: boolean;
  /** When true, do not persist search.vector_halfvec_index = false before dropping (default false: rollback always opts out first). */
  keepEnabled?: boolean;
}

export interface HalfvecDropResult {
  action: 'drop';
  dry_run: boolean;
  dropped_halfvec_index: boolean;
  restored_fp32_index: boolean;
  persisted_opt_out: boolean;
  elapsed_ms: number;
  status: HalfvecIndexStatus;
}

export function isLocalServerAddr(addr: string | null | undefined): boolean {
  if (!addr) return true;
  const host = addr.split('/')[0]!.trim().toLowerCase();
  return host === '' || host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

const ROOT_ENGINE_SYM = Symbol.for('gbrain.halfvec.rootEngine');

/** Resolve the underlying root engine behind any `makeConnBackedEngine` view. */
export function resolveHalfvecRootEngine(engine: BrainEngine): BrainEngine {
  return (engine as unknown as { [ROOT_ENGINE_SYM]?: BrainEngine })[ROOT_ENGINE_SYM] ?? engine;
}

/** True unless the client's own configured target explicitly points at a non-loopback remote host. */
export function isClientTargetLocal(engine: unknown): boolean {
  if (!engine || typeof engine !== 'object') return true;
  const root = (engine as { [ROOT_ENGINE_SYM]?: unknown })[ROOT_ENGINE_SYM] ?? engine;
  const e = root as {
    connectedDatabaseUrl?: string | null;
    connectionManager?: {
      describeMode?: () => { direct_host?: string | null };
      resolveDirectUrl?: () => string | null;
    };
    sql?: { options?: { host?: string | string[] | null } };
  };
  let sawLocalTarget = false;
  try {
    const connectedUrl = e.connectedDatabaseUrl;
    if (typeof connectedUrl === 'string' && connectedUrl.trim()) {
      const parsedHost = new URL(connectedUrl).hostname.replace(/^\[|\]$/g, '');
      if (parsedHost) {
        if (!isLocalServerAddr(parsedHost)) return false;
        sawLocalTarget = true;
      }
    }
  } catch (err) { // silent-read-ok: invalid or non-URL connectedDatabaseUrl falls through to direct host / sql options check
    rethrowCapabilityRefusal(err);
  }
  try {
    const directHost = e.connectionManager?.describeMode?.()?.direct_host;
    if (typeof directHost === 'string' && directHost.trim()) {
      const trimmed = directHost.trim();
      let host: string;
      try { host = new URL(`http://${trimmed}`).hostname.replace(/^\[|\]$/g, ''); }
      catch { host = trimmed.replace(/^\[|\]$/g, ''); }
      if (!isLocalServerAddr(host)) return false;
      sawLocalTarget = true;
    }
  } catch (err) { // silent-read-ok: describeMode is advisory; fall through to direct URL / sql options check
    rethrowCapabilityRefusal(err);
  }
  if (isReadOnlyEngine(root)) {
    return sawLocalTarget;
  }
  try {
    const directUrl = e.connectionManager?.resolveDirectUrl?.();
    if (typeof directUrl === 'string' && directUrl.trim()) {
      const parsedHost = new URL(directUrl).hostname.replace(/^\[|\]$/g, '');
      if (parsedHost && !isLocalServerAddr(parsedHost)) return false;
    }
  } catch (err) { // silent-read-ok: invalid or non-URL directUrl falls through to sql options check
    rethrowCapabilityRefusal(err);
  }
  try {
    const optHost = e.sql?.options?.host;
    const hosts = Array.isArray(optHost) ? optHost : typeof optHost === 'string' ? [optHost] : [];
    for (const h of hosts) {
      if (typeof h === 'string' && h.trim() && !h.startsWith('/') && !isLocalServerAddr(h)) {
        return false;
      }
    }
  } catch (err) { // silent-read-ok: disconnected PostgresEngine sql getter throws before connect
    rethrowCapabilityRefusal(err);
  }
  return true;
}

/**
 * Create a self-contained engine view whose queries and config reads/writes run
 * exclusively on `conn` (never touching `engine.sql`). Preserves prototype
 * getters (such as `PostgresEngine.prototype.sql`) via `Object.create(root)`
 * so host/target inspection and `ConnectionManager` routing remain intact.
 */
export function makeConnBackedEngine(
  engine: BrainEngine,
  conn?: ReservedConnection,
): BrainEngine {
  if (!conn) return engine;
  const root = resolveHalfvecRootEngine(engine);
  const useConnConfig = typeof root.withReservedConnection === 'function';
  const wrapped = Object.create(root) as BrainEngine;
  Object.defineProperties(wrapped, {
    kind: { value: root.kind, enumerable: true, configurable: true },
    executeRaw: {
      value: <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
        conn.executeRaw<T>(sql, params),
      enumerable: true,
      configurable: true,
    },
    getConfig: {
      value: async (key: string) => {
        if (!useConnConfig && typeof root.getConfig === 'function') return root.getConfig(key);
        const rows = await conn.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', [key]);
        return rows[0]?.value ?? null;
      },
      enumerable: true,
      configurable: true,
    },
    setConfig: {
      value: async (key: string, value: string) => {
        if (!useConnConfig && typeof root.setConfig === 'function') return root.setConfig(key, value);
        await conn.executeRaw(
          'INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
          [key, value],
        );
      },
      enumerable: true,
      configurable: true,
    },
  });
  Object.defineProperty(wrapped, ROOT_ENGINE_SYM, { value: root });
  return wrapped;
}

export function parseHalfvecRetryAttempts(upgradeState: string | null | undefined): number {
  if (!upgradeState) return 0;
  if (upgradeState === 'failed_exhausted') return HALFVEC_BUILD_MAX_ATTEMPTS;
  const m = /^retry:(\d+)$/.exec(upgradeState.trim());
  return m ? Math.max(0, Number(m[1])) : 0;
}

export function vectorHalfvecUnsupportedEngine() {
  return opError(
    'vector_halfvec_unsupported_engine',
    'Halfvec expression HNSW indexing is only supported on Postgres brains; nothing was changed.',
    'Nothing to do on PGLite; PGLite uses the standard in-process vector index.',
  );
}

export function vectorHalfvecExtensionUnsupported(installedVersion: string | null) {
  return opError(
    'vector_halfvec_extension_unsupported',
    installedVersion
      ? `This Postgres database has pgvector ${installedVersion}, which predates halfvec (needs ${MIN_VECTOR_HALFVEC_VERSION} or newer); nothing was changed.`
      : `This Postgres database does not have pgvector ${MIN_VECTOR_HALFVEC_VERSION}+ with the halfvec type installed; nothing was changed.`,
    `Upgrade the pgvector extension to ${MIN_VECTOR_HALFVEC_VERSION} or newer on the database host, or set search.vector_halfvec_index false to opt out to canonical fp32 indexing.`,
  );
}

export function vectorHalfvecInsufficientDisk(headroom: HalfvecDiskHeadroom) {
  const reqMb = (headroom.required_bytes / (1024 * 1024)).toFixed(1);
  const detail = headroom.reason === 'exceeds_auto_size_cap'
    ? `estimated index size exceeds the unattended auto-build cap (${(HALFVEC_AUTO_MAX_INDEX_BYTES / (1024 * 1024 * 1024)).toFixed(0)} GiB)`
    : headroom.available_bytes === null
      ? 'free disk headroom could not be verified on this Postgres host (fail-closed)'
      : `${(headroom.available_bytes / (1024 * 1024)).toFixed(1)} MiB available`;
  return opError(
    'vector_halfvec_insufficient_disk',
    `Refusing to build ${HALFVEC_CHUNK_INDEX_NAME}: requires at least ${reqMb} MiB verified free disk headroom for concurrent HNSW build + WAL (${detail}); nothing was changed.`,
    'Verify or free disk space on the Postgres data volume and retry with `gbrain embeddings halfvec build --available-disk-mb <N>` (or `gbrain maintain --safe` on a local Postgres host), or opt out with `gbrain config set search.vector_halfvec_index false`.',
  );
}

export function vectorHalfvecInsufficientShm(dsm: HalfvecDsmHeadroom) {
  const mwmMb = (dsm.maintenance_work_mem_bytes / (1024 * 1024)).toFixed(1);
  const shmText = dsm.shm_available_bytes === null
    ? `unverified /dev/shm with max_parallel_maintenance_workers=${dsm.max_parallel_maintenance_workers} (fail-closed above 64 MiB)`
    : `${(dsm.shm_available_bytes / (1024 * 1024)).toFixed(1)} MiB /dev/shm available`;
  return opError(
    'vector_halfvec_insufficient_shm',
    `Refusing to build ${HALFVEC_CHUNK_INDEX_NAME}: Postgres maintenance_work_mem (${mwmMb} MiB) meets or exceeds available /dev/shm dynamic shared memory (${shmText}); nothing was changed.`,
    'Raise /dev/shm above maintenance_work_mem (or lower maintenance_work_mem / set max_parallel_maintenance_workers = 0) on the Postgres host, then retry with `gbrain embeddings halfvec build --shm-mb <N>` or `gbrain maintain --safe`.',
  );
}

/**
 * Evaluate resource-gated default-ON eligibility (AUTOPLAN-290144 / COO 260626340020064256):
 * - Explicit opt-out never builds.
 * - Explicit opt-in always qualifies (subject to extension/dims/headroom).
 * - Dims 2,001..4,000 always qualify (fp32 HNSW cannot exist; halfvec is the only ANN index).
 * - Dims <= 2,000 derive the threshold strictly from measured index size vs measured Postgres
 *   cache budget (`HALFVEC_AUTO_CACHE_SHARE * shared_buffers`, i.e., 50% of `shared_buffers`,
 *   matching `vector-prewarm.ts` — zero arbitrary row-count or static byte cutoffs): brains
 *   whose fp32 HNSW index fits inside the buffer cache budget stay fp32-only; brains whose
 *   fp32 HNSW index exceeds the cache budget auto-enable halfvec. Fails closed when cache
 *   capacity (`shared_buffers`) cannot be read.
 */
export function evaluateHalfvecAutoEligibility(
  status: Pick<
    HalfvecIndexStatus,
    'halfvec_supported' | 'column_type' | 'column_dims' | 'fp32_index' | 'embedded_chunks_estimate' | 'table_bytes' | 'shared_buffers_bytes'
  >,
  setting: VectorHalfvecIndexSetting,
  opts: { autoThresholdBytes?: number } = {},
): HalfvecAutoEligibility {
  const thresholdBytes = typeof opts.autoThresholdBytes === 'number' && Number.isFinite(opts.autoThresholdBytes)
    ? Math.max(0, Math.floor(opts.autoThresholdBytes))
    : status.shared_buffers_bytes !== null && status.shared_buffers_bytes > 0
      ? Math.floor(status.shared_buffers_bytes * HALFVEC_AUTO_CACHE_SHARE)
      : null;
  const dims = status.column_dims ?? 0;
  const hasStoredRows = status.embedded_chunks_estimate > 0;
  const fp32FromRows = hasStoredRows && dims > 0
    ? Math.ceil(status.embedded_chunks_estimate * (dims * 4 + 640))
    : 0;
  const fp32FromTable = hasStoredRows && status.table_bytes > 0 ? Math.ceil(status.table_bytes * 1.5) : 0;
  const validFp32Bytes = status.fp32_index && status.fp32_index.valid && status.fp32_index.ready && status.fp32_index.bytes > 0
    ? status.fp32_index.bytes
    : 0;
  const effectiveFp32Bytes = validFp32Bytes > 0
    ? validFp32Bytes
    : Math.max(fp32FromRows, fp32FromTable);

  if (!setting.enabled) {
    return { eligible: false, reason: 'opted_out', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
  }
  if (!status.halfvec_supported) {
    return { eligible: false, reason: 'extension_unsupported', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
  }
  if (status.column_type !== 'vector' || !status.column_dims || !hnswIndexExpected('halfvec', status.column_dims)) {
    return { eligible: false, reason: 'dims_unsupported', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
  }
  if (setting.via !== null && setting.enabled) {
    return { eligible: true, reason: 'explicit_opt_in', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
  }
  if (status.column_dims > PGVECTOR_HNSW_VECTOR_MAX_DIMS) {
    return { eligible: true, reason: 'dims_above_fp32_cap', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
  }
  if (thresholdBytes === null) {
    return { eligible: false, reason: 'cache_capacity_unknown', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: null };
  }
  if (effectiveFp32Bytes > thresholdBytes) {
    return { eligible: true, reason: 'exceeds_cache_threshold', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
  }
  return { eligible: false, reason: 'below_size_threshold', effective_fp32_bytes: effectiveFp32Bytes, threshold_bytes: thresholdBytes };
}

/** Read-only catalog inspection of content_chunks HNSW indexes, memory settings, and halfvec readiness. */
export async function inspectHalfvecChunkIndexState(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'>,
): Promise<HalfvecIndexStatus> {
  if (!isPostgresEngineKind(engine.kind)) throw vectorHalfvecUnsupportedEngine();
  const [meta] = await engine.executeRaw<{
    extversion: string | null;
    has_halfvec_type: boolean;
    col_type: string | null;
    col_dims: number | null;
    row_est: number | null;
    has_rows: boolean;
    table_bytes?: string | number | null;
    shared_buffers_bytes?: string | number | null;
    maintenance_work_mem_bytes?: string | number | null;
    max_parallel_maintenance_workers?: string | number | null;
    upgrade_state: string | null;
  }>(
    `-- chunk-visibility-ok: catalog/empty-table check only; returns boolean existence, never chunk rows
     SELECT
       (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS extversion,
       EXISTS (SELECT 1 FROM pg_type WHERE typname = 'halfvec') AS has_halfvec_type,
       (SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
         WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
           AND a.attnum > 0 AND NOT a.attisdropped) AS col_type,
       (SELECT a.atttypmod FROM pg_attribute a
         WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
           AND a.attnum > 0 AND NOT a.attisdropped) AS col_dims,
       (SELECT GREATEST(c.reltuples, 0)::bigint FROM pg_class c WHERE c.oid = to_regclass('content_chunks')) AS row_est,
       CASE WHEN to_regclass('content_chunks') IS NOT NULL
         THEN EXISTS (SELECT 1 FROM content_chunks WHERE embedding IS NOT NULL LIMIT 1)
         ELSE false
       END AS has_rows,
       CASE WHEN to_regclass('content_chunks') IS NOT NULL
         THEN pg_catalog.row_security_active(to_regclass('content_chunks'))
         ELSE NULL
       END AS row_security_active,
       CASE WHEN to_regclass('content_chunks') IS NOT NULL
         THEN pg_table_size(to_regclass('content_chunks'))::bigint
         ELSE 0
       END AS table_bytes,
       pg_size_bytes(current_setting('shared_buffers', true))::bigint AS shared_buffers_bytes,
       pg_size_bytes(current_setting('maintenance_work_mem', true))::bigint AS maintenance_work_mem_bytes,
       NULLIF(current_setting('max_parallel_maintenance_workers', true), '')::int AS max_parallel_maintenance_workers,
       CASE WHEN to_regclass('config') IS NOT NULL
         THEN (SELECT value FROM config WHERE key = '${VECTOR_HALFVEC_STATE_KEY}' LIMIT 1)
         ELSE NULL
       END AS upgrade_state`,
  );
  const rawIndexes = await engine.executeRaw<{
    name: string;
    valid: boolean;
    ready: boolean;
    bytes: string | number;
    def: string;
  }>(
    `SELECT c.relname AS name, i.indisvalid AS valid, i.indisready AS ready,
            pg_relation_size(c.oid)::bigint AS bytes,
            pg_get_indexdef(i.indexrelid) AS def
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN pg_am am ON am.oid = c.relam
      WHERE i.indrelid = to_regclass('content_chunks') AND am.amname = 'hnsw'
      ORDER BY c.relname`,
  );

  const colDims = meta?.col_dims !== null && meta?.col_dims !== undefined && Number(meta.col_dims) > 0
    ? Number(meta.col_dims)
    : null;
  let fp32Index: ChunkIndexEntry | null = null;
  let halfvecIndex: ChunkIndexEntry | null = null;

  for (const row of rawIndexes) {
    const parsedHv = parseHalfvecChunkIndexDef(row.def);
    if (parsedHv) {
      const preferRow = !halfvecIndex
        || row.name === HALFVEC_CHUNK_INDEX_NAME
        || (halfvecIndex.name !== HALFVEC_CHUNK_INDEX_NAME && row.valid && !halfvecIndex.valid);
      if (preferRow) {
        halfvecIndex = {
          name: row.name,
          valid: row.valid === true,
          ready: row.ready === true,
          bytes: Number(row.bytes),
          dims: parsedHv.dims,
          def: row.def,
        };
      }
      continue;
    }
    if (row.name === 'idx_chunks_embedding' || /USING hnsw \(embedding vector_cosine_ops\)/i.test(row.def)) {
      fp32Index ??= {
        name: row.name,
        valid: row.valid === true,
        ready: row.ready === true,
        bytes: Number(row.bytes),
        def: row.def,
      };
    }
  }

  const halfvecSupported = supportsHalfvec(meta?.extversion ?? undefined) && meta?.has_halfvec_type === true;
  const parsedExistingHv = halfvecIndex ? parseHalfvecChunkIndexDef(halfvecIndex.def) : null;
  const halfvecReady = Boolean(
    halfvecSupported
    && meta?.col_type === 'vector'
    && colDims !== null
    && colDims <= PGVECTOR_HNSW_HALFVEC_MAX_DIMS
    && halfvecIndex?.valid
    && halfvecIndex.ready
    && halfvecIndex.dims === colDims
    && parsedExistingHv
    && isFullCorpusHalfvecWhere(parsedExistingHv.whereClause),
  );

  const rawRlsActive = (meta as { row_security_active?: boolean | null } | undefined)?.row_security_active;
  const rowSecurityActive: boolean | null = rawRlsActive === true ? true : rawRlsActive === false ? false : null;
  const rowEst = Math.max(Number(meta?.row_est ?? 0), meta?.has_rows ? 1 : 0);
  const tableBytes = meta?.table_bytes !== null && meta?.table_bytes !== undefined && Number.isFinite(Number(meta.table_bytes))
    ? Math.max(0, Number(meta.table_bytes))
    : 0;
  const sharedBuffersBytes = meta?.shared_buffers_bytes !== null && meta?.shared_buffers_bytes !== undefined && Number.isFinite(Number(meta.shared_buffers_bytes))
    ? Math.max(0, Number(meta.shared_buffers_bytes))
    : null;
  const mwmBytes = meta?.maintenance_work_mem_bytes !== null && meta?.maintenance_work_mem_bytes !== undefined && Number.isFinite(Number(meta.maintenance_work_mem_bytes))
    ? Math.max(0, Number(meta.maintenance_work_mem_bytes))
    : null;
  const maxParallelWorkers = meta?.max_parallel_maintenance_workers !== null && meta?.max_parallel_maintenance_workers !== undefined && Number.isFinite(Number(meta.max_parallel_maintenance_workers))
    ? Math.max(0, Number(meta.max_parallel_maintenance_workers))
    : null;

  // Never trust stale reltuples alone: prefer exact fp32_index bytes / 2 when present (measured 0.50x on pgvector 0.8 PG16 at 1536d),
  // otherwise take max(reltuples heuristic, pg_table_size * 0.6) so bulk-loaded un-ANALYZEd tables stay safe.
  const estFromReltuples = colDims !== null && rowEst > 0 ? Math.ceil(rowEst * (colDims * 2 + 640)) : 0;
  const estFromTable = tableBytes > 0 && (rowEst > 0 || rowSecurityActive !== false) ? Math.ceil(tableBytes * 0.6) : 0;
  // Never trust bytes from an INVALID/partial/dim-mismatched index stub (interrupted
  // CONCURRENTLY build can leave a 0-byte or tiny stub that would collapse disk & 16 GiB cap guards).
  const validHalfvecBytes = halfvecReady && halfvecIndex && halfvecIndex.bytes > 0
    ? halfvecIndex.bytes
    : 0;
  const validFp32Bytes = fp32Index && fp32Index.valid && fp32Index.ready && fp32Index.bytes > 0
    ? fp32Index.bytes
    : 0;
  const estHalfvecBytes = validHalfvecBytes > 0
    ? validHalfvecBytes
    : validFp32Bytes > 0
      ? Math.ceil(validFp32Bytes / 2)
      : Math.max(estFromReltuples, estFromTable) > 0
        ? Math.max(estFromReltuples, estFromTable)
        : null;
  const estPeakTempBytes = estHalfvecBytes !== null
    ? (fp32Index?.bytes ?? 0) + (halfvecReady ? 0 : estHalfvecBytes)
    : null;

  const defaultElig = evaluateHalfvecAutoEligibility(
    {
      halfvec_supported: halfvecSupported,
      column_type: meta?.col_type ?? null,
      column_dims: colDims,
      fp32_index: fp32Index,
      embedded_chunks_estimate: rowEst,
      table_bytes: tableBytes,
      shared_buffers_bytes: sharedBuffersBytes,
    },
    { enabled: true, via: null },
  );

  return {
    pgvector_version: meta?.extversion ?? null,
    halfvec_supported: halfvecSupported,
    column_type: meta?.col_type ?? null,
    column_dims: colDims,
    embedded_chunks_estimate: rowEst,
    table_bytes: tableBytes,
    row_security_active: rowSecurityActive,
    shared_buffers_bytes: sharedBuffersBytes,
    maintenance_work_mem_bytes: mwmBytes,
    max_parallel_maintenance_workers: maxParallelWorkers,
    fp32_index: fp32Index,
    halfvec_index: halfvecIndex,
    halfvec_ready_for_search: halfvecReady,
    upgrade_state: meta?.upgrade_state ?? null,
    estimated_halfvec_bytes: estHalfvecBytes,
    estimated_peak_temp_bytes: estPeakTempBytes,
    auto_threshold_bytes: defaultElig.threshold_bytes,
    auto_eligible: defaultElig.eligible,
    auto_eligibility_reason: defaultElig.reason,
  };
}

/**
 * Fail-closed disk headroom guard before running CREATE INDEX CONCURRENTLY for
 * idx_chunks_embedding_halfvec (DEFAULT-290115 / AUTOPLAN-290144).
 *
 * - Empty tables need zero headroom.
 * - Populated tables require max(64 MiB, 2.5 * estimated_halfvec_bytes) verified
 *   via explicit override, diskLimitBytes - pg_database_size, or local statfs
 *   (only when Postgres is local and data_directory exists locally).
 * - If free disk cannot be verified (remote/managed/Docker Postgres without
 *   explicit headroom) OR estimated size exceeds maxAutoIndexBytes, FAILS CLOSED.
 */
export async function checkHalfvecDiskHeadroom(
  engine: Pick<BrainEngine, 'executeRaw'>,
  status: Pick<HalfvecIndexStatus, 'embedded_chunks_estimate' | 'estimated_halfvec_bytes'> & { table_bytes?: number },
  opts: HalfvecDiskCheckOpts = {},
): Promise<HalfvecDiskHeadroom> {
  if (status.embedded_chunks_estimate <= 0 && (status.table_bytes ?? 0) <= 0) {
    return { ok: true, required_bytes: 0, available_bytes: null, source: 'empty_table' };
  }
  const estBytes = Math.max(0, status.estimated_halfvec_bytes ?? 0);
  const required = Math.max(
    HALFVEC_MIN_DISK_HEADROOM_BYTES,
    Math.ceil(estBytes * HALFVEC_DISK_HEADROOM_MULTIPLIER),
  );
  if (typeof opts.maxAutoIndexBytes === 'number' && Number.isFinite(opts.maxAutoIndexBytes) && estBytes > opts.maxAutoIndexBytes) {
    return {
      ok: false,
      required_bytes: required,
      available_bytes: null,
      source: 'size_cap',
      reason: 'exceeds_auto_size_cap',
    };
  }
  if (typeof opts.availableDiskBytes === 'number' && Number.isFinite(opts.availableDiskBytes)) {
    const avail = Math.max(0, Math.floor(opts.availableDiskBytes));
    const ok = avail >= required;
    return { ok, required_bytes: required, available_bytes: avail, source: 'override', ...(ok ? {} : { reason: 'insufficient_disk_headroom' }) };
  }
  if (typeof opts.diskLimitBytes === 'number' && Number.isFinite(opts.diskLimitBytes)) {
    try {
      const [row] = await engine.executeRaw<{ db_bytes?: string | number | null }>(
        'SELECT pg_database_size(current_database())::bigint AS db_bytes',
      );
      const dbBytes = row?.db_bytes !== null && row?.db_bytes !== undefined ? Number(row.db_bytes) : NaN;
      if (!Number.isFinite(dbBytes) || dbBytes < 0) {
        return { ok: false, required_bytes: required, available_bytes: null, source: 'unverified', reason: 'disk_headroom_unverified' };
      }
      const avail = Math.max(0, Math.floor(opts.diskLimitBytes) - dbBytes);
      const ok = avail >= required;
      return { ok, required_bytes: required, available_bytes: avail, source: 'disk_limit', ...(ok ? {} : { reason: 'insufficient_disk_headroom' }) };
    } catch (err) { // silent-read-ok: fail closed when pg_database_size is restricted
      rethrowCapabilityRefusal(err);
      return { ok: false, required_bytes: required, available_bytes: null, source: 'unverified', reason: 'disk_headroom_unverified' };
    }
  }
  try {
    let dataDir: string | undefined;
    let serverAddr: string | null | undefined;
    const rows = await engine.executeRaw<{ data_directory?: string | null; server_addr?: string | null }>(
      `SELECT current_setting('data_directory', true) AS data_directory, host(inet_server_addr()) AS server_addr`,
    );
    dataDir = rows[0]?.data_directory ?? undefined;
    serverAddr = rows[0]?.server_addr ?? null;
    if (!dataDir) {
      const [showRow] = await engine.executeRaw<{ data_directory: string }>('SHOW data_directory');
      dataDir = showRow?.data_directory;
    }
    const probe = opts.statfs ?? ((p: string) => statfsSync(p));
    const canStat = Boolean(dataDir && (opts.statfs || (isClientTargetLocal(engine) && isLocalServerAddr(serverAddr) && existsSync(dataDir))));
    if (canStat && dataDir) {
      const s = probe(dataDir);
      const avail = Number(s.bavail) * Number(s.bsize);
      if (Number.isFinite(avail) && avail >= 0) {
        const ok = avail >= required;
        return { ok, required_bytes: required, available_bytes: Math.floor(avail), source: 'statfs', ...(ok ? {} : { reason: 'insufficient_disk_headroom' }) };
      }
    }
  } catch (err) { // silent-read-ok: SHOW data_directory requires superuser/pg_read_all_settings; fail closed below
    rethrowCapabilityRefusal(err);
  }
  return {
    ok: false,
    required_bytes: required,
    available_bytes: null,
    source: 'unverified',
    reason: 'disk_headroom_unverified',
  };
}

/**
 * Fail-closed /dev/shm DSM headroom guard (AUTOPLAN-290144): refuses builds when
 * maintenance_work_mem >= /dev/shm (which causes parallel HNSW builds to fail
 * mid-build with "could not resize shared memory segment: No space left on device")
 * or when parallel workers are enabled on a remote/container host with unverified /dev/shm.
 */
export async function checkHalfvecDsmHeadroom(
  engine: Pick<BrainEngine, 'executeRaw'>,
  status: Pick<HalfvecIndexStatus, 'embedded_chunks_estimate'> & {
    table_bytes?: number;
    maintenance_work_mem_bytes?: number | null;
    max_parallel_maintenance_workers?: number | null;
  },
  opts: HalfvecDsmCheckOpts = {},
): Promise<HalfvecDsmHeadroom> {
  if (status.embedded_chunks_estimate <= 0 && (status.table_bytes ?? 0) <= 0) {
    return { ok: true, maintenance_work_mem_bytes: 0, shm_available_bytes: null, max_parallel_maintenance_workers: 0, source: 'empty_table' };
  }

  const explicitMwm = typeof opts.maintenanceWorkMemBytes === 'number' && Number.isFinite(opts.maintenanceWorkMemBytes)
    ? Math.max(0, Math.floor(opts.maintenanceWorkMemBytes))
    : null;
  const explicitWorkers = typeof opts.maxParallelMaintenanceWorkers === 'number' && Number.isFinite(opts.maxParallelMaintenanceWorkers)
    ? Math.max(0, Math.floor(opts.maxParallelMaintenanceWorkers))
    : null;
  // Query live connection GUCs (preferring the actual reserved DDL connection's
  // maintenance_work_mem / max_parallel_maintenance_workers over a stale read-pool status).
  let liveMwm: number | null = null;
  let liveWorkers: number | null = null;
  let dsmType: string | null = null;
  let serverAddr: string | null = null;
  let dataDir: string | null = null;

  try {
    // Keep GUC_SUPERUSER_ONLY data_directory OUT of this query so non-superuser roles
    // (Supabase, RDS, Neon) never abort with 42501 and lose mwm/workers/server_addr.
    const [row] = await engine.executeRaw<{
      mwm?: string | number | null;
      workers?: string | number | null;
      dsm_type?: string | null;
      server_addr?: string | null;
      data_directory?: string | null;
    }>(
      `SELECT pg_size_bytes(current_setting('maintenance_work_mem', true))::bigint AS mwm,
              NULLIF(current_setting('max_parallel_maintenance_workers', true), '')::int AS workers,
              current_setting('dynamic_shared_memory_type', true) AS dsm_type,
              host(inet_server_addr()) AS server_addr`,
    );
    if (row?.mwm !== null && row?.mwm !== undefined && Number.isFinite(Number(row.mwm))) {
      liveMwm = Math.max(0, Number(row.mwm));
    }
    if (row?.workers !== null && row?.workers !== undefined && Number.isFinite(Number(row.workers))) {
      liveWorkers = Math.max(0, Number(row.workers));
    }
    dsmType = typeof row?.dsm_type === 'string' && row.dsm_type.trim() ? row.dsm_type.trim().toLowerCase() : null;
    serverAddr = row?.server_addr ?? null;
    if (typeof row?.data_directory === 'string' && row.data_directory) dataDir = row.data_directory;
  } catch (err) { // silent-read-ok: fall back to status values or fail closed below
    rethrowCapabilityRefusal(err);
  }

  const mwmBytes = explicitMwm ?? liveMwm ?? (status.maintenance_work_mem_bytes ?? null);
  const workers = explicitWorkers ?? liveWorkers ?? (status.max_parallel_maintenance_workers ?? null);

  if (workers === 0) {
    return {
      ok: true,
      maintenance_work_mem_bytes: mwmBytes ?? (64 * 1024 * 1024),
      shm_available_bytes: null,
      max_parallel_maintenance_workers: 0,
      source: 'serial_build',
    };
  }

  // Fail closed when maintenance_work_mem is unreadable (never guess 64 MiB even with --shm-mb).
  if (mwmBytes === null) {
    return {
      ok: false,
      maintenance_work_mem_bytes: 64 * 1024 * 1024,
      shm_available_bytes: null,
      max_parallel_maintenance_workers: workers ?? 2,
      source: 'unverified',
      reason: 'dsm_shm_unverified',
    };
  }

  if (typeof opts.shmAvailableBytes === 'number' && Number.isFinite(opts.shmAvailableBytes)) {
    const shm = Math.max(0, Math.floor(opts.shmAvailableBytes));
    const ok = mwmBytes < shm;
    return {
      ok,
      maintenance_work_mem_bytes: mwmBytes,
      shm_available_bytes: shm,
      max_parallel_maintenance_workers: workers ?? 2,
      source: 'override',
      ...(ok ? {} : { reason: 'maintenance_work_mem_exceeds_shm' }),
    };
  }

  // Fail closed when max_parallel_maintenance_workers could not be read (never default unknown workers to 0).
  if (workers === null) {
    return {
      ok: false,
      maintenance_work_mem_bytes: mwmBytes,
      shm_available_bytes: null,
      max_parallel_maintenance_workers: 2,
      source: 'unverified',
      reason: 'dsm_shm_unverified',
    };
  }

  const clientLocal = isClientTargetLocal(engine);
  if (!dataDir && clientLocal && isLocalServerAddr(serverAddr)) {
    try {
      const [dirRow] = await engine.executeRaw<{ data_directory?: string | null }>(
        `SELECT current_setting('data_directory', true) AS data_directory`,
      );
      dataDir = dirRow?.data_directory ?? null;
    } catch (err) { // silent-read-ok: data_directory requires superuser/pg_read_all_settings; local loopback check still applies
      rethrowCapabilityRefusal(err);
    }
  }

  const localPg = Boolean(
    clientLocal
    && isLocalServerAddr(serverAddr)
    && dataDir
    && existsSync(dataDir),
  );
  const hostPlatform = opts.platform ?? process.platform;

  if (!opts.shmStatfs && ((dsmType && dsmType !== 'posix') || (localPg && hostPlatform === 'darwin'))) {
    return {
      ok: true,
      maintenance_work_mem_bytes: mwmBytes,
      shm_available_bytes: null,
      max_parallel_maintenance_workers: workers,
      source: 'non_posix_dsm',
    };
  }

  if (opts.shmStatfs || (localPg && existsSync('/dev/shm'))) {
    try {
      const probe = opts.shmStatfs ?? ((p: string) => statfsSync(p));
      const s = probe('/dev/shm');
      const shm = Math.floor(Number(s.bavail) * Number(s.bsize));
      if (Number.isFinite(shm) && shm >= 0) {
        const ok = mwmBytes < shm;
        return {
          ok,
          maintenance_work_mem_bytes: mwmBytes,
          shm_available_bytes: shm,
          max_parallel_maintenance_workers: workers,
          source: 'statfs',
          ...(ok ? {} : { reason: 'maintenance_work_mem_exceeds_shm' }),
        };
      }
    } catch (err) { // silent-read-ok: fall through to remote policy if /dev/shm statfs fails
      rethrowCapabilityRefusal(err);
    }
  }

  if (mwmBytes >= HALFVEC_REMOTE_PARALLEL_SHM_FLOOR_BYTES) {
    return {
      ok: false,
      maintenance_work_mem_bytes: mwmBytes,
      shm_available_bytes: null,
      max_parallel_maintenance_workers: workers,
      source: 'unverified',
      reason: 'dsm_shm_unverified',
    };
  }

  return {
    ok: true,
    maintenance_work_mem_bytes: mwmBytes,
    shm_available_bytes: null,
    max_parallel_maintenance_workers: workers,
    source: 'below_remote_shm_floor',
  };
}

/**
 * Execute `fn` while holding session advisory lock `pg_try_advisory_lock(289839)`
 * on a single pinned Postgres connection. Prevents duplicate concurrent halfvec
 * builds across processes/restarts and releases automatically if the process dies.
 */
export async function withHalfvecBuildAdvisoryLock<T>(
  engine: BrainEngine,
  fn: (conn: ReservedConnection) => Promise<T>,
  opts: { signal?: AbortSignal } = {},
): Promise<{ acquired: true; value: T } | { acquired: false; reason?: 'transaction_pooler_unsupported' }> {
  const root = resolveHalfvecRootEngine(engine);
  const session = await withSessionDdlConnection(root, async conn => {
    const [row] = await conn.executeRaw<{ locked?: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [HALFVEC_BUILD_ADVISORY_LOCK_KEY],
    );
    if (row?.locked !== true) return { acquired: false as const };
    try {
      const value = await fn(conn);
      return { acquired: true as const, value };
    } finally {
      try {
        await conn.executeRaw('SELECT pg_advisory_unlock($1)', [HALFVEC_BUILD_ADVISORY_LOCK_KEY]);
      } catch (err) { // silent-read-ok: session disconnect automatically releases advisory lock
        rethrowCapabilityRefusal(err);
      }
    }
  }, opts);
  if (!session.supported) {
    return { acquired: false, reason: session.reason };
  }
  return session.value;
}

export async function runReservedConcurrentDdl(
  engine: BrainEngine,
  sql: string,
  reservedConn?: ReservedConnection,
  opts: { signal?: AbortSignal } = {},
): Promise<void> {
  const exec = async (conn: ReservedConnection): Promise<void> => {
    await conn.executeRaw('SET statement_timeout = 0');
    try {
      await conn.executeRaw(sql);
    } finally {
      try {
        await conn.executeRaw('RESET statement_timeout');
      } catch (err) { // silent-read-ok: best-effort session timeout reset during reserved connection cleanup
        rethrowCapabilityRefusal(err);
      }
    }
  };
  if (reservedConn) {
    await exec(reservedConn);
    return;
  }
  const root = resolveHalfvecRootEngine(engine);
  const session = await withSessionDdlConnection(root, exec, opts);
  if (!session.supported) {
    throw opError(
      'invalid_params',
      'Cannot run concurrent halfvec index DDL over a transaction-mode pooler without a direct Postgres DDL connection.',
      'Configure GBRAIN_DIRECT_DATABASE_URL (session/direct Postgres connection) and retry.',
    );
  }
}

/**
 * Schema-replay guard (HALFVEC-289839 / AUTOPLAN-290144 Eng Outside F3):
 * When an existing Postgres brain has intentionally dropped idx_chunks_embedding
 * (halfvec-only mode) and maintains a full-corpus halfvec expression HNSW index
 * on content_chunks.embedding — EVEN IF transiently INVALID during an interrupted
 * or in-flight rebuild — or carries an active halfvec-only state on a populated
 * table with no fp32 index, strip the canonical fp32 HNSW CREATE INDEX from the
 * replayed schema SQL so upgrades and forced schema replays NEVER run a blocking
 * non-concurrent CREATE INDEX on content_chunks.
 */
export async function stripCanonicalChunkEmbeddingIndexIfHalfvecOnly(
  conn: { unsafe(sql: string): PromiseLike<unknown> } | (<T>(sql: string) => Promise<T[]>),
  sqlText: string,
): Promise<string> {
  const run = typeof (conn as { unsafe?: unknown })?.unsafe === 'function'
    ? <T>(sql: string) => Promise.resolve((conn as { unsafe(sql: string): PromiseLike<unknown> }).unsafe(sql)) as Promise<T[]>
    : (conn as <T>(sql: string) => Promise<T[]>);
  try {
    const rows = await run<{
      col_type: string | null;
      col_dims: number | null;
      has_fp32: boolean;
      has_rows?: boolean;
      upgrade_state?: string | null;
      indexdef: string | null;
    }>(
      `-- chunk-visibility-ok: catalog/empty-table check only; returns boolean existence, never chunk rows
       SELECT
         (SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
           WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
             AND a.attnum > 0 AND NOT a.attisdropped) AS col_type,
         (SELECT a.atttypmod FROM pg_attribute a
           WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
             AND a.attnum > 0 AND NOT a.attisdropped) AS col_dims,
         EXISTS (
           SELECT 1 FROM pg_index i2
           JOIN pg_class c2 ON c2.oid = i2.indexrelid
           WHERE i2.indrelid = to_regclass('content_chunks')
             AND c2.relname = 'idx_chunks_embedding'
         ) AS has_fp32,
         CASE WHEN to_regclass('content_chunks') IS NOT NULL
           THEN EXISTS (SELECT 1 FROM content_chunks LIMIT 1)
           ELSE NULL
         END AS has_rows,
         CASE WHEN to_regclass('content_chunks') IS NOT NULL
           THEN pg_catalog.row_security_active(to_regclass('content_chunks'))
           ELSE NULL
         END AS row_security_active,
         CASE WHEN to_regclass('content_chunks') IS NOT NULL
           THEN pg_relation_size(to_regclass('content_chunks'), 'main')::bigint
           ELSE NULL
         END AS heap_bytes,
         (SELECT GREATEST(c.reltuples, 0)::bigint FROM pg_class c WHERE c.oid = to_regclass('content_chunks')) AS row_est,
         CASE WHEN to_regclass('config') IS NOT NULL
           THEN (SELECT value FROM config WHERE key = '${VECTOR_HALFVEC_STATE_KEY}' LIMIT 1)
           ELSE NULL
         END AS upgrade_state,
         hv.indexdef
       FROM (SELECT 1) AS _probe
       LEFT JOIN (
         SELECT pg_get_indexdef(i.indexrelid) AS indexdef
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_am am ON am.oid = c.relam
         WHERE i.indrelid = to_regclass('content_chunks')
           AND am.amname = 'hnsw'
         ORDER BY c.relname
       ) hv ON true`,
    );
    const first = rows[0];
    const dims = Number(first?.col_dims);
    if (!first || first.has_fp32 === true || first.col_type !== 'vector' || !Number.isInteger(dims) || dims < 1) {
      return sqlText;
    }
    const hasAnyFullCorpusHalfvec = rows.some(r => {
      const parsed = typeof r.indexdef === 'string' ? parseHalfvecChunkIndexDef(r.indexdef) : null;
      return !!parsed && parsed.dims === dims && isFullCorpusHalfvecWhere(parsed.whereClause);
    });
    const rlsMeta = first as { row_security_active?: boolean | null; heap_bytes?: string | number | null; row_est?: string | number | null };
    const tablePopulated = first.has_rows !== false
      || rlsMeta.row_security_active !== false
      || rlsMeta.heap_bytes === null
      || rlsMeta.heap_bytes === undefined
      || !Number.isFinite(Number(rlsMeta.heap_bytes))
      || Number(rlsMeta.heap_bytes) > 0
      || Number(rlsMeta.row_est ?? 0) > 0;
    const isHalfvecStateOnPopulated = Boolean(
      tablePopulated
      && typeof first.upgrade_state === 'string'
      && (first.upgrade_state === 'ready' || first.upgrade_state.startsWith('retry:')),
    );
    return (hasAnyFullCorpusHalfvec || isHalfvecStateOnPopulated)
      ? stripChunkEmbeddingHnswIndexSql(sqlText)
      : sqlText;
  } catch (err) { // silent-read-ok: fresh or restricted DB without content_chunks falls through to canonical schema replay
    rethrowCapabilityRefusal(err);
    return sqlText;
  }
}

/**
 * Build `idx_chunks_embedding_halfvec` CONCURRENTLY on Postgres under the
 * single-builder session advisory lock after verifying fail-closed disk and
 * /dev/shm DSM headroom. Optionally drops `idx_chunks_embedding` ONLY after
 * the halfvec index is verified valid and dim-matched.
 */
export async function buildHalfvecChunkIndex(
  engine: BrainEngine,
  opts: HalfvecBuildOpts = {},
): Promise<HalfvecBuildResult> {
  if (!isPostgresEngineKind(engine.kind)) throw vectorHalfvecUnsupportedEngine();
  const started = performance.now();
  const outerExec = makeConnBackedEngine(engine, opts.reservedConn);
  const before = await inspectHalfvecChunkIndexState(outerExec);
  if (!before.halfvec_supported) throw vectorHalfvecExtensionUnsupported(before.pgvector_version);
  if (before.column_type !== 'vector' || !before.column_dims || !hnswIndexExpected('halfvec', before.column_dims)) {
    throw opError(
      'invalid_params',
      `content_chunks.embedding is ${before.column_type ?? 'missing'}(${before.column_dims ?? '?'}); halfvec expression HNSW requires vector(1..${PGVECTOR_HNSW_HALFVEC_MAX_DIMS}).`,
      'Check the column width with `gbrain doctor --only vector_plan --json`.',
    );
  }
  if (opts.dryRun) {
    const disk = await checkHalfvecDiskHeadroom(outerExec, before, opts);
    const dsm = await checkHalfvecDsmHeadroom(outerExec, before, opts);
    return {
      action: 'build',
      dry_run: true,
      built: false,
      already_valid: before.halfvec_ready_for_search,
      dropped_fp32_index: false,
      elapsed_ms: Math.round(performance.now() - started),
      status: { ...before, disk_headroom: disk, dsm_headroom: dsm },
    };
  }

  const active = await checkActiveBuild(outerExec, HALFVEC_CHUNK_INDEX_NAME);
  if (active.active && !opts.force) {
    throw opError(
      'invalid_params',
      `An active index build for ${HALFVEC_CHUNK_INDEX_NAME} is already running (pid ${active.pid}).`,
      'Wait for the in-flight index build to finish before retrying.',
    );
  }
  const rootEngine = resolveHalfvecRootEngine(engine);
  if (opts.dropFp32Index) {
    const envSetting = readVectorHalfvecIndex(undefined, opts.env);
    const envOptOut = envSetting.via === 'env' ? envSetting.enabled : undefined;
    const fileCfg = opts.fileConfig ?? FILE_CONFIG_BY_ENGINE.get(rootEngine);
    const fileOptOut = parseVectorHalfvecFlag(fileCfg?.search?.vector_halfvec_index);
    if (envOptOut === false || fileOptOut === false) {
      throw opError(
        'invalid_params',
        `Refusing --drop-fp32-index while halfvec search is disabled by ${envOptOut === false ? VECTOR_HALFVEC_INDEX_ENV : 'config file'} (dropping idx_chunks_embedding would degrade vector search to unindexed sequential scans).`,
        `Unset ${VECTOR_HALFVEC_INDEX_ENV}=0 / enable search.vector_halfvec_index in config.json before retrying with --drop-fp32-index.`,
      );
    }
  }

  const executeBuild = async (reservedConn?: ReservedConnection): Promise<{ built: boolean; alreadyValid: boolean; droppedFp32: boolean }> => {
    const exec = makeConnBackedEngine(engine, reservedConn);
    const current = await inspectHalfvecChunkIndexState(exec);
    let built = false;
    let alreadyValid = false;
    const existing = current.halfvec_index;
    const existingParsed = existing ? parseHalfvecChunkIndexDef(existing.def) : null;
    const existingCanonical = existing?.name === HALFVEC_CHUNK_INDEX_NAME ? existing : null;
    if (
      existingCanonical
      && existingCanonical.valid
      && existingCanonical.ready
      && existingCanonical.dims === current.column_dims
      && existingParsed
      && !isFullCorpusHalfvecWhere(existingParsed.whereClause)
    ) {
      throw opError(
        'invalid_params',
        `${HALFVEC_CHUNK_INDEX_NAME} already exists as a partial index (${existingParsed.whereClause}), which cannot serve full-corpus vector search.`,
        `Drop it explicitly with 'gbrain embeddings halfvec drop' (or DROP INDEX CONCURRENTLY ${HALFVEC_CHUNK_INDEX_NAME}) before running 'gbrain embeddings halfvec build', so search does not stay on fp32 fallback.`,
      );
    }
    const needsBuild = !existingCanonical
      || !existingCanonical.valid
      || !existingCanonical.ready
      || existingCanonical.dims !== current.column_dims
      || !current.halfvec_ready_for_search;

    if (!needsBuild) {
      alreadyValid = true;
    } else {
      if (!opts.skipDiskCheck) {
        const headroom = await checkHalfvecDiskHeadroom(exec, current, opts);
        if (!headroom.ok) throw vectorHalfvecInsufficientDisk(headroom);
      }
      if (!opts.skipDsmCheck) {
        const dsm = await checkHalfvecDsmHeadroom(exec, current, opts);
        if (!dsm.ok) throw vectorHalfvecInsufficientShm(dsm);
      }
      const canonicalValidity = await annIndexValidity(exec, HALFVEC_CHUNK_INDEX_NAME);
      if (canonicalValidity === false || (existingCanonical && existingCanonical.dims !== current.column_dims)) {
        if (active.restricted && !opts.force) {
          throw opError(
            'invalid_params',
            `Refusing to drop invalid ${HALFVEC_CHUNK_INDEX_NAME}: pg_stat_activity is restricted and cannot rule out a concurrent build.`,
            'Verify no CREATE INDEX is active on content_chunks, then retry with --force.',
          );
        }
        await runReservedConcurrentDdl(engine, `DROP INDEX CONCURRENTLY IF EXISTS ${HALFVEC_CHUNK_INDEX_NAME}`, reservedConn, { signal: opts.signal });
      }
      const createSql = halfvecChunkIndexSql(current.column_dims!, { concurrently: true, ifNotExists: true });
      await runReservedConcurrentDdl(engine, createSql, reservedConn, { signal: opts.signal });
      if (await annIndexValidity(exec, HALFVEC_CHUNK_INDEX_NAME) !== true) {
        throw new Error(`${HALFVEC_CHUNK_INDEX_NAME} is not valid after CONCURRENTLY build; retry build or drop it.`);
      }
      built = true;
    }

    let droppedFp32 = false;
    if (opts.dropFp32Index) {
      const afterBuild = await inspectHalfvecChunkIndexState(exec);
      if (!afterBuild.halfvec_ready_for_search) {
        throw new Error(`Refusing to drop idx_chunks_embedding: ${HALFVEC_CHUNK_INDEX_NAME} is not verified valid and ready.`);
      }
      // If a prior rollback persisted search.vector_halfvec_index = 'false' in DB config,
      // re-enable it BEFORE dropping idx_chunks_embedding so search never degrades to seq scan.
      // Fail closed on real DB errors (tolerate only 42P01 missing config table on unit mocks).
      if (typeof exec.getConfig === 'function' && typeof exec.setConfig === 'function') {
        let curFlag: string | null = null;
        try {
          curFlag = await exec.getConfig(VECTOR_HALFVEC_INDEX_KEY);
        } catch (err) {
          rethrowCapabilityRefusal(err);
          const code = (err as { code?: string })?.code;
          if (code !== '42P01') {
            throw opError(
              'internal_error',
              `Refusing to drop idx_chunks_embedding: could not verify ${VECTOR_HALFVEC_INDEX_KEY} in DB config (${err instanceof Error ? err.message : String(err)}).`,
              'Ensure the Postgres role can read and update the config table, then retry.',
            );
          }
        }
        if (parseVectorHalfvecFlag(curFlag) === false) {
          await exec.setConfig(VECTOR_HALFVEC_INDEX_KEY, 'true');
          const merged = MERGED_CONFIG_BY_ENGINE.get(rootEngine);
          if (merged?.search && parseVectorHalfvecFlag(merged.search.vector_halfvec_index) === false) {
            merged.search.vector_halfvec_index = true;
          }
        }
      }
      if (afterBuild.fp32_index) {
        await runReservedConcurrentDdl(
          engine,
          `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(afterBuild.fp32_index.name)}`,
          reservedConn,
          { signal: opts.signal },
        );
        droppedFp32 = true;
      }
    }
    return { built, alreadyValid, droppedFp32 };
  };

  let outcome: { built: boolean; alreadyValid: boolean; droppedFp32: boolean };
  if (opts.skipAdvisoryLock) {
    outcome = await executeBuild(opts.reservedConn);
  } else {
    const locked = await withHalfvecBuildAdvisoryLock(engine, conn => executeBuild(conn), { signal: opts.signal });
    if (!locked.acquired) {
      throw opError(
        'invalid_params',
        locked.reason === 'transaction_pooler_unsupported'
          ? 'Cannot build idx_chunks_embedding_halfvec over a transaction-mode pooler without a direct Postgres DDL connection.'
          : `Another process currently holds the halfvec index build advisory lock (${HALFVEC_BUILD_ADVISORY_LOCK_KEY}).`,
        locked.reason === 'transaction_pooler_unsupported'
          ? 'Configure GBRAIN_DIRECT_DATABASE_URL (session/direct Postgres connection) and retry.'
          : 'Wait for the in-flight halfvec index build to finish before retrying.',
      );
    }
    outcome = locked.value;
  }

  if (typeof outerExec.setConfig === 'function') {
    try { await outerExec.setConfig(VECTOR_HALFVEC_STATE_KEY, 'ready'); } catch (err) { // silent-read-ok: optional state stamp on test mocks without config table
      rethrowCapabilityRefusal(err);
    }
  }
  invalidateHalfvecCatalogCache(engine);
  const status = await inspectHalfvecChunkIndexState(outerExec);
  return {
    action: 'build',
    dry_run: false,
    built: outcome.built,
    already_valid: outcome.alreadyValid,
    dropped_fp32_index: outcome.droppedFp32,
    elapsed_ms: Math.round(performance.now() - started),
    status,
  };
}

/**
 * Roll back `idx_chunks_embedding_halfvec` CONCURRENTLY on Postgres.
 * - Validates 2,000d fp32 HNSW cap BEFORE mutating config or dropping anything.
 * - When `restoreFp32Index` is set, rebuilds `idx_chunks_embedding` CONCURRENTLY
 *   FIRST and verifies it valid before dropping.
 * - Persists `search.vector_halfvec_index = false` and `search.vector_halfvec_state = 'opted_out'`
 *   BEFORE dropping `idx_chunks_embedding_halfvec` so background default-ON builders
 *   never re-create it (AUTOPLAN-290144 Precondition 5).
 */
export async function dropHalfvecChunkIndex(
  engine: BrainEngine,
  opts: HalfvecDropOpts = {},
): Promise<HalfvecDropResult> {
  if (!isPostgresEngineKind(engine.kind)) throw vectorHalfvecUnsupportedEngine();
  const started = performance.now();
  const before = await inspectHalfvecChunkIndexState(engine);
  if (opts.dryRun) {
    return {
      action: 'drop',
      dry_run: true,
      dropped_halfvec_index: false,
      restored_fp32_index: false,
      persisted_opt_out: false,
      elapsed_ms: Math.round(performance.now() - started),
      status: before,
    };
  }

  if (before.halfvec_index) {
    const activeHv = await checkActiveBuild(engine, before.halfvec_index.name);
    if ((activeHv.active || (activeHv.restricted && !before.halfvec_index.valid)) && !opts.force) {
      throw opError(
        'invalid_params',
        activeHv.active
          ? `An active index build for ${before.halfvec_index.name} is already running (pid ${activeHv.pid}).`
          : `Refusing to drop invalid ${before.halfvec_index.name}: pg_stat_activity is restricted and cannot rule out a concurrent build.`,
        `Wait for the in-flight ${before.halfvec_index.name} build to finish before dropping it (or pass --force once verified).`,
      );
    }
  }
  if (
    opts.restoreFp32Index
    && (before.column_type !== 'vector' || before.column_dims === null || !hnswIndexExpected('vector', before.column_dims))
  ) {
    throw opError(
      'invalid_params',
      `Refusing to drop ${before.halfvec_index?.name ?? HALFVEC_CHUNK_INDEX_NAME} with --restore-fp32-index: content_chunks.embedding is ${before.column_type ?? 'missing'}(${before.column_dims ?? '?'}), which exceeds pgvector's 2000-dimension fp32 HNSW cap so no fp32 HNSW replacement can be built.`,
      'Keep the halfvec index, or re-run gbrain embeddings halfvec drop without --restore-fp32-index only if you explicitly accept exact vector scans.',
    );
  }

  const executeDrop = async (reservedConn?: ReservedConnection): Promise<{ restoredFp32: boolean; droppedHalfvec: boolean; persistedOptOut: boolean }> => {
    const exec = makeConnBackedEngine(engine, reservedConn);
    // Re-inspect catalog state inside the advisory lock (closes TOCTOU against concurrent build/drop).
    const lockedState = await inspectHalfvecChunkIndexState(exec);
    if (
      opts.restoreFp32Index
      && (lockedState.column_type !== 'vector' || lockedState.column_dims === null || !hnswIndexExpected('vector', lockedState.column_dims))
    ) {
      throw opError(
        'invalid_params',
        `Refusing to drop ${lockedState.halfvec_index?.name ?? HALFVEC_CHUNK_INDEX_NAME} with --restore-fp32-index: content_chunks.embedding is ${lockedState.column_type ?? 'missing'}(${lockedState.column_dims ?? '?'}), which exceeds pgvector's 2000-dimension fp32 HNSW cap so no fp32 HNSW replacement can be built.`,
        'Keep the halfvec index, or re-run gbrain embeddings halfvec drop without --restore-fp32-index only if you explicitly accept exact vector scans.',
      );
    }

    let restoredFp32 = false;
    if (
      opts.restoreFp32Index
      && (!lockedState.fp32_index || !lockedState.fp32_index.valid || !lockedState.fp32_index.ready)
    ) {
      const fp32TargetName = lockedState.fp32_index?.name ?? 'idx_chunks_embedding';
      const activeFp32 = await checkActiveBuild(exec, fp32TargetName);
      if ((activeFp32.active || (activeFp32.restricted && lockedState.fp32_index && !lockedState.fp32_index.valid)) && !opts.force) {
        throw opError(
          'invalid_params',
          activeFp32.active
            ? `An active index build for ${fp32TargetName} is already running (pid ${activeFp32.pid}).`
            : `Refusing to drop invalid ${fp32TargetName}: pg_stat_activity is restricted and cannot rule out a concurrent build.`,
          `Wait for the in-flight ${fp32TargetName} build to finish before retrying (or pass --force once verified).`,
        );
      }
      if (lockedState.fp32_index && !lockedState.fp32_index.valid) {
        await runReservedConcurrentDdl(
          engine,
          `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(lockedState.fp32_index.name)}`,
          reservedConn,
        );
      }
      await runReservedConcurrentDdl(
        engine,
        'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_chunks_embedding ON content_chunks USING hnsw (embedding vector_cosine_ops)',
        reservedConn,
      );
      if (await annIndexValidity(exec, 'idx_chunks_embedding') !== true) {
        throw new Error('idx_chunks_embedding is not valid after restore; kept halfvec index intact.');
      }
      restoredFp32 = true;
    }

    // Persist explicit opt-out BEFORE dropping idx_chunks_embedding_halfvec so
    // default-ON background builders can never race or re-create it after rollback.
    let persistedOptOut = false;
    if (!opts.keepEnabled && typeof exec.setConfig === 'function') {
      await exec.setConfig(VECTOR_HALFVEC_INDEX_KEY, 'false');
      await exec.setConfig(VECTOR_HALFVEC_STATE_KEY, 'opted_out');
      persistedOptOut = true;
    }
    invalidateHalfvecCatalogCache(engine);

    let droppedHalfvec = false;
    if (lockedState.halfvec_index) {
      await runReservedConcurrentDdl(
        engine,
        `DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdentifier(lockedState.halfvec_index.name)}`,
        reservedConn,
      );
      droppedHalfvec = true;
    }
    return { restoredFp32, droppedHalfvec, persistedOptOut };
  };

  const locked = await withHalfvecBuildAdvisoryLock(engine, conn => executeDrop(conn));
  if (!locked.acquired) {
    throw opError(
      'invalid_params',
      locked.reason === 'transaction_pooler_unsupported'
        ? 'Cannot drop idx_chunks_embedding_halfvec over a transaction-mode pooler without a direct Postgres DDL connection.'
        : `Another process currently holds the halfvec index build advisory lock (${HALFVEC_BUILD_ADVISORY_LOCK_KEY}).`,
      locked.reason === 'transaction_pooler_unsupported'
        ? 'Configure GBRAIN_DIRECT_DATABASE_URL (session/direct Postgres connection) and retry.'
        : 'Wait for the in-flight halfvec index operation to finish before rolling back.',
    );
  }

  invalidateHalfvecCatalogCache(engine);
  const status = await inspectHalfvecChunkIndexState(engine);
  return {
    action: 'drop',
    dry_run: false,
    dropped_halfvec_index: locked.value.droppedHalfvec,
    restored_fp32_index: locked.value.restoredFp32,
    persisted_opt_out: locked.value.persistedOptOut,
    elapsed_ms: Math.round(performance.now() - started),
    status,
  };
}
