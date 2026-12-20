/**
 * Postgres-only `chunk_fts` projection readiness cache and catalog/privilege
 * probe (OREGON-281393 PR D1 / GST-7032 Bucket B + GST-2558).
 *
 * Readiness state is stored directly on each engine instance via a private
 * Symbol slot (zero process-global collections), keyed by RLS scope so
 * `GBRAIN_RLS_SCOPE_BINDING=1` never shares one scope's `has_source_chunks`
 * probe across scopes, and overlaid with the active AsyncLocalStorage
 * `requestConfigValue` / `peekRequestConfigValue` snapshot so
 * `search.use_chunk_fts = 'off'` takes effect in <1 ms across all request paths.
 *
 * Probes use zero bound parameters (preserving pg-types cache silence on
 * read-only commands like `gbrain graduate --plan`), guard in-transaction
 * queries with `SAVEPOINT` so catalog/privilege fallbacks never leave the
 * enclosing transaction aborted (`25P02`), and always rethrow `57014`
 * (statement_timeout / cancel) and `55P03` (lock_timeout) so bounded callers
 * observe timeouts honestly.
 */
import { hasRequestConfigSnapshot, peekRequestConfigValue, requestConfigValue, type BulkConfigReader } from '../config-snapshot.ts';
import { readDeadline, readDeadlineSignal } from '../read-deadline.ts';
import { requestSignal } from '../request-signal.ts';
import { getCode, isLockTimeoutError, isStatementTimeoutError } from '../retry-matcher.ts';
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

export interface BoundedChunkFtsEngine {
  executeRaw<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
    opts?: { timeoutMs?: number; deadlineAt?: number; signal?: AbortSignal; jitOff?: boolean; pipeline?: boolean },
  ): Promise<T[]>;
  sql?: { reserve?: unknown };
}

export interface BoundedChunkFtsExecutor {
  executeRaw<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** True once at least one bounded probe statement executed through `sql.reserve`. */
  probed: boolean;
}

export function parseChunkFtsTimeoutMs(raw: string): number | undefined {
  const m = /^(\d+)\s*(ms|s)?$/i.exec(raw.trim());
  if (!m) return undefined;
  const ms = Number(m[1]) * (m[2]?.toLowerCase() === 's' ? 1000 : 1);
  return ms > 0 ? ms : undefined;
}

function hasSqlReserve(engine: BoundedChunkFtsEngine): boolean {
  try {
    return typeof engine.sql?.reserve === 'function';
  } catch { // silent-read-ok: unconnected PostgresEngine throws from its sql getter before connect()
    return false;
  }
}

/**
 * Compute one total end-to-end epoch deadline for a keyword search attempt: the tighter
 * of the caller's active `withReadDeadline` and `Date.now() + keyword_statement_timeout`.
 */
export function computeChunkFtsAttemptDeadline(statementTimeout: string, now: number = Date.now()): number | undefined {
  const budgetMs = parseChunkFtsTimeoutMs(statementTimeout);
  const ambient = readDeadline();
  const candidates = [
    ...(ambient !== undefined ? [ambient] : []),
    ...(budgetMs !== undefined ? [now + budgetMs] : []),
  ];
  return candidates.length > 0 ? Math.min(...candidates) : undefined;
}

function wrapAbortReason(reason: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const err = new DOMException(reason instanceof Error ? reason.message : 'aborted', 'AbortError');
  if (reason !== undefined) (err as Error & { cause?: unknown }).cause = reason;
  return err;
}

function makeProbeDeadlineError(detail: string): Error & { code: string } {
  return Object.assign(new Error(`chunk_fts routing deadline exceeded (${detail})`), {
    name: 'TimeoutError',
    code: '57014',
  });
}

/**
 * Deduct elapsed cold-routing time from `statementTimeout` against `attemptDeadline`.
 * Throws a `TimeoutError` with code `57014` (recognized by keyword/hybrid timeout
 * degradation classifiers without matching `isGenuineStatementTimeout`'s negative-cache
 * admission) if the end-to-end deadline has already expired.
 */
export function remainingChunkFtsTimeout(
  statementTimeout: string,
  attemptDeadline: number | undefined,
  now: number = Date.now(),
): string {
  if (attemptDeadline === undefined) return statementTimeout;
  const remaining = Math.ceil(attemptDeadline - now);
  if (remaining <= 0) throw makeProbeDeadlineError('budget exhausted after readiness probe');
  const baseMs = parseChunkFtsTimeoutMs(statementTimeout);
  // Preserve exact configured statementTimeout (e.g. '1000ms' / '1s') when a fast catalog probe
  // took <50ms and no explicit ambient withReadDeadline() is active; strictly clamp otherwise.
  if (readDeadline() === undefined && baseMs !== undefined && remaining <= baseMs && (baseMs - remaining) < 50) {
    return statementTimeout;
  }
  const clamped = baseMs !== undefined ? Math.min(baseMs, remaining) : remaining;
  return `${Math.max(1, clamped)}ms`;
}

/**
 * Wrap a PostgresEngine for out-of-transaction `chunk_fts` readiness probes so the entire
 * cold routing path (pool acquisition via `reserveWithCancellation`, catalog probe, and
 * non-empty probe) respects the caller's total end-to-end deadline and abort signals.
 */
export function makeBoundedChunkFtsExecutor(
  engine: BoundedChunkFtsEngine,
  statementTimeout: string,
  attemptDeadline: number | undefined = computeChunkFtsAttemptDeadline(statementTimeout),
  now: () => number = Date.now,
): BoundedChunkFtsExecutor {
  const timeoutMs = parseChunkFtsTimeoutMs(statementTimeout);
  const exec: BoundedChunkFtsExecutor = {
    probed: false,
    executeRaw: async <T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      const reqSig = requestSignal();
      const dlSig = readDeadlineSignal();
      if (reqSig?.aborted) throw wrapAbortReason(reqSig.reason);
      if (dlSig?.aborted) throw wrapAbortReason(dlSig.reason);
      if (hasSqlReserve(engine) && (attemptDeadline !== undefined || timeoutMs !== undefined)) {
        const remaining = attemptDeadline !== undefined ? Math.ceil(attemptDeadline - now()) : timeoutMs!;
        if (remaining <= 0) throw makeProbeDeadlineError('deadline expired before readiness probe');
        const budgetMs = timeoutMs !== undefined ? Math.min(timeoutMs, remaining) : remaining;
        // When no explicit ambient withReadDeadline() is active, give the client abort timer a 250ms
        // grace past server-side SET LOCAL statement_timeout so genuine PG 57014 statement timeouts
        // arrive intact (honest negative-cache admission) while stalled pool reserves still abort.
        const clientTimeoutMs = readDeadline() !== undefined ? Math.max(1, budgetMs) : Math.max(1, budgetMs + 250);
        const deadlineSig = AbortSignal.timeout(clientTimeoutMs);
        const signals: AbortSignal[] = [deadlineSig];
        if (reqSig) signals.push(reqSig);
        if (dlSig) signals.push(dlSig);
        const signal = signals.length === 1 ? deadlineSig : AbortSignal.any(signals);
        exec.probed = true;
        try {
          return await engine.executeRaw<T>(sql, params, {
            timeoutMs: Math.max(1, budgetMs),
            ...(attemptDeadline !== undefined ? { deadlineAt: attemptDeadline } : {}),
            signal,
            jitOff: true,
            pipeline: true,
          });
        } catch (err) {
          if (deadlineSig.aborted && !reqSig?.aborted && !dlSig?.aborted) {
            throw makeProbeDeadlineError('pool acquisition or readiness probe timed out');
          }
          throw err;
        }
      }
      return engine.executeRaw<T>(sql, params, { jitOff: true });
    },
  };
  return exec;
}

export interface ResolveChunkFtsOpts {
  /** True when `db` is inside an open Postgres transaction (guards probes with SAVEPOINT). */
  inTransaction?: boolean;
  /** RLS scope key (e.g. active `app.scopes` value when `GBRAIN_RLS_SCOPE_BINDING=1`). */
  scopeKey?: string;
  /** When true, never trigger an unbounded `getAllConfig()` read; peek active snapshot synchronously and read config inline in the bounded probe when cold. */
  peekConfigOnly?: boolean;
}

async function runProbeSql<T>(db: ChunkFtsProbeExecutor, sql: string): Promise<T[]> {
  if ('executeRaw' in db && typeof db.executeRaw === 'function') {
    return db.executeRaw<T>(sql);
  }
  const res = await (db as { unsafe<R>(s: string): Promise<R[] | { rows: R[] }> }).unsafe<T>(sql);
  return Array.isArray(res) ? res : res.rows;
}

function isAbortOrTimeoutError(error: unknown): boolean {
  if (isStatementTimeoutError(error) || isLockTimeoutError(error)) return true;
  const code = getCode(error);
  if (code === '57014' || code === 'read_deadline') return true;
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

async function runProbeWithSavepoint<T>(
  db: ChunkFtsProbeExecutor,
  inTransaction: boolean,
  sql: string,
): Promise<T[]> {
  if (!inTransaction) return runProbeSql<T>(db, sql);
  // Prefer postgres.js native savepoint() on TransactionSql so a caught probe error never taints
  // the outer postgres.js begin() scope's uncaughtError tracker at COMMIT time. Never call .transaction()
  // on a SqlExecutor wrapping ReservedSql/TransactionSql (conn.begin is undefined on reserved/tx handles).
  if ('savepoint' in db && typeof (db as { savepoint?: unknown }).savepoint === 'function') {
    return (db as { savepoint<R>(fn: (sp: ChunkFtsProbeExecutor) => Promise<R>): Promise<R> }).savepoint(
      sp => runProbeSql<T>(sp, sql),
    );
  }
  await runProbeSql(db, 'SAVEPOINT gbrain_cf_probe');
  try {
    const rows = await runProbeSql<T>(db, sql);
    await runProbeSql(db, 'RELEASE SAVEPOINT gbrain_cf_probe');
    return rows;
  } catch (error) {
    if (isAbortOrTimeoutError(error)) throw error;
    // silent-read-ok: restore savepoint so fallback query on content_chunks never hits 25P02
    await runProbeSql(db, 'ROLLBACK TO SAVEPOINT gbrain_cf_probe').catch(() => {});
    await runProbeSql(db, 'RELEASE SAVEPOINT gbrain_cf_probe').catch(() => {});
    throw error;
  }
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
  legacy_fts_index_valid: boolean;
  has_source_chunks: boolean;
  source_rls_blocks_projection?: boolean;
}

interface CachedProbe {
  at: number;
  catalog: CatalogProbeRow;
  hasProjectionRows: boolean;
}

const READINESS_CACHE_TTL_MS = 15_000;
const MAX_SCOPE_CACHE_ENTRIES = 32;
const CHUNK_FTS_READINESS_SYM = Symbol('gbrain.chunkFtsReadiness');
const CHUNK_FTS_INVALIDATED_SYM = Symbol('gbrain.chunkFtsInvalidated');
const CHUNK_FTS_ADOPTED_POOL_SYM = Symbol('gbrain.chunkFtsAdoptedPool');
const POOL_STARTUP_SEED_SYM = Symbol('gbrain.chunkFtsPoolSeed');

type PoolWithStartupSeed = object & {
  [POOL_STARTUP_SEED_SYM]?: CachedProbe;
};

type EngineWithReadinessSlot = object & {
  [CHUNK_FTS_READINESS_SYM]?: Map<string, CachedProbe>;
  [CHUNK_FTS_INVALIDATED_SYM]?: boolean;
  [CHUNK_FTS_ADOPTED_POOL_SYM]?: PoolWithStartupSeed;
};

/**
 * Pure lock-free pg_catalog + config columns folded into db.ts `checkPoolAndLoadSharedTypes`
 * so cold CLI read startup seeds `chunk_fts` readiness in 0 extra SQL round trips and
 * 0 table locks (never calls `pg_relation_size` or references `chunk_fts`/`content_chunks`
 * as SQL tables, so DDL holding AccessExclusiveLock never stalls connect and pre-v354 or
 * restricted NOBYPASSRLS roles never hit 42P01/42501).
 */
// engine-sql-ok: Postgres-only startup catalog columns folded into checkPoolAndLoadSharedTypes
export const CHUNK_FTS_STARTUP_CATALOG_COLUMNS_SQL = `
  (SELECT value FROM config WHERE key = '${USE_CHUNK_FTS_KEY}') AS cf_use_flag,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_STATE_KEY}') AS cf_state,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_INDEX_MODE_KEY}') AS cf_index_mode,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_CANDIDATE_CAP_KEY}') AS cf_candidate_cap,
  (pg_catalog.to_regclass('chunk_fts') IS NOT NULL) AS cf_table_exists,
  (CASE WHEN pg_catalog.to_regclass('chunk_fts') IS NOT NULL
        THEN pg_catalog.has_table_privilege(pg_catalog.to_regclass('chunk_fts'), 'SELECT')
        ELSE false END) AS cf_selectable,
  (CASE WHEN pg_catalog.to_regclass('chunk_fts') IS NOT NULL
        THEN pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts'))
        ELSE false END) AS cf_rls_active,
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
        ELSE true END) AS cf_rls_readable,
  COALESCE((SELECT i.indisvalid FROM pg_catalog.pg_index i
             WHERE i.indexrelid = pg_catalog.to_regclass('idx_chunk_fts_l8b')), false) AS cf_index_valid,
  COALESCE((SELECT i.indnatts >= 3 FROM pg_catalog.pg_index i
             WHERE i.indexrelid = pg_catalog.to_regclass('idx_chunk_fts_l8b')), false) AS cf_index_is_composite,
  COALESCE((SELECT i.indisvalid FROM pg_catalog.pg_index i
             WHERE i.indexrelid = pg_catalog.to_regclass('idx_chunks_search_vector')), false) AS cf_legacy_fts_index_valid,
  COALESCE((CASE WHEN pg_catalog.to_regclass('content_chunks') IS NOT NULL
                 THEN pg_catalog.pg_stat_get_live_tuples(pg_catalog.to_regclass('content_chunks')) > 0
                      OR COALESCE((SELECT c.relpages > 0 FROM pg_catalog.pg_class c
                                    WHERE c.oid = pg_catalog.to_regclass('content_chunks')), false)
                 ELSE false END), false) AS cf_has_source_chunks,
  COALESCE((CASE WHEN pg_catalog.to_regclass('chunk_fts') IS NOT NULL
                 THEN pg_catalog.pg_stat_get_live_tuples(pg_catalog.to_regclass('chunk_fts')) > 0
                 ELSE false END), false) AS cf_has_projection_rows,
  (COALESCE(pg_catalog.row_security_active(pg_catalog.to_regclass('content_chunks')), false)
   AND (
     NOT COALESCE(pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts')), false)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_policy p
        WHERE p.polrelid = pg_catalog.to_regclass('content_chunks')
          AND NOT p.polpermissive
          AND p.polcmd::text IN ('*', 'r')
     )
   )) AS cf_source_rls_blocks_projection`;

/** Record the startup catalog probe result onto `pool` (0 extra round trips and 0 table locks on cold CLI reads). */
export function seedChunkFtsReadinessFromPool(
  pool: object | null | undefined,
  row: Record<string, unknown> | null | undefined,
): void {
  if (!pool || !row || row.cf_table_exists !== true) return;
  const catalog: CatalogProbeRow = {
    use_flag: typeof row.cf_use_flag === 'string' ? row.cf_use_flag : null,
    state: typeof row.cf_state === 'string' ? row.cf_state : null,
    index_mode: typeof row.cf_index_mode === 'string' ? row.cf_index_mode : null,
    candidate_cap: typeof row.cf_candidate_cap === 'string' ? row.cf_candidate_cap : null,
    table_exists: true,
    selectable: row.cf_selectable === true,
    rls_active: row.cf_rls_active === true,
    rls_readable: row.cf_rls_readable !== false,
    index_valid: row.cf_index_valid === true,
    index_is_composite: row.cf_index_is_composite === true,
    legacy_fts_index_valid: row.cf_legacy_fts_index_valid === true,
    has_source_chunks: row.cf_has_source_chunks === true,
    source_rls_blocks_projection: row.cf_source_rls_blocks_projection === true,
  };
  (pool as PoolWithStartupSeed)[POOL_STARTUP_SEED_SYM] = {
    at: Date.now(),
    catalog,
    hasProjectionRows: row.cf_has_projection_rows === true,
  };
}

/** Copy a fresh startup catalog probe recorded on `pool` into `engine`'s unscoped readiness cache (0 extra round trips). */
export function adoptChunkFtsPoolSeed(engine: object | null | undefined, pool: object | null | undefined): void {
  if (!engine || !pool) return;
  const p = pool as PoolWithStartupSeed;
  (engine as EngineWithReadinessSlot)[CHUNK_FTS_ADOPTED_POOL_SYM] = p;
  if (!Object.hasOwn(p, POOL_STARTUP_SEED_SYM)) return;
  const seed = p[POOL_STARTUP_SEED_SYM];
  if (seed && (Date.now() - seed.at) <= READINESS_CACHE_TTL_MS) {
    setOwnReadiness(engine, '', seed);
  }
}

function getOwnReadiness(engine: object, scopeKey: string): CachedProbe | undefined {
  if (!Object.hasOwn(engine, CHUNK_FTS_READINESS_SYM)) return undefined;
  return (engine as EngineWithReadinessSlot)[CHUNK_FTS_READINESS_SYM]?.get(scopeKey);
}

function setOwnReadiness(engine: object, scopeKey: string, entry: CachedProbe): void {
  const slot = engine as EngineWithReadinessSlot;
  let map = Object.hasOwn(engine, CHUNK_FTS_READINESS_SYM) ? slot[CHUNK_FTS_READINESS_SYM] : undefined;
  if (!map) {
    map = new Map<string, CachedProbe>();
    slot[CHUNK_FTS_READINESS_SYM] = map;
  }
  map.delete(scopeKey);
  map.set(scopeKey, entry);
  if (map.size > MAX_SCOPE_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  slot[CHUNK_FTS_INVALIDATED_SYM] = false;
}

/** Clear the cached `chunk_fts` readiness probe for `engine`, any prototype parent (e.g. txEngine -> PostgresEngine), and any adopted pool seed. */
export function invalidateChunkFtsReadiness(engine: object | null | undefined): void {
  let cur: object | null = engine ?? null;
  for (let depth = 0; cur && depth < 4; depth++) {
    const slot = cur as EngineWithReadinessSlot;
    if (Object.hasOwn(cur, CHUNK_FTS_READINESS_SYM)) {
      delete slot[CHUNK_FTS_READINESS_SYM];
    }
    if (Object.hasOwn(cur, CHUNK_FTS_ADOPTED_POOL_SYM)) {
      const pool = slot[CHUNK_FTS_ADOPTED_POOL_SYM];
      if (pool && Object.hasOwn(pool, POOL_STARTUP_SEED_SYM)) {
        delete pool[POOL_STARTUP_SEED_SYM];
      }
    }
    if (depth === 0 || Object.hasOwn(cur, CHUNK_FTS_INVALIDATED_SYM)) {
      slot[CHUNK_FTS_INVALIDATED_SYM] = true;
    }
    cur = Object.getPrototypeOf(cur);
  }
}

const ROLE_OR_PRIVILEGE_DDL_RE = /\b(?:SET\s+(?:SESSION\s+|LOCAL\s+)?ROLE|RESET\s+(?:ROLE|ALL)|DISCARD\s+ALL|SET\s+(?:SESSION\s+)?AUTHORIZATION|set_config\s*\(\s*'role'|REVOKE\b|GRANT\b|(?:CREATE|ALTER|DROP)\s+POLICY\b|ALTER\s+TABLE\b[^;]*(?:ROW\s+LEVEL\s+SECURITY|chunk_fts)|(?:CREATE|DROP|REINDEX)\s+(?:UNIQUE\s+)?INDEX\b)/i;

/** Invalidate cached `chunk_fts` readiness whenever raw SQL changes session role, privileges, RLS policies, or indexes. */
export function maybeInvalidateChunkFtsForRawSql(engine: object | null | undefined, sql: string): void {
  if (engine && ROLE_OR_PRIVILEGE_DDL_RE.test(sql)) {
    invalidateChunkFtsReadiness(engine);
  }
}

/** Synchronous peek of a warm readiness cache entry, overlaid with any resolved request config snapshot. */
export function peekChunkFtsRouting(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
  scopeKey = '',
): ChunkFtsRouting | undefined {
  if (!engine) return undefined;
  if (parseUseChunkFts(fileConfig?.use_chunk_fts) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_file_config' };
  }
  const liveUse = peekRequestConfigValue(engine, USE_CHUNK_FTS_KEY);
  if (parseUseChunkFts(liveUse) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_config' };
  }
  const liveState = peekRequestConfigValue(engine, CHUNK_FTS_STATE_KEY);
  if (liveState !== undefined && liveState !== 'ready') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: `state_${liveState ?? 'pending'}` };
  }
  const cached = getOwnReadiness(engine, scopeKey);
  if (!cached || (Date.now() - cached.at) > READINESS_CACHE_TTL_MS) return undefined;
  const liveCap = peekRequestConfigValue(engine, CHUNK_FTS_CANDIDATE_CAP_KEY);
  return evaluateRouting(cached.catalog, cached.hasProjectionRows, fileConfig, liveUse, liveState, liveCap);
}

/**
 * Stale-tolerant synchronous peek of the last observed routing decision (even across the
 * 15s readiness TTL), overlaid with live fileConfig and request-snapshot kill-switch overrides.
 * Used for negative-cache skip attribution and routing keys without issuing any SQL.
 */
export function peekChunkFtsRoutingStale(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
  scopeKey = '',
): ChunkFtsRouting | undefined {
  if (!engine) return undefined;
  if (parseUseChunkFts(fileConfig?.use_chunk_fts) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_file_config' };
  }
  const liveUse = peekRequestConfigValue(engine, USE_CHUNK_FTS_KEY);
  if (parseUseChunkFts(liveUse) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_config' };
  }
  const liveState = peekRequestConfigValue(engine, CHUNK_FTS_STATE_KEY);
  if (liveState !== undefined && liveState !== 'ready') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: `state_${liveState ?? 'pending'}` };
  }
  const cached = getOwnReadiness(engine, scopeKey);
  if (!cached) return undefined;
  const liveCap = peekRequestConfigValue(engine, CHUNK_FTS_CANDIDATE_CAP_KEY);
  return evaluateRouting(cached.catalog, cached.hasProjectionRows, fileConfig, liveUse, liveState, liveCap);
}

/**
 * Stale-tolerant routing key for `KeywordTimeoutNegativeCache`: keeps the last observed
 * `<indexMode>:<candidateCap>` key across the 15s readiness TTL (while honoring live
 * fileConfig / request-snapshot kill-switch overrides) and returns `'probe'` on a cold
 * or invalidated cache so newly activated `chunk_fts` never collides with stale `'legacy'` skips.
 */
export function peekChunkFtsRoutingKey(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
  scopeKey = '',
): string {
  if (!engine) return 'legacy';
  const routing = peekChunkFtsRoutingStale(engine, fileConfig, scopeKey);
  if (!routing) {
    return Object.hasOwn(engine, CHUNK_FTS_INVALIDATED_SYM) && (engine as EngineWithReadinessSlot)[CHUNK_FTS_INVALIDATED_SYM]
      ? 'probe'
      : 'legacy';
  }
  return routing.active && routing.indexMode ? `${routing.indexMode}:${routing.candidateCap}` : 'legacy';
}

/** Synchronous peek of a warm readiness dialect for `keyword-pages.ts`. */
export function peekChunkFtsDialect(
  engine: object | null | undefined,
  fileConfig?: ChunkFtsFileConfig,
  scopeKey = '',
): { indexMode: ChunkFtsIndexMode } | undefined {
  const routing = peekChunkFtsRouting(engine, fileConfig, scopeKey);
  return routing?.active && routing.indexMode ? { indexMode: routing.indexMode } : undefined;
}

// engine-sql-ok: Postgres-only catalog tail shared by CHUNK_FTS_CATALOG_PROBE_SQL and CHUNK_FTS_CATALOG_NO_CONFIG_PROBE_SQL
const CHUNK_FTS_CATALOG_TAIL_SQL = `-- chunk-visibility-ok: existence probe on content_chunks only, no chunk rows returned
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
  COALESCE((SELECT i.indisvalid FROM pg_catalog.pg_index i
             WHERE i.indexrelid = pg_catalog.to_regclass('idx_chunks_search_vector')), false) AS legacy_fts_index_valid,
  true AS has_source_chunks,
  (COALESCE(pg_catalog.row_security_active(pg_catalog.to_regclass('content_chunks')), false)
   AND (
     NOT COALESCE(pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts')), false)
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_policy p
        WHERE p.polrelid = pg_catalog.to_regclass('content_chunks')
          AND NOT p.polpermissive
          AND p.polcmd::text IN ('*', 'r')
     )
   )) AS source_rls_blocks_projection`;

// engine-sql-ok: Postgres-only catalog and privilege probe for chunk_fts routing; zero bound params
const CHUNK_FTS_CATALOG_PROBE_SQL = `-- chunk-visibility-ok: existence probe on content_chunks only, no chunk rows returned
SELECT
  (SELECT value FROM config WHERE key = '${USE_CHUNK_FTS_KEY}') AS use_flag,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_STATE_KEY}') AS state,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_INDEX_MODE_KEY}') AS index_mode,
  (SELECT value FROM config WHERE key = '${CHUNK_FTS_CANDIDATE_CAP_KEY}') AS candidate_cap,${CHUNK_FTS_CATALOG_TAIL_SQL}`;

// engine-sql-ok: Postgres-only catalog probe without FROM config when request config snapshot is already active
const CHUNK_FTS_CATALOG_NO_CONFIG_PROBE_SQL = `-- chunk-visibility-ok: existence probe on content_chunks only, no chunk rows returned
SELECT
  NULL::text AS use_flag,
  NULL::text AS state,
  NULL::text AS index_mode,
  NULL::text AS candidate_cap,${CHUNK_FTS_CATALOG_TAIL_SQL}`;

// engine-sql-ok: Postgres-only non-empty sanity probe run only after has_table_privilege('chunk_fts', 'SELECT') succeeds
const CHUNK_FTS_NONEMPTY_PROBE_SQL = `-- chunk-visibility-ok: O(1) chunk_fts-first existence probe (skips content_chunks when populated, allows empty brains), no chunk rows returned
SELECT CASE
  WHEN EXISTS (SELECT 1 FROM chunk_fts LIMIT 1) THEN true
  WHEN NOT EXISTS (SELECT 1 FROM content_chunks WHERE search_vector IS NOT NULL LIMIT 1) THEN true
  ELSE false
END AS ok`;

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
  if (catalog.source_rls_blocks_projection) {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'source_rls_mismatch' };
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
  return {
    active: true,
    indexMode,
    candidateCap,
    reason: 'ready',
    legacyFtsIndexValid: catalog.legacy_fts_index_valid === true,
  };
}

/**
 * Resolve whether Postgres keyword queries should route through `chunk_fts`
 * for this engine. Fails safely back to `content_chunks` on any missing
 * table, invalid index, unready state, empty replica, or denied privilege,
 * while propagating `57014` / `55P03` timeouts and never leaving an enclosing
 * transaction aborted (`25P02`).
 */
export async function resolveChunkFtsRouting(
  engine: ChunkFtsProbeReader,
  db: ChunkFtsProbeExecutor = engine,
  fileConfig?: ChunkFtsFileConfig,
  opts?: ResolveChunkFtsOpts,
): Promise<ChunkFtsRouting> {
  if (engine.kind !== 'postgres') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'not_postgres' };
  }
  if (parseUseChunkFts(fileConfig?.use_chunk_fts) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_file_config' };
  }

  const inTransaction = opts?.inTransaction ?? (db !== engine || (engine as { _pageTransaction?: boolean })._pageTransaction === true);
  const peekOnly = inTransaction || opts?.peekConfigOnly === true;
  // Inside an open read transaction or bounded preRouting probe, never await requestConfigValue
  // (which can trigger an unbounded engine.getAllConfig() read); peek synchronously and let
  // CHUNK_FTS_CATALOG_PROBE_SQL read config inline under statement_timeout/readDeadline/requestSignal.
  const snapUse = peekOnly
    ? peekRequestConfigValue(engine, USE_CHUNK_FTS_KEY)
    : await requestConfigValue(engine, USE_CHUNK_FTS_KEY);
  if (parseUseChunkFts(snapUse) === 'off') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'disabled_by_config' };
  }
  const snapState = peekOnly
    ? peekRequestConfigValue(engine, CHUNK_FTS_STATE_KEY)
    : await requestConfigValue(engine, CHUNK_FTS_STATE_KEY);
  if (snapState !== undefined && snapState !== 'ready') {
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: `state_${snapState ?? 'pending'}` };
  }
  const snapCap = peekOnly
    ? peekRequestConfigValue(engine, CHUNK_FTS_CANDIDATE_CAP_KEY)
    : await requestConfigValue(engine, CHUNK_FTS_CANDIDATE_CAP_KEY);

  const scopeKey = opts?.scopeKey ?? '';
  const now = Date.now();
  const cached = getOwnReadiness(engine, scopeKey);
  const needsReprobe = !cached
    || (now - cached.at) > READINESS_CACHE_TTL_MS
    || (snapState === 'ready' && cached.catalog.state !== 'ready');

  if (!needsReprobe && cached) {
    return evaluateRouting(cached.catalog, cached.hasProjectionRows, fileConfig, snapUse, snapState, snapCap);
  }

  const snapLoaded = hasRequestConfigSnapshot(engine) && (snapUse !== undefined || snapState !== undefined || snapCap !== undefined);
  const catalogSql = snapLoaded ? CHUNK_FTS_CATALOG_NO_CONFIG_PROBE_SQL : CHUNK_FTS_CATALOG_PROBE_SQL;

  try {
    const [catalogRaw] = await runProbeWithSavepoint<CatalogProbeRow>(db, inTransaction, catalogSql);
    if (!catalogRaw) {
      return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'probe_empty' };
    }
    const catalog: CatalogProbeRow = snapLoaded
      ? {
          ...catalogRaw,
          use_flag: snapUse ?? null,
          state: snapState ?? null,
          index_mode: peekRequestConfigValue(engine, CHUNK_FTS_INDEX_MODE_KEY) ?? null,
          candidate_cap: snapCap ?? null,
        }
      : catalogRaw;
    let hasProjectionRows = false;
    if (
      catalog.table_exists
      && catalog.selectable
      && (!catalog.rls_active || catalog.rls_readable)
      && !catalog.source_rls_blocks_projection
      && catalog.index_valid
      && catalog.has_source_chunks
      && resolveUseChunkFts(fileConfig?.use_chunk_fts, snapUse !== undefined ? snapUse : catalog.use_flag) === 'on'
      && ((snapState !== undefined ? snapState : catalog.state) === 'ready')
    ) {
      try {
        const rows = await runProbeWithSavepoint<{ ok: boolean }>(db, inTransaction, CHUNK_FTS_NONEMPTY_PROBE_SQL);
        hasProjectionRows = rows[0]?.ok === true;
      } catch (error) {
        if (isAbortOrTimeoutError(error)) throw error;
        hasProjectionRows = false;
      }
    }
    setOwnReadiness(engine, scopeKey, { at: now, catalog, hasProjectionRows });
    return evaluateRouting(catalog, hasProjectionRows, fileConfig, snapUse, snapState, snapCap);
  } catch (error) {
    if (isAbortOrTimeoutError(error)) throw error;
    return { active: false, indexMode: null, candidateCap: KEYWORD_RANK_CANDIDATES, reason: 'probe_failed' };
  }
}

/**
 * Check whether the current Postgres role can both SELECT from `chunk_fts` and
 * pass any active RLS policy (returning `rls_unreadable` rather than falsely
 * certifying 0 rows when RLS hides rows from a NOBYPASSRLS role).
 */
// engine-sql-ok: Postgres-only catalog/RLS readability probe for purge verification of chunk_fts
export async function checkChunkFtsReadability(
  engine: Pick<ChunkFtsProbeReader, 'executeRaw'>,
): Promise<'ok' | 'permission_denied' | 'rls_unreadable'> {
  const [row] = await engine.executeRaw<{ selectable: boolean; rls_active: boolean; rls_readable: boolean }>(
    `SELECT
       pg_catalog.has_table_privilege(pg_catalog.to_regclass('chunk_fts'), 'SELECT') AS selectable,
       pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts')) AS rls_active,
       CASE WHEN pg_catalog.row_security_active(pg_catalog.to_regclass('chunk_fts'))
            THEN (
              EXISTS (
                SELECT 1 FROM pg_catalog.pg_policy p
                 WHERE p.polrelid = pg_catalog.to_regclass('chunk_fts')
                   AND p.polpermissive
                   AND p.polcmd::text IN ('*', 'r')
                   AND EXISTS (
                     SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id)
                      WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE')
                   )
                   AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
              )
              AND NOT EXISTS (
                SELECT 1 FROM pg_catalog.pg_policy p
                 WHERE p.polrelid = pg_catalog.to_regclass('chunk_fts')
                   AND NOT p.polpermissive
                   AND p.polcmd::text IN ('*', 'r')
                   AND EXISTS (
                     SELECT 1 FROM pg_catalog.unnest(p.polroles) AS r(id)
                      WHERE r.id = 0::oid OR pg_catalog.pg_has_role(r.id, 'USAGE')
                   )
              )
            )
            ELSE true END AS rls_readable`,
  );
  if (!row?.selectable) return 'permission_denied';
  if (row.rls_active && !row.rls_readable) return 'rls_unreadable';
  return 'ok';
}

/** Convenience wrapper returning the `KeywordChunkFtsDialect` when active, else undefined. */
export async function resolveChunkFtsDialect(
  engine: ChunkFtsProbeReader,
  db: ChunkFtsProbeExecutor = engine,
  fileConfig?: ChunkFtsFileConfig,
  opts?: ResolveChunkFtsOpts,
): Promise<{ indexMode: ChunkFtsIndexMode } | undefined> {
  const routing = await resolveChunkFtsRouting(engine, db, fileConfig, opts);
  return routing.active && routing.indexMode ? { indexMode: routing.indexMode } : undefined;
}
