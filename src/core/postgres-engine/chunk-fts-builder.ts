/**
 * Resumable out-of-band direct-connection builder, two-pass full-column
 * reconciler, and read-only status inspector for the Postgres `chunk_fts`
 * projection (OREGON-281393 PR D1 / GST-7032 Bucket B + GST-2558).
 *
 * Design guards:
 * - Runs outside advisory lock 42 under its own auto-refreshed
 *   `gbrain_cycle_locks` lease (`chunk-fts-builder`, via `withRefreshingLock`).
 * - Lock-free keyset backfill (`INSERT ... ON CONFLICT DO NOTHING`, zero
 *   `FOR SHARE` locks on `content_chunks` or `pages`).
 * - Resumable two-pass full-column `IS DISTINCT FROM` reconciliation (persisting
 *   pass + cursor across bounded ticks) in small (`<= 250` rows) parent-first
 *   `(page_id, chunk_id)` `FOR SHARE OF p, cc` batches with `40P01`/`55P03`
 *   retry, waiting for `pg_snapshot_xmin` to pass Pass-1's `xmax` between
 *   passes and capped at 3 passes so continuous write traffic never loops
 *   unboundedly.
 * - Dedicated direct-pool `connectionManager.ddl()` connection honoring
 *   `opts.budgetMs` (bounded `statement_timeout` on timed ticks, `0` on
 *   unbounded repair runs, restored on release) and `opts.signal` cancellation
 *   for `CREATE INDEX CONCURRENTLY` (`idx_chunk_fts_l8b`), never issuing
 *   session `SET` over any transaction-mode pooler (`prepare === false`).
 * - Graceful `btree_gin` extension fallback on `42501` / `0A000` / `58P01`.
 * - Autovacuum-safe `ANALYZE chunk_fts` via `analyzeYieldingToVacuum` (#7083),
 *   bounded to remaining `budgetMs`.
 */
import type { BrainEngine } from '../engine.ts';
import { LockUnavailableError, withRefreshingLock } from '../db-lock.ts';
import { getCode, isLockTimeoutError, isStatementTimeoutError } from '../retry-matcher.ts';
import { analyzeYieldingToVacuum } from '../schema-migrations/helpers.ts';
import {
  CHUNK_FTS_BACKFILL_CURSOR_KEY,
  CHUNK_FTS_INDEX_MODE_KEY,
  CHUNK_FTS_RECONCILE_CURSOR_KEY,
  CHUNK_FTS_RECONCILE_DIRTY_KEY,
  CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY,
  CHUNK_FTS_RECONCILE_PASS_KEY,
  CHUNK_FTS_SCHEMA_VERSION,
  CHUNK_FTS_STATE_KEY,
  CHUNK_FTS_VERSION_KEY,
  USE_CHUNK_FTS_KEY,
  resolveUseChunkFts,
  type ChunkFtsIndexMode,
} from '../search/chunk-fts-config.ts';
import { invalidateChunkFtsReadiness } from './chunk-fts-readiness.ts';
import {
  CHUNK_FTS_INDEX_NAME,
  CHUNK_FTS_INLINE_THRESHOLD,
  CHUNK_FTS_LOCK_TIMEOUT_MS,
  CHUNK_FTS_TABLE,
  chunkFtsIndexSql,
  installChunkFtsSchemaObjects,
  resetChunkFtsProgress,
} from './chunk-fts-schema.ts';

export const CHUNK_FTS_BUILDER_LOCK_ID = 'chunk-fts-builder';
export const CHUNK_FTS_DEFAULT_BATCH_SIZE = 2_000;
export const CHUNK_FTS_MAX_BATCH_SIZE = 10_000;
export const CHUNK_FTS_RECONCILE_SCAN_WINDOW = 2_000;
export const CHUNK_FTS_RECONCILE_WRITE_BATCH = 250;
const MAX_RECONCILE_PASSES = 3;
const MAX_XMIN_WAIT_MS = 3_000;
const WRITE_RETRY_ATTEMPTS = 4;
const INSPECT_DEFAULT_TIMEOUT_MS = 2_000;
const INSPECT_LOCK_TIMEOUT_MS = 1_000;

/** SQLSTATE codes where `CREATE EXTENSION IF NOT EXISTS btree_gin` cleanly degrades to `gin_only`. */
const BTREE_GIN_FALLBACK_CODES = new Set(['42501', '0A000', '58P01']);

interface DirectReservedConn {
  unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  release(): void;
  discard?(): void;
}

interface DirectDdlPool {
  reserve(): Promise<DirectReservedConn>;
  unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  options?: { prepare?: boolean };
}

interface DedicatedDdlHandle {
  sql: DirectDdlPool;
  close(): Promise<void>;
  startupWorkMem?: boolean;
}

interface DirectDdlEngine {
  connectionManager?: {
    ddl(): Promise<DirectDdlPool>;
    openDedicatedDdlClient?(): Promise<DedicatedDdlHandle | null>;
    isDirectRouteConfigured(): boolean;
    describeMode(): { mode: string };
  } | null;
  sql?: DirectDdlPool;
}

export interface ChunkFtsStorageBytes {
  heapBytes: number;
  toastBytes: number;
  indexBytes: number;
  totalBytes: number;
}

export interface ChunkFtsStatus {
  engineKind: string;
  tableExists: boolean;
  useChunkFts: 'on' | 'off';
  state: string;
  version: string | null;
  indexMode: ChunkFtsIndexMode | null;
  indexExists: boolean;
  indexValid: boolean;
  indexBuilding: boolean;
  indexIsComposite: boolean;
  btreeGinInstalled: boolean;
  selectable: boolean;
  rlsActive: boolean;
  rlsReadable: boolean;
  sourceChunksCount: number;
  projectionRowsCount: number | null;
  countsApproximate?: boolean;
  backfillCursor: number;
  sampledDrift: {
    missing: number;
    drifted: number;
    nullVector: number;
    total: number;
  } | null;
  storageBytes: ChunkFtsStorageBytes | null;
}

export interface ChunkFtsBuildOpts {
  batchSize?: number;
  budgetMs?: number;
  signal?: AbortSignal;
  /** Skip `gbrain_cycle_locks` acquisition when caller already holds schema lock 42 (v354 inline path). */
  skipLock?: boolean;
  /** Optional progress callback for CLI output. */
  onProgress?: (msg: string) => void;
}

export interface ChunkFtsBuildResult {
  status: 'ready' | 'in_progress' | 'building' | 'busy' | 'skipped';
  reason?: string;
  indexMode: ChunkFtsIndexMode | null;
  indexOutcome: 'present' | 'created' | 'rebuilt' | 'building' | 'skipped';
  backfillBatches: number;
  backfillInserted: number;
  backfillCursor: number;
  reconcilePasses: number;
  reconcileInserted: number;
  reconcileUpdated: number;
  reconcileDeleted: number;
  remainingDrift: number;
  analyzed: boolean;
  directConnectionUsed: boolean;
  warnings: string[];
  durationMs: number;
}

function isDeadlockOrLockTimeout(error: unknown): boolean {
  const code = getCode(error);
  return code === '40P01' || isLockTimeoutError(error);
}

async function withDeadlockRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= WRITE_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (!isDeadlockOrLockTimeout(error) || attempt === WRITE_RETRY_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * attempt));
    }
  }
  throw new Error('chunk-fts: unreachable retry exit');
}

// Lock-free backfill can race a concurrent re-chunk DELETE (SQLSTATE 23503 foreign_key_violation);
// retrying on a fresh snapshot skips the deleted chunk cleanly without taking locks on content_chunks.
async function withBackfillRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; attempt <= WRITE_RETRY_ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const code = getCode(error);
      if ((code !== '23503' && !isDeadlockOrLockTimeout(error)) || attempt === WRITE_RETRY_ATTEMPTS) throw error;
      await new Promise(resolve => setTimeout(resolve, 50 * attempt));
    }
  }
  throw new Error('chunk-fts: unreachable backfill retry exit');
}

function remainingBudgetMs(startedAt: number, budgetMs: number | undefined): number | undefined {
  if (budgetMs === undefined) return undefined;
  return Math.max(0, budgetMs - (Date.now() - startedAt));
}

function isBudgetExhausted(startedAt: number, budgetMs: number | undefined, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted) return true;
  if (budgetMs !== undefined && (Date.now() - startedAt) >= budgetMs) return true;
  return false;
}

/**
 * Run one out-of-transaction DDL statement on a dedicated direct-pool
 * connection (`connectionManager.ddl()`) honoring `remainingMs` (sets session
 * `statement_timeout` to `remainingMs` when bounded, or `0` when unbounded,
 * always restored on release) and `signal` (cancelling the backend via
 * `pg_cancel_backend`). Never sends session `SET` over any transaction-mode
 * pooler (`pool.options?.prepare === false`).
 */
// engine-sql-ok: Postgres-only direct-connection CREATE INDEX CONCURRENTLY runner
async function runDirectConcurrentDdl(
  engine: BrainEngine,
  sql: string,
  warnings: string[],
  opts: { remainingMs?: number; signal?: AbortSignal } = {},
): Promise<{ directConnectionUsed: boolean; timedOut: boolean }> {
  if (opts.signal?.aborted) return { directConnectionUsed: false, timedOut: true };
  if (opts.remainingMs !== undefined && opts.remainingMs < 1_000) {
    return { directConnectionUsed: false, timedOut: true };
  }

  const pgEngine = engine as unknown as DirectDdlEngine;
  const cm = pgEngine.connectionManager;
  const pool: DirectDdlPool | undefined = cm ? await cm.ddl() : pgEngine.sql;
  if (!pool || typeof pool.reserve !== 'function') {
    await engine.executeRaw(sql);
    return { directConnectionUsed: false, timedOut: false };
  }

  // Treat any pool configured with prepare === false as a transaction-mode pooler (Supabase or generic PgBouncer).
  const isTxPooler = pool.options?.prepare === false;
  if (isTxPooler) {
    const warn = 'direct_pool_unavailable: transaction-mode pooler cannot set session statement_timeout; set GBRAIN_DIRECT_DATABASE_URL for multi-million-chunk index builds';
    if (!warnings.includes(warn)) warnings.push(warn);
    try {
      await pool.unsafe(sql);
      return { directConnectionUsed: false, timedOut: false };
    } catch (error) {
      if (opts.remainingMs !== undefined && (isStatementTimeoutError(error) || getCode(error) === '57014')) {
        return { directConnectionUsed: false, timedOut: true };
      }
      throw error;
    }
  }

  // Prefer a dedicated single-use direct client so connectionManager.ddl() (max=1 on CLI commands)
  // remains free for refreshCycleLock heartbeats and pg_cancel_backend abort signals.
  const dedicated = cm?.openDedicatedDdlClient ? await cm.openDedicatedDdlClient() : null;
  const ddlPool = dedicated ? dedicated.sql : pool;
  const cancelPool = dedicated ? pool : (pgEngine.sql && pgEngine.sql !== pool ? pgEngine.sql : pool);
  let conn: DirectReservedConn | null = null;
  let timeoutSet = false;
  let workMemSet = false;
  let resetFailed = false;
  let backendPid: number | null = null;
  let onAbort: (() => void) | undefined;
  try {
    conn = await ddlPool.reserve();
    if (opts.signal) {
      if (opts.signal.aborted) {
        return { directConnectionUsed: true, timedOut: true };
      }
      // silent-read-ok: backend pid lookup is an optional cancellation optimization for concurrent DDL
      const [pidRow] = await conn.unsafe<{ pid: number }>('SELECT pg_catalog.pg_backend_pid()::int AS pid').catch(() => [] as { pid: number }[]);
      backendPid = pidRow?.pid ?? null;
      if (opts.signal.aborted) {
        return { directConnectionUsed: true, timedOut: true };
      }
      if (backendPid !== null) {
        onAbort = () => {
          // silent-read-ok: best-effort backend cancellation on a separate non-reserved pool
          void cancelPool.unsafe('SELECT pg_catalog.pg_cancel_backend($1::int)', [backendPid]).catch(() => {});
        };
        opts.signal.addEventListener('abort', onAbort, { once: true });
        if (opts.signal.aborted) {
          return { directConnectionUsed: true, timedOut: true };
        }
      }
    }
    if (dedicated && !dedicated.startupWorkMem) {
      try {
        await conn.unsafe(`SET maintenance_work_mem = '256MB'`);
        workMemSet = true;
      } catch { // silent-read-ok: best-effort session maintenance_work_mem bump on single-URL DDL client; restricted roles keep server default
      }
    }
    const boundedMs = opts.remainingMs !== undefined ? Math.max(1_000, Math.floor(opts.remainingMs)) : undefined;
    const timeoutVal = boundedMs !== undefined ? `${boundedMs}ms` : '0';
    try {
      await conn.unsafe(`SET statement_timeout = '${timeoutVal}'`);
      timeoutSet = true;
    } catch {
      const warn = 'statement_timeout_restricted: database role could not set statement_timeout; running CREATE INDEX CONCURRENTLY under server default';
      if (!warnings.includes(warn)) warnings.push(warn);
      if (boundedMs !== undefined) {
        return { directConnectionUsed: true, timedOut: true };
      }
    }
    if (opts.signal?.aborted) {
      return { directConnectionUsed: true, timedOut: true };
    }
    try {
      await conn.unsafe(sql);
      return { directConnectionUsed: true, timedOut: false };
    } catch (error) {
      if ((boundedMs !== undefined || opts.signal?.aborted) && (isStatementTimeoutError(error) || getCode(error) === '57014')) {
        return { directConnectionUsed: true, timedOut: true };
      }
      throw error;
    }
  } finally {
    if (opts.signal && onAbort) opts.signal.removeEventListener('abort', onAbort);
    if (conn) {
      const resetBounded = async (stmt: string): Promise<void> => {
        if (dedicated && opts.signal?.aborted) { resetFailed = true; return; }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (dedicated) {
            await Promise.race([
              conn!.unsafe(stmt),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('ddl_reset_timeout')), 2_000);
              }),
            ]);
          } else {
            await conn!.unsafe(stmt);
          }
        } catch {
          resetFailed = true;
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      if (workMemSet) await resetBounded('RESET maintenance_work_mem');
      if ((!dedicated || !dedicated.startupWorkMem) && timeoutSet) await resetBounded('RESET statement_timeout');
      if (resetFailed && typeof conn.discard === 'function') {
        conn.discard();
      } else {
        conn.release();
      }
    }
    if (dedicated) {
      await dedicated.close();
    }
  }
}

// engine-sql-ok: Postgres-only btree_gin extension probe and installation
async function resolveDesiredIndexMode(
  engine: BrainEngine,
  warnings: string[],
): Promise<ChunkFtsIndexMode> {
  const [ext] = await engine.executeRaw<{ installed: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gin') AS installed`,
  );
  if (ext?.installed) return 'btree_gin';
  try {
    await engine.executeRaw(`CREATE EXTENSION IF NOT EXISTS btree_gin`);
    return 'btree_gin';
  } catch (error) {
    const code = getCode(error);
    if (code && BTREE_GIN_FALLBACK_CODES.has(code)) {
      warnings.push(`btree_gin_unavailable (${code}): falling back to gin_only index; run CREATE EXTENSION IF NOT EXISTS btree_gin as a superuser then gbrain repair chunk-fts --apply for composite (source_id, page_type, search_vector) pruning`);
      return 'gin_only';
    }
    throw error;
  }
}

// engine-sql-ok: Postgres-only pg_catalog index validity probe for idx_chunk_fts_l8b
async function readIndexCatalogState(engine: BrainEngine): Promise<{
  exists: boolean;
  valid: boolean;
  building: boolean;
  isComposite: boolean;
}> {
  const [row] = await engine.executeRaw<{
    valid: boolean;
    building: boolean;
    is_composite: boolean;
  }>(
    `SELECT
       i.indisvalid AS valid,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_stat_progress_create_index p
          WHERE p.relid = i.indrelid AND p.index_relid IN (i.indexrelid, 0)
       ) AS building,
       (i.indnatts >= 3) AS is_composite
     FROM pg_catalog.pg_index i
    WHERE i.indexrelid = pg_catalog.to_regclass($1)`,
    [CHUNK_FTS_INDEX_NAME],
  );
  if (!row) return { exists: false, valid: false, building: false, isComposite: false };
  return {
    exists: true,
    valid: row.valid === true,
    building: row.building === true,
    isComposite: row.is_composite === true,
  };
}

/**
 * Lock-free keyset backfill: copies rows from `content_chunks` + `pages` into
 * `chunk_fts` using `INSERT ... ON CONFLICT (chunk_id) DO NOTHING` (zero
 * `FOR SHARE` locks, zero multixact WAL debt), persisting progress in
 * `search.chunk_fts_backfill_cursor`.
 */
// engine-sql-ok: Postgres-only keyset backfill into chunk_fts
async function runLockFreeBackfill(
  engine: BrainEngine,
  opts: { batchSize: number; startedAt: number; budgetMs?: number; signal?: AbortSignal; onProgress?: (msg: string) => void },
): Promise<{ batches: number; inserted: number; cursor: number; finished: boolean }> {
  const savedCursorRaw = Number(await engine.getConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY));
  let cursor = Number.isFinite(savedCursorRaw) && savedCursorRaw > 0 ? Math.floor(savedCursorRaw) : 0;
  const [bound] = await engine.executeRaw<{ hi: string | number }>(
    // chunk-visibility-ok: backfill scans all content_chunks rows by id; search reads apply live visibilityClause
    `SELECT COALESCE(max(id), 0)::bigint AS hi FROM content_chunks`,
  );
  const hi = Number(bound?.hi ?? 0);
  if (hi === 0 || cursor >= hi) {
    return { batches: 0, inserted: 0, cursor: Math.max(cursor, hi), finished: true };
  }

  let batches = 0;
  let inserted = 0;
  while (cursor < hi) {
    if (isBudgetExhausted(opts.startedAt, opts.budgetMs, opts.signal)) {
      return { batches, inserted, cursor, finished: false };
    }
    const [res] = await withBackfillRetry(() => engine.executeRaw<{ scanned: number; last_id: string | number; inserted: number }>(
      // chunk-visibility-ok: projection backfill copies all chunks with search_vector IS NOT NULL; search applies visibilityClause
      `WITH window_ids AS (
         SELECT id FROM content_chunks
          WHERE id > $1::bigint AND id <= $2::bigint
          ORDER BY id
          LIMIT $3::int
       ),
       ins AS (
         INSERT INTO chunk_fts (chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector)
         SELECT cc.id, cc.page_id, p.source_id, p.type, p.slug, cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
           FROM window_ids w
           JOIN content_chunks cc ON cc.id = w.id
           JOIN pages p ON p.id = cc.page_id
          WHERE cc.search_vector IS NOT NULL
         ORDER BY cc.id
         ON CONFLICT (chunk_id) DO NOTHING
         RETURNING chunk_id
       )
       SELECT
         (SELECT count(*)::int FROM window_ids) AS scanned,
         (SELECT COALESCE(max(id), $1::bigint)::bigint FROM window_ids) AS last_id,
         (SELECT count(*)::int FROM ins) AS inserted`,
      [cursor, hi, opts.batchSize],
    ));
    const scanned = Number(res?.scanned ?? 0);
    const lastId = Number(res?.last_id ?? cursor);
    const batchIns = Number(res?.inserted ?? 0);
    batches += 1;
    inserted += batchIns;
    if (scanned === 0 || lastId <= cursor) {
      cursor = hi;
      await engine.setConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY, String(cursor));
      break;
    }
    cursor = lastId;
    await engine.setConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY, String(cursor));
    opts.onProgress?.(`chunk-fts backfill: cursor=${cursor}/${hi} (+${batchIns} rows)`);
  }
  return { batches, inserted, cursor, finished: true };
}

interface DiffBatch {
  missing: Array<{ chunk_id: number; page_id: number }>;
  drifted: Array<{ chunk_id: number; page_id: number }>;
  nullVector: number[];
  lastId: number;
  scanned: number;
}

// engine-sql-ok: Postgres-only reconciliation scan between content_chunks and chunk_fts
async function scanReconcileWindow(engine: BrainEngine, afterId: number, hi: number): Promise<DiffBatch> {
  const rows = await engine.executeRaw<{
    id: string | number;
    page_id: number;
    diff_kind: 'missing' | 'drifted' | 'null_vector' | null;
    max_id: string | number;
    scanned: number;
  }>(
    // chunk-visibility-ok: full-column parity scan between content_chunks and chunk_fts; no search results returned
    `WITH win AS (
       SELECT cc.id, cc.page_id, p.source_id, p.type AS page_type, p.slug,
              cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
         FROM content_chunks cc
         JOIN pages p ON p.id = cc.page_id
        WHERE cc.id > $1::bigint AND cc.id <= $2::bigint
        ORDER BY cc.id
        LIMIT $3::int
     ),
     meta AS (
       SELECT count(*)::int AS scanned, COALESCE(max(id), $1::bigint)::bigint AS max_id FROM win
     ),
     diffs AS (
       SELECT w.id, w.page_id,
         CASE
           WHEN w.search_vector IS NULL AND cf.chunk_id IS NOT NULL THEN 'null_vector'
           WHEN w.search_vector IS NOT NULL AND cf.chunk_id IS NULL THEN 'missing'
           WHEN w.search_vector IS NOT NULL AND (
             cf.page_id IS DISTINCT FROM w.page_id
             OR cf.source_id IS DISTINCT FROM w.source_id
             OR cf.page_type IS DISTINCT FROM w.page_type
             OR cf.slug IS DISTINCT FROM w.slug
             OR cf.chunk_source IS DISTINCT FROM w.chunk_source
             OR cf.modality IS DISTINCT FROM w.modality
             OR cf.body_generation IS DISTINCT FROM w.body_generation
             OR cf.search_vector IS DISTINCT FROM w.search_vector
           ) THEN 'drifted'
           ELSE NULL
         END AS diff_kind
       FROM win w
       LEFT JOIN chunk_fts cf ON cf.chunk_id = w.id
     )
     SELECT d.id, d.page_id, d.diff_kind, m.max_id, m.scanned
       FROM meta m
       LEFT JOIN diffs d ON d.diff_kind IS NOT NULL
      ORDER BY d.page_id NULLS LAST, d.id NULLS LAST`,
    [afterId, hi, CHUNK_FTS_RECONCILE_SCAN_WINDOW],
  );
  if (rows.length === 0) {
    return { missing: [], drifted: [], nullVector: [], lastId: hi, scanned: 0 };
  }
  const scanned = Number(rows[0]!.scanned ?? 0);
  const lastId = Number(rows[0]!.max_id ?? afterId);
  const missing: Array<{ chunk_id: number; page_id: number }> = [];
  const drifted: Array<{ chunk_id: number; page_id: number }> = [];
  const nullVector: number[] = [];
  for (const r of rows) {
    if (!r.diff_kind) continue;
    const chunkId = Number(r.id);
    if (r.diff_kind === 'missing') missing.push({ chunk_id: chunkId, page_id: Number(r.page_id) });
    else if (r.diff_kind === 'drifted') drifted.push({ chunk_id: chunkId, page_id: Number(r.page_id) });
    else if (r.diff_kind === 'null_vector') nullVector.push(chunkId);
  }
  return { missing, drifted, nullVector, lastId, scanned };
}

function chunkSlices<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// engine-sql-ok: Postgres-only parent-first FOR SHARE reconciliation upsert batch for chunk_fts
async function applyReconcileUpserts(engine: BrainEngine, ids: readonly number[]): Promise<number> {
  if (ids.length === 0) return 0;
  let affected = 0;
  for (const slice of chunkSlices(ids, CHUNK_FTS_RECONCILE_WRITE_BATCH)) {
    const count = await withDeadlockRetry(async () =>
      engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '${CHUNK_FTS_LOCK_TIMEOUT_MS}ms'`);
        const rows = await tx.executeRaw<{ n: number }>(
          // chunk-visibility-ok: reconciliation locks live pages+content_chunks FOR SHARE in deterministic (page_id, chunk_id) order before upserting chunk_fts
          `WITH locked AS (
             SELECT cc.id, cc.page_id, p.source_id, p.type AS page_type, p.slug,
                    cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
               FROM content_chunks cc
               JOIN pages p ON p.id = cc.page_id
              WHERE cc.id = ANY($1::bigint[])
                AND cc.search_vector IS NOT NULL
              ORDER BY cc.page_id, cc.id
              FOR SHARE OF p, cc
           ),
           up AS (
             INSERT INTO chunk_fts (chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector)
             SELECT id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector
               FROM locked
             ON CONFLICT (chunk_id) DO UPDATE SET
               page_id = EXCLUDED.page_id,
               source_id = EXCLUDED.source_id,
               page_type = EXCLUDED.page_type,
               slug = EXCLUDED.slug,
               chunk_source = EXCLUDED.chunk_source,
               modality = EXCLUDED.modality,
               body_generation = EXCLUDED.body_generation,
               search_vector = EXCLUDED.search_vector
             RETURNING 1
           )
           SELECT count(*)::int AS n FROM up`,
          [slice],
        );
        return Number(rows[0]?.n ?? 0);
      }),
    );
    affected += count;
  }
  return affected;
}

// engine-sql-ok: Postgres-only TOCTOU-guarded stale-row reconciliation delete batch for chunk_fts
async function applyReconcileDeletes(engine: BrainEngine, ids: readonly number[]): Promise<number> {
  if (ids.length === 0) return 0;
  let affected = 0;
  for (const slice of chunkSlices(ids, CHUNK_FTS_RECONCILE_WRITE_BATCH)) {
    const count = await withDeadlockRetry(async () =>
      engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '${CHUNK_FTS_LOCK_TIMEOUT_MS}ms'`);
        const rows = await tx.executeRaw<{ n: number }>(
          // chunk-visibility-ok: reconciliation removes stale chunk_fts rows only when content_chunks still has NULL search_vector or row is gone
          `WITH locked_cc AS (
             SELECT id, search_vector FROM content_chunks
              WHERE id = ANY($1::bigint[])
              ORDER BY id
              FOR SHARE
           ),
           del AS (
             DELETE FROM chunk_fts cf
              WHERE cf.chunk_id = ANY($1::bigint[])
                AND NOT EXISTS (
                  SELECT 1 FROM locked_cc cc
                   WHERE cc.id = cf.chunk_id
                     AND cc.search_vector IS NOT NULL
                )
              RETURNING 1
           )
           SELECT count(*)::int AS n FROM del`,
          [slice],
        );
        return Number(rows[0]?.n ?? 0);
      }),
    );
    affected += count;
  }
  return affected;
}

// engine-sql-ok: Postgres-only pg_snapshot_xmin MVCC settle wait
async function waitForSnapshotXminPast(
  engine: BrainEngine,
  targetXid: bigint,
  opts: { startedAt: number; budgetMs?: number; signal?: AbortSignal },
): Promise<boolean> {
  if (targetXid <= 0n) return false;
  const budgetRem = remainingBudgetMs(opts.startedAt, opts.budgetMs);
  const maxWait = budgetRem !== undefined ? Math.min(MAX_XMIN_WAIT_MS, Math.max(0, budgetRem)) : MAX_XMIN_WAIT_MS;
  const deadline = Date.now() + maxWait;
  while (!opts.signal?.aborted) {
    const [row] = await engine.executeRaw<{ xmin: string }>(
      `SELECT pg_catalog.pg_snapshot_xmin(pg_catalog.pg_current_snapshot())::text AS xmin`,
    // silent-read-ok: fail closed (return false) when snapshot horizon cannot be read
    ).catch(() => [] as { xmin: string }[]);
    if (!row?.xmin) return false;
    try {
      if (BigInt(row.xmin) >= targetXid) return true;
    } catch {
      return false;
    }
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return false;
}

/**
 * Resumable two-pass full-column `IS DISTINCT FROM` reconciliation (capped at
 * 3 passes): persists pass + keyset cursor across bounded 30s ticks so large
 * brains converge without livelock while closing the `READ COMMITTED` MVCC
 * race between lock-free backfill and live triggers.
 */
// engine-sql-ok: Postgres-only resumable two-pass reconciliation coordinator for chunk_fts
async function runTwoPassReconciliation(
  engine: BrainEngine,
  opts: { startedAt: number; budgetMs?: number; signal?: AbortSignal; onProgress?: (msg: string) => void },
): Promise<{
  passes: number;
  inserted: number;
  updated: number;
  deleted: number;
  remainingDrift: number;
  finished: boolean;
  horizonPending?: boolean;
}> {
  const savedPassRaw = Number(await engine.getConfig(CHUNK_FTS_RECONCILE_PASS_KEY));
  const savedCursorRaw = Number(await engine.getConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY));
  let savedDirty = (await engine.getConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY)) === '1';
  let savedPassClean = (await engine.getConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY)) === '1';
  let startPass = Number.isInteger(savedPassRaw) && savedPassRaw >= 1 && savedPassRaw <= MAX_RECONCILE_PASSES ? savedPassRaw : 1;
  let resumeCursor = Number.isFinite(savedCursorRaw) && savedCursorRaw > 0 ? Math.floor(savedCursorRaw) : 0;

  let passes = 0;
  let inserted = 0;
  let updated = 0;
  let deleted = 0;
  let remainingDrift = 0;
  let verifiedFullCleanPass = false;

  for (let pass = startPass; pass <= MAX_RECONCILE_PASSES; pass++) {
    if (isBudgetExhausted(opts.startedAt, opts.budgetMs, opts.signal)) {
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, String(pass));
      await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, String(resumeCursor));
      await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, savedDirty ? '1' : '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, (resumeCursor > 0 && savedPassClean && !savedDirty) ? '1' : '0');
      return { passes, inserted, updated, deleted, remainingDrift: Math.max(remainingDrift, 1), finished: false };
    }
    const [snap] = await engine.executeRaw<{ xmax: string }>(
      `SELECT pg_catalog.pg_snapshot_xmax(pg_catalog.pg_current_snapshot())::text AS xmax`,
    // silent-read-ok: pg_snapshot_xmax is an optional MVCC wait target; pass-2 scan still runs
    ).catch(() => [] as { xmax: string }[]);
    const passXmax = snap?.xmax ? BigInt(snap.xmax) : 0n;

    const [bound] = await engine.executeRaw<{ hi: string | number }>(
      // chunk-visibility-ok: upper id bound for keyset reconciliation scan
      `SELECT COALESCE(max(id), 0)::bigint AS hi FROM content_chunks`,
    );
    const hi = Number(bound?.hi ?? 0);
    // A pass verifies complete [0, hi] parity iff it started at cursor=0 and remained diff-free across every resumed tick.
    const startedCleanFromZero = resumeCursor === 0 || (savedPassClean && !savedDirty);
    let cursor = resumeCursor;
    let passDiffs = resumeCursor === 0 ? 0 : (savedDirty ? 1 : 0);
    resumeCursor = 0;
    savedDirty = false;
    savedPassClean = false;

    while (cursor < hi) {
      if (isBudgetExhausted(opts.startedAt, opts.budgetMs, opts.signal)) {
        await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, String(pass));
        await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, String(cursor));
        await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, passDiffs > 0 ? '1' : '0');
        await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, (startedCleanFromZero && passDiffs === 0) ? '1' : '0');
        return { passes, inserted, updated, deleted, remainingDrift: Math.max(passDiffs, 1), finished: false };
      }
      const batch = await scanReconcileWindow(engine, cursor, hi);
      if (batch.scanned === 0) break;

      const missingIds = batch.missing.map(r => r.chunk_id);
      const driftedIds = batch.drifted.map(r => r.chunk_id);
      passDiffs += missingIds.length + driftedIds.length + batch.nullVector.length;

      if (missingIds.length) inserted += await applyReconcileUpserts(engine, missingIds);
      if (driftedIds.length) updated += await applyReconcileUpserts(engine, driftedIds);
      if (batch.nullVector.length) deleted += await applyReconcileDeletes(engine, batch.nullVector);

      if (batch.lastId <= cursor) break;
      cursor = batch.lastId;
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, String(pass));
      await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, String(cursor));
      await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, passDiffs > 0 ? '1' : '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, (startedCleanFromZero && passDiffs === 0) ? '1' : '0');
    }

    passes += 1;
    remainingDrift = passDiffs;
    opts.onProgress?.(`chunk-fts reconcile pass ${pass}: diffs=${passDiffs}`);

    if (pass === 1) {
      const horizonAdvanced = passXmax > 0n
        ? await waitForSnapshotXminPast(engine, passXmax, opts)
        : false;
      if (!horizonAdvanced) {
        await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '1');
        await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, '0');
        await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '1');
        await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, '0');
        return {
          passes,
          inserted,
          updated,
          deleted,
          remainingDrift: Math.max(passDiffs, 1),
          finished: false,
          horizonPending: true,
        };
      }
    }
    if (passDiffs === 0 && pass >= 2 && startedCleanFromZero) {
      verifiedFullCleanPass = true;
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '1');
      await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, '0');
      break;
    }
    // Never claim 0 drift after a resumed partial pass whose origin was not verified clean from cursor=0.
    if (pass === MAX_RECONCILE_PASSES && !startedCleanFromZero) {
      remainingDrift = Math.max(passDiffs, 1);
    }
    // Advance to the next pass starting from id=0.
    await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, String(Math.min(pass + 1, MAX_RECONCILE_PASSES)));
    await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, '0');
    await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '0');
    await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, '0');
  }

  // Clear persisted pass/cursor/dirty/clean when the 3-pass reconciliation cycle terminates so the next run starts cleanly from pass 1.
  await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '1');
  await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, '0');
  await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '0');
  await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, '0');
  if (!verifiedFullCleanPass) {
    remainingDrift = Math.max(remainingDrift, 1);
  }
  return { passes, inserted, updated, deleted, remainingDrift, finished: true };
}

/**
 * Inspect the current `chunk_fts` projection status, index validity, privileges,
 * storage footprint, and bounded drift sample without mutating any data or
 * running unbounded full-table scans.
 */
// engine-sql-ok: Postgres-only catalog, privilege, size, and bounded drift status inspector for chunk_fts
export async function inspectChunkFtsStatus(
  engine: BrainEngine,
  opts: { sampleLimit?: number; exactCounts?: boolean; timeoutMs?: number } = {},
): Promise<ChunkFtsStatus> {
  if (engine.kind !== 'postgres') {
    return {
      engineKind: engine.kind,
      tableExists: false,
      useChunkFts: 'off',
      state: 'not_applicable',
      version: null,
      indexMode: null,
      indexExists: false,
      indexValid: false,
      indexBuilding: false,
      indexIsComposite: false,
      btreeGinInstalled: false,
      selectable: false,
      rlsActive: false,
      rlsReadable: false,
      sourceChunksCount: 0,
      projectionRowsCount: null,
      backfillCursor: 0,
      sampledDrift: null,
      storageBytes: null,
    };
  }

  const timeoutMs = Math.max(250, Math.min(30_000, Math.floor(opts.timeoutMs ?? INSPECT_DEFAULT_TIMEOUT_MS)));
  const lockMs = Math.min(INSPECT_LOCK_TIMEOUT_MS, timeoutMs);
  const runBounded = async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
    engine.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
      await tx.executeRaw(`SET LOCAL lock_timeout = '${lockMs}ms'`);
      return fn(tx);
    });

  // 1. O(1) catalog + config metadata query (never touches content_chunks or chunk_fts heap).
  const meta = await runBounded(async tx => {
    const [row] = await tx.executeRaw<{
      use_flag: string | null;
      state: string | null;
      version: string | null;
      index_mode: string | null;
      cursor: string | null;
      table_exists: boolean;
      selectable: boolean;
      rls_active: boolean;
      rls_readable: boolean;
      btree_gin_installed: boolean;
      cc_reltuples: number;
      cf_reltuples: number;
    }>(
      `SELECT
         (SELECT value FROM config WHERE key = '${USE_CHUNK_FTS_KEY}') AS use_flag,
         (SELECT value FROM config WHERE key = '${CHUNK_FTS_STATE_KEY}') AS state,
         (SELECT value FROM config WHERE key = '${CHUNK_FTS_VERSION_KEY}') AS version,
         (SELECT value FROM config WHERE key = '${CHUNK_FTS_INDEX_MODE_KEY}') AS index_mode,
         (SELECT value FROM config WHERE key = '${CHUNK_FTS_BACKFILL_CURSOR_KEY}') AS cursor,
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
         EXISTS (SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'btree_gin') AS btree_gin_installed,
         COALESCE((SELECT c.reltuples::float8 FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('content_chunks')), -1) AS cc_reltuples,
         COALESCE((SELECT c.reltuples::float8 FROM pg_catalog.pg_class c WHERE c.oid = pg_catalog.to_regclass('chunk_fts')), -1) AS cf_reltuples`,
    );
    return row;
  });

  const idx = await runBounded(tx => readIndexCatalogState(tx));
  const tableExists = meta?.table_exists === true;
  const selectable = meta?.selectable === true;
  const rlsActive = meta?.rls_active === true;
  const rlsReadable = meta?.rls_readable === true;

  const ccEst = Number(meta?.cc_reltuples ?? -1);
  const cfEst = Number(meta?.cf_reltuples ?? -1);
  let countsApproximate = false;
  let sourceChunksCount: number;
  if (!opts.exactCounts && ccEst > CHUNK_FTS_INLINE_THRESHOLD) {
    sourceChunksCount = Math.round(ccEst);
    countsApproximate = true;
  } else {
    const exactSource = await runBounded(async tx => {
      const sql = opts.exactCounts
        ? `-- chunk-visibility-ok: explicit exact source count
           SELECT count(*)::bigint AS n FROM content_chunks WHERE search_vector IS NOT NULL`
        : `-- chunk-visibility-ok: bounded source count capped at inline threshold
           SELECT count(*)::bigint AS n FROM (SELECT 1 FROM content_chunks WHERE search_vector IS NOT NULL LIMIT ${CHUNK_FTS_INLINE_THRESHOLD + 1}) q`;
      const [r] = await tx.executeRaw<{ n: string | number }>(sql);
      return Number(r?.n ?? 0);
    // silent-read-ok: fall back to pg_class.reltuples estimate if content_chunks is locked or timed out
    }).catch(() => null);
    if (exactSource === null || (!opts.exactCounts && exactSource > CHUNK_FTS_INLINE_THRESHOLD)) {
      sourceChunksCount = Math.max(exactSource ?? 0, ccEst > 0 ? Math.round(ccEst) : 0);
      countsApproximate = true;
    } else {
      sourceChunksCount = exactSource;
    }
  }

  let projectionRowsCount: number | null = null;
  let sampledDrift: ChunkFtsStatus['sampledDrift'] = null;
  let storageBytes: ChunkFtsStorageBytes | null = null;

  if (tableExists) {
    const sz = await runBounded(async tx => {
      const [row] = await tx.executeRaw<{
        heap_bytes: string | number;
        toast_bytes: string | number;
        index_bytes: string | number;
        total_bytes: string | number;
      }>(
        `SELECT
           pg_catalog.pg_relation_size('chunk_fts'::regclass)::bigint AS heap_bytes,
           (pg_catalog.pg_table_size('chunk_fts'::regclass) - pg_catalog.pg_relation_size('chunk_fts'::regclass))::bigint AS toast_bytes,
           pg_catalog.pg_indexes_size('chunk_fts'::regclass)::bigint AS index_bytes,
           pg_catalog.pg_total_relation_size('chunk_fts'::regclass)::bigint AS total_bytes`,
      );
      return row;
    // silent-read-ok: optional relation size diagnostic stays null when role lacks stats access or table is locked
    }).catch(() => undefined);
    if (sz) {
      storageBytes = {
        heapBytes: Number(sz.heap_bytes ?? 0),
        toastBytes: Number(sz.toast_bytes ?? 0),
        indexBytes: Number(sz.index_bytes ?? 0),
        totalBytes: Number(sz.total_bytes ?? 0),
      };
    }

    if (selectable && (!rlsActive || rlsReadable)) {
      if (!opts.exactCounts && cfEst > CHUNK_FTS_INLINE_THRESHOLD) {
        projectionRowsCount = Math.round(cfEst);
        countsApproximate = true;
      } else {
        const exactProj = await runBounded(async tx => {
          const sql = opts.exactCounts
            ? `-- chunk-visibility-ok: explicit exact projection count
               SELECT count(*)::bigint AS n FROM chunk_fts`
            : `-- chunk-visibility-ok: bounded projection count capped at inline threshold
               SELECT count(*)::bigint AS n FROM (SELECT 1 FROM chunk_fts LIMIT ${CHUNK_FTS_INLINE_THRESHOLD + 1}) q`;
          const [r] = await tx.executeRaw<{ n: string | number }>(sql);
          return r ? Number(r.n) : null;
        // silent-read-ok: optional projection row count degrades to reltuples or null on timeout/lock/privilege denial
        }).catch(() => null);
        if (exactProj === null) {
          projectionRowsCount = cfEst >= 0 ? Math.round(cfEst) : null;
          if (projectionRowsCount !== null) countsApproximate = true;
        } else if (!opts.exactCounts && exactProj > CHUNK_FTS_INLINE_THRESHOLD) {
          projectionRowsCount = Math.max(exactProj, cfEst > 0 ? Math.round(cfEst) : 0);
          countsApproximate = true;
        } else {
          projectionRowsCount = exactProj;
        }
      }

      const sampleLimit = Math.max(100, Math.min(10_000, opts.sampleLimit ?? 2_000));
      const drift = await runBounded(async tx => {
        const [row] = await tx.executeRaw<{ missing: number; drifted: number; null_vector: number }>(
          // chunk-visibility-ok: bounded read-only parity drift sample between content_chunks and chunk_fts
          `WITH sample_cc AS (
             SELECT cc.id, cc.page_id, p.source_id, p.type AS page_type, p.slug,
                    cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
               FROM content_chunks cc
               JOIN pages p ON p.id = cc.page_id
              ORDER BY cc.id DESC
              LIMIT $1::int
           )
           SELECT
             count(*) FILTER (WHERE s.search_vector IS NOT NULL AND cf.chunk_id IS NULL)::int AS missing,
             count(*) FILTER (WHERE s.search_vector IS NOT NULL AND cf.chunk_id IS NOT NULL AND (
               cf.page_id IS DISTINCT FROM s.page_id
               OR cf.source_id IS DISTINCT FROM s.source_id
               OR cf.page_type IS DISTINCT FROM s.page_type
               OR cf.slug IS DISTINCT FROM s.slug
               OR cf.chunk_source IS DISTINCT FROM s.chunk_source
               OR cf.modality IS DISTINCT FROM s.modality
               OR cf.body_generation IS DISTINCT FROM s.body_generation
               OR cf.search_vector IS DISTINCT FROM s.search_vector
             ))::int AS drifted,
             count(*) FILTER (WHERE s.search_vector IS NULL AND cf.chunk_id IS NOT NULL)::int AS null_vector
           FROM sample_cc s
           LEFT JOIN chunk_fts cf ON cf.chunk_id = s.id`,
          [sampleLimit],
        );
        return row;
      // silent-read-ok: optional drift sample stays null on lock timeout, statement timeout, or privilege denial
      }).catch(() => undefined);
      if (drift) {
        const missing = Number(drift.missing ?? 0);
        const drifted = Number(drift.drifted ?? 0);
        const nullVector = Number(drift.null_vector ?? 0);
        sampledDrift = { missing, drifted, nullVector, total: missing + drifted + nullVector };
      }
    }
  }

  const indexMode: ChunkFtsIndexMode | null = idx.exists && idx.valid
    ? (idx.isComposite ? 'btree_gin' : 'gin_only')
    : (meta?.index_mode === 'btree_gin' || meta?.index_mode === 'gin_only' ? meta.index_mode : null);

  return {
    engineKind: engine.kind,
    tableExists,
    useChunkFts: resolveUseChunkFts(undefined, meta?.use_flag),
    state: meta?.state ?? (tableExists ? 'pending' : 'missing'),
    version: meta?.version ?? null,
    indexMode,
    indexExists: idx.exists,
    indexValid: idx.valid,
    indexBuilding: idx.building,
    indexIsComposite: idx.isComposite,
    btreeGinInstalled: meta?.btree_gin_installed === true,
    selectable,
    rlsActive,
    rlsReadable,
    sourceChunksCount,
    projectionRowsCount,
    ...(countsApproximate ? { countsApproximate: true } : {}),
    backfillCursor: Number(meta?.cursor ?? 0) || 0,
    sampledDrift,
    storageBytes,
  };
}

// engine-sql-ok: Postgres-only concurrent index build, ANALYZE, and readiness publication stage for chunk_fts
async function ensureChunkFtsIndexAndPublish(
  engine: BrainEngine,
  ctx: {
    startedAt: number;
    budgetMs?: number;
    signal?: AbortSignal;
    onProgress?: (msg: string) => void;
    prevState: string | null;
    warnings: string[];
    backfill: { batches: number; inserted: number; cursor: number };
    reconcile: { passes: number; inserted: number; updated: number; deleted: number; remainingDrift: number };
  },
): Promise<ChunkFtsBuildResult> {
  const { startedAt, budgetMs, signal, onProgress, prevState, warnings, backfill, reconcile } = ctx;
  const makeResult = (
    overrides: Pick<ChunkFtsBuildResult, 'status' | 'indexMode' | 'indexOutcome' | 'analyzed' | 'directConnectionUsed'> & { reason?: string },
  ): ChunkFtsBuildResult => ({
    ...overrides,
    backfillBatches: backfill.batches,
    backfillInserted: backfill.inserted,
    backfillCursor: backfill.cursor,
    reconcilePasses: reconcile.passes,
    reconcileInserted: reconcile.inserted,
    reconcileUpdated: reconcile.updated,
    reconcileDeleted: reconcile.deleted,
    remainingDrift: reconcile.remainingDrift,
    warnings,
    durationMs: Date.now() - startedAt,
  });

  const desiredMode = await resolveDesiredIndexMode(engine, warnings);
  const idxBefore = await readIndexCatalogState(engine);
  if (idxBefore.building) {
    return makeResult({
      status: 'building',
      reason: 'index_building_elsewhere',
      indexMode: desiredMode,
      indexOutcome: 'building',
      analyzed: false,
      directConnectionUsed: false,
    });
  }

  let indexOutcome: ChunkFtsBuildResult['indexOutcome'] = 'present';
  let directConnectionUsed = false;
  const needsUpgradeFromGinOnly = idxBefore.exists && idxBefore.valid && !idxBefore.isComposite && desiredMode === 'btree_gin';
  const needsBuild = !idxBefore.exists || !idxBefore.valid || needsUpgradeFromGinOnly;

  if (needsBuild) {
    if (isBudgetExhausted(startedAt, budgetMs, signal)) {
      return makeResult({
        status: 'in_progress',
        reason: signal?.aborted ? 'aborted' : 'budget_exhausted',
        indexMode: desiredMode,
        indexOutcome: 'skipped',
        analyzed: false,
        directConnectionUsed: false,
      });
    }
    // On bounded ticks (maintain/upkeep/graduation kickoff), avoid blocking indefinitely on a huge table's
    // unbounded CREATE INDEX CONCURRENTLY; defer large builds to unbounded `gbrain repair chunk-fts --apply`.
    if (budgetMs !== undefined) {
      const [probe] = await engine.executeRaw<{ exceeds: boolean }>(
        // chunk-visibility-ok: bounded existence probe at inline index threshold; no chunk rows returned
        `SELECT EXISTS (SELECT 1 FROM chunk_fts OFFSET $1::int LIMIT 1) AS exceeds`,
        [CHUNK_FTS_INLINE_THRESHOLD],
      );
      if (probe?.exceeds) {
        const warn = `index_requires_repair: chunk_fts exceeds ${CHUNK_FTS_INLINE_THRESHOLD} rows; run gbrain repair chunk-fts --apply to build ${CHUNK_FTS_INDEX_NAME} without a tick budget`;
        if (!warnings.includes(warn)) warnings.push(warn);
        return makeResult({
          status: 'in_progress',
          reason: 'index_requires_repair',
          indexMode: desiredMode,
          indexOutcome: 'skipped',
          analyzed: false,
          directConnectionUsed: false,
        });
      }
    }

    // Bound concurrent DDL on budgeted callers (maintain/upkeep/graduation) to the remaining tick budget
    // so lock or old-transaction waits never hang past the caller's deadline; explicit repair passes budgetMs=undefined.
    if (needsUpgradeFromGinOnly || (idxBefore.exists && !idxBefore.valid)) {
      if (needsUpgradeFromGinOnly) {
        await engine.setConfig(CHUNK_FTS_STATE_KEY, reconcile.remainingDrift === 0 ? 'indexing' : 'building');
        invalidateChunkFtsReadiness(engine);
      }
      const dropRes = await runDirectConcurrentDdl(
        engine,
        `DROP INDEX CONCURRENTLY IF EXISTS ${CHUNK_FTS_INDEX_NAME}`,
        warnings,
        { remainingMs: remainingBudgetMs(startedAt, budgetMs), signal },
      );
      directConnectionUsed = directConnectionUsed || dropRes.directConnectionUsed;
      if (dropRes.timedOut) {
        return makeResult({
          status: 'in_progress',
          reason: signal?.aborted ? 'aborted' : 'budget_exhausted',
          indexMode: desiredMode,
          indexOutcome: 'skipped',
          analyzed: false,
          directConnectionUsed,
        });
      }
    }

    onProgress?.(`chunk-fts: building ${CHUNK_FTS_INDEX_NAME} (${desiredMode}) online...`);
    const createRes = await runDirectConcurrentDdl(
      engine,
      chunkFtsIndexSql(desiredMode, true),
      warnings,
      { remainingMs: remainingBudgetMs(startedAt, budgetMs), signal },
    );
    directConnectionUsed = directConnectionUsed || createRes.directConnectionUsed;
    if (createRes.timedOut) {
      return makeResult({
        status: 'in_progress',
        reason: signal?.aborted ? 'aborted' : 'budget_exhausted',
        indexMode: desiredMode,
        indexOutcome: 'skipped',
        analyzed: false,
        directConnectionUsed,
      });
    }
    indexOutcome = idxBefore.exists ? 'rebuilt' : 'created';
  }

  const idxAfter = await readIndexCatalogState(engine);
  if (!idxAfter.valid) {
    throw new Error(`Index ${CHUNK_FTS_INDEX_NAME} is not valid after concurrent build; rerun gbrain repair chunk-fts --apply`);
  }

  const actualMode: ChunkFtsIndexMode = idxAfter.isComposite ? 'btree_gin' : 'gin_only';
  let analyzed = false;
  const analyzeRemaining = remainingBudgetMs(startedAt, budgetMs);
  if (signal?.aborted || (analyzeRemaining !== undefined && analyzeRemaining < 500)) {
    warnings.push('analyze_skipped: budget_exhausted');
  } else {
    try {
      analyzed = await analyzeYieldingToVacuum(
        engine,
        CHUNK_FTS_TABLE,
        '',
        analyzeRemaining !== undefined ? Math.min(60_000, analyzeRemaining) : 60_000,
      );
    } catch (error) {
      warnings.push(`analyze_skipped: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  await engine.setConfig(CHUNK_FTS_VERSION_KEY, CHUNK_FTS_SCHEMA_VERSION);
  await engine.setConfig(CHUNK_FTS_INDEX_MODE_KEY, actualMode);

  if (reconcile.remainingDrift === 0 && idxAfter.valid) {
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'ready');
    invalidateChunkFtsReadiness(engine);
    return makeResult({
      status: 'ready',
      indexMode: actualMode,
      indexOutcome,
      analyzed,
      directConnectionUsed,
    });
  }

  if (prevState === 'ready') {
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'building');
    invalidateChunkFtsReadiness(engine);
  }
  warnings.push(`reconciliation_remaining_drift=${reconcile.remainingDrift}: rerun gbrain repair chunk-fts --apply once write burst settles`);
  return makeResult({
    status: 'in_progress',
    reason: 'remaining_drift',
    indexMode: actualMode,
    indexOutcome,
    analyzed,
    directConnectionUsed,
  });
}

/** Whether a bounded build would stop at `index_requires_repair`: too many chunks for an index build inside a time budget. */
// engine-sql-ok: Postgres-only size probe before a bounded chunk_fts build
export async function chunkFtsBuildNeedsRepair(engine: BrainEngine): Promise<boolean> {
  const [probe] = await engine.executeRaw<{ exceeds: boolean }>(
    // chunk-visibility-ok: bounded existence probe at inline index threshold; no chunk rows returned
    `SELECT EXISTS (SELECT 1 FROM content_chunks WHERE search_vector IS NOT NULL OFFSET $1::int LIMIT 1) AS exceeds`,
    [CHUNK_FTS_INLINE_THRESHOLD],
  );
  return probe?.exceeds === true;
}

/**
 * Build, resume, or reconcile the Postgres `chunk_fts` projection and its
 * single composite partial `idx_chunk_fts_l8b` index online.
 *
 * Safe to invoke from `v354` (inline for `<= 25k` chunks), `gbrain repair
 * chunk-fts --apply`, `gbrain maintain --safe`, resident idle upkeep, and
 * PGLite -> Postgres graduation post-copy.
 */
// engine-sql-ok: Postgres-only online builder and index creator for chunk_fts
export async function buildChunkFtsProjection(
  engine: BrainEngine,
  opts: ChunkFtsBuildOpts = {},
): Promise<ChunkFtsBuildResult> {
  const startedAt = Date.now();
  const warnings: string[] = [];
  const effectiveBudgetMs = opts.budgetMs ?? (opts.skipLock ? 30_000 : undefined);

  if (engine.kind !== 'postgres') {
    return {
      status: 'skipped',
      reason: 'not_postgres',
      indexMode: null,
      indexOutcome: 'skipped',
      backfillBatches: 0,
      backfillInserted: 0,
      backfillCursor: 0,
      reconcilePasses: 0,
      reconcileInserted: 0,
      reconcileUpdated: 0,
      reconcileDeleted: 0,
      remainingDrift: 0,
      analyzed: false,
      directConnectionUsed: false,
      warnings,
      durationMs: Date.now() - startedAt,
    };
  }

  const runWork = async (effectiveSignal: AbortSignal | undefined): Promise<ChunkFtsBuildResult> => {
    const [tbl] = await engine.executeRaw<{ exists: boolean }>(
      `SELECT pg_catalog.to_regclass('chunk_fts') IS NOT NULL AS exists`,
    );
    if (!tbl?.exists) {
      await resetChunkFtsProgress(engine);
      await installChunkFtsSchemaObjects(engine);
    }

    const prevState = await engine.getConfig(CHUNK_FTS_STATE_KEY);
    // When a previous bounded tick already converged backfill + 2-pass reconciliation (state='indexing'),
    // live triggers keep chunk_fts in sync, so resume directly at index creation without re-scanning content_chunks.
    // Never skip reconciliation on skipLock (inline v354 migration), where schema setup may have just reinstalled missing triggers.
    const skipToIndexing = prevState === 'indexing' && opts.budgetMs !== undefined && !opts.skipLock;
    let backfill = { batches: 0, inserted: 0, cursor: Number(await engine.getConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY)) || 0, finished: true };
    let reconcile: { passes: number; inserted: number; updated: number; deleted: number; remainingDrift: number; finished: boolean; horizonPending?: boolean } = { passes: 0, inserted: 0, updated: 0, deleted: 0, remainingDrift: 0, finished: true };

    if (!skipToIndexing) {
      if (prevState !== 'ready' && (prevState !== 'indexing' || opts.skipLock)) {
        await engine.setConfig(CHUNK_FTS_STATE_KEY, 'building');
      }

      const batchSize = Math.max(100, Math.min(CHUNK_FTS_MAX_BATCH_SIZE, opts.batchSize ?? CHUNK_FTS_DEFAULT_BATCH_SIZE));
      backfill = await runLockFreeBackfill(engine, {
        batchSize,
        startedAt,
        budgetMs: effectiveBudgetMs,
        signal: effectiveSignal,
        onProgress: opts.onProgress,
      });
      if (!backfill.finished) {
        return {
          status: 'in_progress',
          reason: effectiveSignal?.aborted ? 'aborted' : 'budget_exhausted',
          indexMode: null,
          indexOutcome: 'skipped',
          backfillBatches: backfill.batches,
          backfillInserted: backfill.inserted,
          backfillCursor: backfill.cursor,
          reconcilePasses: 0,
          reconcileInserted: 0,
          reconcileUpdated: 0,
          reconcileDeleted: 0,
          remainingDrift: 0,
          analyzed: false,
          directConnectionUsed: false,
          warnings,
          durationMs: Date.now() - startedAt,
        };
      }

      reconcile = await runTwoPassReconciliation(engine, {
        startedAt,
        budgetMs: effectiveBudgetMs,
        signal: effectiveSignal,
        onProgress: opts.onProgress,
      });
      if (!reconcile.finished) {
        return {
          status: 'in_progress',
          reason: effectiveSignal?.aborted ? 'aborted' : (reconcile.horizonPending ? 'active_tx_horizon' : 'budget_exhausted'),
          indexMode: null,
          indexOutcome: 'skipped',
          backfillBatches: backfill.batches,
          backfillInserted: backfill.inserted,
          backfillCursor: backfill.cursor,
          reconcilePasses: reconcile.passes,
          reconcileInserted: reconcile.inserted,
          reconcileUpdated: reconcile.updated,
          reconcileDeleted: reconcile.deleted,
          remainingDrift: reconcile.remainingDrift,
          analyzed: false,
          directConnectionUsed: false,
          warnings,
          durationMs: Date.now() - startedAt,
        };
      }

      if (reconcile.remainingDrift === 0 && prevState !== 'ready') {
        await engine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
      }
    }

    return ensureChunkFtsIndexAndPublish(engine, {
      startedAt,
      budgetMs: effectiveBudgetMs,
      signal: effectiveSignal,
      onProgress: opts.onProgress,
      prevState,
      warnings,
      backfill,
      reconcile,
    });
  };

  if (opts.skipLock) {
    return runWork(opts.signal);
  }

  try {
    return await withRefreshingLock(
      engine,
      CHUNK_FTS_BUILDER_LOCK_ID,
      async lockSignal => {
        const effectiveSignal = opts.signal ? AbortSignal.any([opts.signal, lockSignal]) : lockSignal;
        return runWork(effectiveSignal);
      },
      { ttlMinutes: 30 },
    );
  } catch (error) {
    if (error instanceof LockUnavailableError) {
      return {
        status: 'busy',
        reason: 'builder_lock_held',
        indexMode: null,
        indexOutcome: 'skipped',
        backfillBatches: 0,
        backfillInserted: 0,
        backfillCursor: 0,
        reconcilePasses: 0,
        reconcileInserted: 0,
        reconcileUpdated: 0,
        reconcileDeleted: 0,
        remainingDrift: 0,
        analyzed: false,
        directConnectionUsed: false,
        warnings,
        durationMs: Date.now() - startedAt,
      };
    }
    throw error;
  }
}

/** Reset `chunk_fts` build state on a graduation target after trigger-disabled copy. */
// engine-sql-ok: Postgres-only graduation state reset for chunk_fts
export async function resetChunkFtsStateForGraduation(
  tx: Pick<BrainEngine, 'executeRaw'>,
): Promise<void> {
  await tx.executeRaw(
    `INSERT INTO config (key, value)
     VALUES ($1, 'pending'), ($2, '0'), ($3, '0'), ($4, '1'), ($5, '0'), ($6, '0')
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [CHUNK_FTS_STATE_KEY, CHUNK_FTS_BACKFILL_CURSOR_KEY, CHUNK_FTS_RECONCILE_CURSOR_KEY, CHUNK_FTS_RECONCILE_PASS_KEY, CHUNK_FTS_RECONCILE_DIRTY_KEY, CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY],
  );
  invalidateChunkFtsReadiness(tx);
}

/** Best-effort post-cutover rebuild kickoff on a graduated Postgres target (large brains finish via maintain/repair). */
export async function kickoffPostGraduationChunkFtsBuild(
  ddl: BrainEngine,
  budgetMs = 30_000,
): Promise<void> {
  try {
    await buildChunkFtsProjection(ddl, { budgetMs });
  } catch {
    // silent-read-ok: post-cutover kickoff is non-fatal; pending state keeps legacy fallback until repair/maintain finishes
  }
}
