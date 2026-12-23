/**
 * Postgres halfvec expression HNSW Stage-1 vector search
 * (HALFVEC-289839 / DEFAULT-290115 / AUTOPLAN-290144).
 *
 * Default ON for resource-eligible Postgres brains (pgvector >= 0.7.0,
 * dims 2,001..4,000 or measured fp32 HNSW size > 50% of `shared_buffers`);
 * explicitly opt out to fp32-only via `GBRAIN_VECTOR_HALFVEC_INDEX=0` (wins
 * when set) or `search.vector_halfvec_index = false`.
 *
 * Canonical storage (`content_chunks.embedding vector(N)`) is untouched. When
 * enabled AND the live Postgres catalog confirms pgvector >= 0.7 with the
 * `halfvec` type and a valid, ready full-corpus expression HNSW index matching
 * the column width, ANN search walks `(embedding::halfvec(D)) <=> $1::halfvec(D)`
 * directly and serves Stage-1 halfvec cosine scores (approximate to ~1e-3 vs
 * exact fp32). `exactSql` and `scopeScanSql` stay on canonical fp32.
 *
 * Any unsupported environment (PGLite, Rust, pgvector < 0.7, missing/INVALID/
 * dimension-mismatched/partial index) falls back silently to canonical fp32 search.
 */
import type { GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import type { SearchOpts } from '../types.ts';
import { engineKey } from '../engine-key.ts';
import { normalizeEngineColumn } from './embedding-column.ts';
import { MERGED_CONFIG_BY_ENGINE } from '../published-config.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { VectorSearchStatement } from './vector-statement.ts';
import {
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  PGVECTOR_HNSW_VECTOR_MAX_DIMS,
  isPostgresEngineKind,
  parseHalfvecChunkIndexDef,
  supportsHalfvec,
} from '../vector-index.ts';

export const VECTOR_HALFVEC_INDEX_ENV = 'GBRAIN_VECTOR_HALFVEC_INDEX';
export const VECTOR_HALFVEC_INDEX_KEY = 'search.vector_halfvec_index';
export const VECTOR_HALFVEC_INDEX_DEFAULT = true;
/** Internal Postgres upgrade state ('pending' | 'ready' | 'deferred_disk' | 'deferred_dsm' | 'retry:N' | 'failed_exhausted' | 'opted_out'). */
export const VECTOR_HALFVEC_STATE_KEY = 'search.vector_halfvec_state';
/** Config keys v359/initSchema may seed on an empty Postgres target (excluded from graduation empty-target checks and config-copy deletion). */
export const VECTOR_HALFVEC_SEED_CONFIG_KEYS = [VECTOR_HALFVEC_STATE_KEY] as const;
/** Halfvec index/state keys under `search.` that are not search-mode knobs (excluded from doctor search_mode drift and `search modes --reset`). */
export const VECTOR_HALFVEC_NON_MODE_CONFIG_KEYS: ReadonlySet<string> = new Set([
  VECTOR_HALFVEC_INDEX_KEY,
  VECTOR_HALFVEC_STATE_KEY,
]);

const CATALOG_CACHE_TTL_MS = 60_000;

export interface VectorHalfvecIndexSetting {
  enabled: boolean;
  via: 'env' | 'config' | null;
}

export interface HalfvecStage1Plan {
  dims: number;
}

export function parseVectorHalfvecFlag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const v = value.trim().toLowerCase();
  if (!v) return undefined;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  return undefined;
}

/** Env overrides config; default is ON for eligible Postgres installs (explicit opt-out via false/0). */
export function readVectorHalfvecIndex(
  cfg?: Pick<GBrainConfig, 'search'> | null,
  env: NodeJS.ProcessEnv = process.env,
): VectorHalfvecIndexSetting {
  const fromEnv = parseVectorHalfvecFlag(env[VECTOR_HALFVEC_INDEX_ENV]);
  if (fromEnv !== undefined) return { enabled: fromEnv, via: 'env' };
  const fromConfig = parseVectorHalfvecFlag(cfg?.search?.vector_halfvec_index);
  if (fromConfig !== undefined) return { enabled: fromConfig, via: 'config' };
  return { enabled: VECTOR_HALFVEC_INDEX_DEFAULT, via: null };
}

/** Set-time validation for `gbrain config set search.vector_halfvec_index <value>`. */
export function vectorHalfvecIndexValueProblem(value: string): string | null {
  return value === 'true' || value === 'false'
    ? null
    : `${VECTOR_HALFVEC_INDEX_KEY} must be true or false (got '${value}'). Nothing was written.`;
}

interface HalfvecEngineState {
  latched?: boolean;
  catalog?: { at: number; dims: number | null };
  dbConfig?: { at: number; enabled: boolean };
}

const stateByEngine = new WeakMap<object, HalfvecEngineState>();

function stateFor(engine: object): HalfvecEngineState {
  const key = engineKey(engine);
  let state = stateByEngine.get(key);
  if (!state) stateByEngine.set(key, state = {});
  return state;
}

/**
 * Latch `search.vector_halfvec_index` once per engine/process, matching
 * `resolveVectorLegacyGuard` semantics so runtime behavior is predictable.
 */
export function resolveVectorHalfvecIndex(
  engine: object,
  cfg?: Pick<GBrainConfig, 'search'> | null,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const state = stateFor(engine);
  if (state.latched !== undefined) return state.latched;
  const setting = readVectorHalfvecIndex(cfg, env);
  state.latched = setting.enabled;
  return state.latched;
}

/** True when `cfg` no longer says what this engine's latch holds: a new process would search differently. */
export function vectorHalfvecIndexChanged(engine: object, cfg: Pick<GBrainConfig, 'search'> | null | undefined): boolean {
  const known = stateByEngine.get(engineKey(engine))?.latched;
  return known !== undefined && known !== readVectorHalfvecIndex(cfg).enabled;
}

/** Invalidate cached catalog readiness and DB config after DDL or config changes. */
export function invalidateHalfvecCatalogCache(engine: object): void {
  const key = engineKey(engine);
  const state = stateByEngine.get(key);
  if (state) {
    delete state.catalog;
    delete state.dbConfig;
    delete state.latched;
  }
}

export function _resetVectorHalfvecIndexForTests(engine?: object): void {
  if (engine) {
    stateByEngine.delete(engineKey(engine));
  }
}

const HALFVEC_CAPABILITY_SQL = `
  SELECT
    (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS extversion,
    EXISTS (SELECT 1 FROM pg_type WHERE typname = 'halfvec') AS has_halfvec_type,
    (SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
      WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
        AND a.attnum > 0 AND NOT a.attisdropped) AS col_type,
    (SELECT a.atttypmod FROM pg_attribute a
      WHERE a.attrelid = to_regclass('content_chunks') AND a.attname = 'embedding'
        AND a.attnum > 0 AND NOT a.attisdropped) AS col_dims,
    pg_get_indexdef(i.indexrelid) AS indexdef
  FROM pg_index i
  JOIN pg_class c ON c.oid = i.indexrelid
  JOIN pg_am am ON am.oid = c.relam
  WHERE i.indrelid = to_regclass('content_chunks')
    AND am.amname = 'hnsw'
    AND i.indexprs IS NOT NULL
    AND i.indisvalid = true
    AND i.indisready = true
  ORDER BY c.relname
`;

/** Only accept unconditional or `embedding IS NOT NULL` partial halfvec indexes for full-corpus Stage-1 search. */
export function isFullCorpusHalfvecWhere(whereClause: string | undefined): boolean {
  if (!whereClause) return true;
  const stripped = whereClause.replace(/^WHERE\s+/i, '').replace(/[()]/g, '').replace(/\s+/g, ' ').trim();
  return /^embedding IS NOT NULL$/i.test(stripped);
}

function isPgTxAbortError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code);
}

async function probeHalfvecDims(
  engine: Pick<BrainEngine, 'executeRaw'> & object,
  db: Pick<BrainEngine, 'executeRaw'> = engine,
): Promise<number | null> {
  const state = stateFor(engine);
  const now = performance.now();
  if (state.catalog && now - state.catalog.at < CATALOG_CACHE_TTL_MS) return state.catalog.dims;
  try {
    const rows = await db.executeRaw<{
      extversion: string | null;
      has_halfvec_type: boolean;
      col_type: string | null;
      col_dims: number | null;
      indexdef: string | null;
    }>(HALFVEC_CAPABILITY_SQL);
    const row = rows[0];
    const colDims = Number(row?.col_dims);
    let dims: number | null = null;
    if (
      row
      && supportsHalfvec(row.extversion ?? undefined)
      && row.has_halfvec_type === true
      && row.col_type === 'vector'
      && Number.isInteger(colDims)
      && colDims >= 1
      && colDims <= PGVECTOR_HNSW_HALFVEC_MAX_DIMS
    ) {
      const matched = rows.some(r => {
        const parsed = typeof r.indexdef === 'string' ? parseHalfvecChunkIndexDef(r.indexdef) : null;
        return !!parsed && parsed.dims === colDims && isFullCorpusHalfvecWhere(parsed.whereClause);
      });
      if (matched) dims = colDims;
    }
    state.catalog = { at: now, dims };
    return dims;
  } catch (err) { // silent-read-ok: catalog probe fails open to canonical fp32 search on restricted/old servers; rethrows inside a bounded tx so 57014 never becomes 25P02
    rethrowCapabilityRefusal(err);
    state.catalog = undefined;
    if (db !== engine && isPgTxAbortError(err)) throw err;
    return null;
  }
}

async function readDbHalfvecConfig(
  engine: Pick<BrainEngine, 'executeRaw'> & object,
  db: Pick<BrainEngine, 'executeRaw'> = engine,
): Promise<{ enabled: boolean }> {
  const state = stateFor(engine);
  const now = performance.now();
  if (state.dbConfig && now - state.dbConfig.at < CATALOG_CACHE_TTL_MS) {
    return { enabled: state.dbConfig.enabled };
  }
  try {
    const rows = await db.executeRaw<{ key: string; value: string }>(
      `SELECT key, value FROM config WHERE key = $1`,
      [VECTOR_HALFVEC_INDEX_KEY],
    );
    const enabled = parseVectorHalfvecFlag(rows[0]?.value) ?? VECTOR_HALFVEC_INDEX_DEFAULT;
    state.dbConfig = { at: now, enabled };
    return { enabled };
  } catch (err) { // silent-read-ok: fail closed on DB config read error so an explicit opt-out is never bypassed; rethrows SQLSTATE inside a bounded tx
    rethrowCapabilityRefusal(err);
    state.dbConfig = undefined;
    if (db !== engine && isPgTxAbortError(err)) throw err;
    return { enabled: false };
  }
}

function resolveStaticHalfvecDecision(
  engine: Pick<BrainEngine, 'kind'> & object,
  opts?: Pick<SearchOpts, 'embeddingColumn' | 'vectorHalfvecIndex'>,
  env?: NodeJS.ProcessEnv,
): 'disabled' | 'enabled' | 'check_db' {
  if (!isPostgresEngineKind(engine.kind)) return 'disabled';
  const col = normalizeEngineColumn(opts?.embeddingColumn);
  if (col.name !== 'embedding' || col.type !== 'vector') return 'disabled';
  if (opts?.vectorHalfvecIndex === false) return 'disabled';
  if (opts?.vectorHalfvecIndex === true) return 'enabled';
  const envSetting = readVectorHalfvecIndex(null, env);
  if (envSetting.via === 'env') return envSetting.enabled ? 'enabled' : 'disabled';
  const published = MERGED_CONFIG_BY_ENGINE.get(engineKey(engine));
  const pubFlag = parseVectorHalfvecFlag(published?.search?.vector_halfvec_index);
  if (pubFlag !== undefined) return pubFlag ? 'enabled' : 'disabled';
  if (published !== undefined) return VECTOR_HALFVEC_INDEX_DEFAULT ? 'enabled' : 'disabled';
  return 'check_db';
}

/**
 * Resolve whether this Postgres `searchVector` / `explainVectorSearch` call
 * should use Stage-1 halfvec expression HNSW.
 *
 * Precedence:
 *   1. Explicit opt-out (`opts.vectorHalfvecIndex === false`, env `0/false`,
 *      or published/DB config `false`) → ZERO catalog probes, canonical fp32.
 *   2. Engine must be Postgres and target column `content_chunks.embedding vector`.
 *   3. Catalog must confirm pgvector >= 0.7 + `halfvec` type + valid, ready,
 *      dim-matched, full-corpus expression HNSW index; otherwise falls back to fp32.
 *
 * Pass `extra.db` (the active attempt transaction's SQL runner) so the catalog
 * probe runs inside the attempt's bounded `SET LOCAL statement_timeout` transaction.
 */
export async function resolvePostgresHalfvecStage1(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'> & object,
  opts?: Pick<SearchOpts, 'embeddingColumn' | 'vectorHalfvecIndex'>,
  extra?: { env?: NodeJS.ProcessEnv; inTransaction?: boolean; db?: Pick<BrainEngine, 'executeRaw'> },
): Promise<HalfvecStage1Plan | undefined> {
  const decision = resolveStaticHalfvecDecision(engine, opts, extra?.env);
  if (decision === 'disabled') return undefined;
  const queryDb = extra?.db ?? engine;

  if (decision === 'check_db') {
    if (extra?.inTransaction) {
      const state = stateFor(engine);
      if (!state.dbConfig || state.dbConfig.enabled === false) return undefined;
      const cached = state.catalog;
      if (!cached || cached.dims === null) return undefined;
      return { dims: cached.dims };
    }
    const dbCfg = await readDbHalfvecConfig(engine, queryDb);
    if (!dbCfg.enabled) return undefined;
  }

  if (extra?.inTransaction) {
    const cached = stateFor(engine).catalog;
    if (!cached || cached.dims === null) return undefined;
    return { dims: cached.dims };
  }

  const dims = await probeHalfvecDims(engine, queryDb);
  if (dims === null) return undefined;
  return { dims };
}

/** Cache vector search statement forms keyed by (chunkManifest, halfvecStage1.dims). Pass `null` to explicitly override `initialHalfvec` back to fp32; omit for shape-level default. */
export function halfvecStatementForms(
  initialHalfvec: HalfvecStage1Plan | undefined,
  build: (chunkManifest: boolean, halfvecStage1?: HalfvecStage1Plan) => VectorSearchStatement,
): (chunkManifest: boolean, halfvecStage1?: HalfvecStage1Plan | null) => VectorSearchStatement {
  const forms = new Map<string, VectorSearchStatement>();
  return (chunkManifest, halfvecStage1) => {
    const resolved = halfvecStage1 === undefined ? initialHalfvec : (halfvecStage1 ?? undefined);
    const key = `${chunkManifest ? 1 : 0}:${resolved?.dims ?? ''}`;
    let stmt = forms.get(key);
    if (!stmt) forms.set(key, stmt = build(chunkManifest, resolved));
    return stmt;
  };
}

/**
 * Resolve initial shape-level halfvec state before opening a search attempt without
 * ever running an unbounded SQL query outside a transaction.
 * For <=2,000d columns (or cached/in-transaction reads), returns synchronously from
 * cache so the first live probe runs inside `runVectorAttempt`'s bounded transaction.
 * Only cold >2,000d queries (where halfvec determines whether an HNSW index exists at
 * all) run a bounded transaction probe up front so `shape.indexed` / `indexWalkSql` match.
 */
export async function resolveInitialHalfvecStage1(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'> & object,
  embeddingDims: number,
  opts: Pick<SearchOpts, 'embeddingColumn' | 'vectorHalfvecIndex'> | undefined,
  inTransaction: boolean,
  boundedDb: Pick<BrainEngine, 'executeRaw'>,
): Promise<HalfvecStage1Plan | undefined> {
  const decision = resolveStaticHalfvecDecision(engine, opts);
  if (decision === 'disabled') return undefined;
  const state = stateFor(engine);
  const now = performance.now();
  const dbReady = decision === 'enabled' || (!!state.dbConfig && now - state.dbConfig.at < CATALOG_CACHE_TTL_MS);
  const catReady = !!state.catalog && now - state.catalog.at < CATALOG_CACHE_TTL_MS;
  if (dbReady && catReady) {
    if (decision === 'check_db' && state.dbConfig?.enabled === false) return undefined;
    return state.catalog!.dims !== null ? { dims: state.catalog!.dims } : undefined;
  }
  if (inTransaction) {
    if (decision === 'check_db' && (!state.dbConfig || state.dbConfig.enabled === false)) return undefined;
    return state.catalog && state.catalog.dims !== null ? { dims: state.catalog.dims } : undefined;
  }
  if (embeddingDims <= PGVECTOR_HNSW_VECTOR_MAX_DIMS) return undefined;
  try {
    return await resolvePostgresHalfvecStage1(engine, opts, { db: boundedDb, inTransaction: false });
  } catch (err) { // silent-read-ok: bounded >2000d probe timeout falls through to the main bounded attempt
    rethrowCapabilityRefusal(err);
    return undefined;
  }
}
