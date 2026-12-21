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
import {
  PGVECTOR_HNSW_HALFVEC_MAX_DIMS,
  isPostgresEngineKind,
  parseHalfvecChunkIndexDef,
  supportsHalfvec,
} from '../vector-index.ts';

export const VECTOR_HALFVEC_INDEX_ENV = 'GBRAIN_VECTOR_HALFVEC_INDEX';
export const VECTOR_HALFVEC_INDEX_KEY = 'search.vector_halfvec_index';
export const VECTOR_HALFVEC_INDEX_DEFAULT = true;
/** Internal Postgres upgrade state ('pending' | 'ready' | 'deferred_disk' | 'deferred_dsm' | 'retry:N' | 'failed_exhausted' | 'opted_out'). */
export const VECTOR_HALFVEC_STATE_KEY = 'search.vector_halfvec_state';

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

async function probeHalfvecDims(engine: Pick<BrainEngine, 'executeRaw'> & object): Promise<number | null> {
  const state = stateFor(engine);
  const now = performance.now();
  if (state.catalog && now - state.catalog.at < CATALOG_CACHE_TTL_MS) return state.catalog.dims;
  try {
    const rows = await engine.executeRaw<{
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
  } catch (err) { // silent-read-ok: catalog probe fails open to canonical fp32 search on restricted/old servers
    rethrowCapabilityRefusal(err);
    return null;
  }
}

async function readDbHalfvecConfig(
  engine: Pick<BrainEngine, 'executeRaw'> & object,
): Promise<{ enabled: boolean }> {
  const state = stateFor(engine);
  const now = performance.now();
  if (state.dbConfig && now - state.dbConfig.at < CATALOG_CACHE_TTL_MS) {
    return { enabled: state.dbConfig.enabled };
  }
  try {
    const rows = await engine.executeRaw<{ key: string; value: string }>(
      `SELECT key, value FROM config WHERE key = $1`,
      [VECTOR_HALFVEC_INDEX_KEY],
    );
    const enabled = parseVectorHalfvecFlag(rows[0]?.value) ?? VECTOR_HALFVEC_INDEX_DEFAULT;
    state.dbConfig = { at: now, enabled };
    return { enabled };
  } catch (err) { // silent-read-ok: DB knob read falls back to default when config table is unreadable
    rethrowCapabilityRefusal(err);
    return { enabled: VECTOR_HALFVEC_INDEX_DEFAULT };
  }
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
 */
export async function resolvePostgresHalfvecStage1(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'> & object,
  opts?: Pick<SearchOpts, 'embeddingColumn' | 'vectorHalfvecIndex'>,
  extra?: { env?: NodeJS.ProcessEnv; inTransaction?: boolean },
): Promise<HalfvecStage1Plan | undefined> {
  if (!isPostgresEngineKind(engine.kind)) return undefined;
  const col = normalizeEngineColumn(opts?.embeddingColumn);
  if (col.name !== 'embedding' || col.type !== 'vector') return undefined;

  const published = MERGED_CONFIG_BY_ENGINE.get(engineKey(engine));
  const envSetting = readVectorHalfvecIndex(null, extra?.env);
  const envFlag = envSetting.via === 'env' ? envSetting.enabled : undefined;
  const pubFlag = parseVectorHalfvecFlag(published?.search?.vector_halfvec_index);

  let enabled: boolean;
  if (opts?.vectorHalfvecIndex === false) {
    return undefined;
  } else if (opts?.vectorHalfvecIndex === true) {
    enabled = true;
  } else if (envFlag !== undefined) {
    enabled = envFlag;
  } else if (pubFlag !== undefined) {
    enabled = pubFlag;
  } else if (published !== undefined) {
    // MERGED_CONFIG_BY_ENGINE already merged DB config; unset means default ON without a redundant DB query.
    enabled = VECTOR_HALFVEC_INDEX_DEFAULT;
  } else if (extra?.inTransaction) {
    // Inside an active page transaction, never risk aborting the tx with a catalog/config probe.
    // Fail closed unless we have a verified enabled DB config decision (never bypass an opt-out).
    const state = stateFor(engine);
    if (!state.dbConfig || state.dbConfig.enabled === false) return undefined;
    const cached = state.catalog;
    if (!cached || cached.dims === null) return undefined;
    return { dims: cached.dims };
  } else {
    const dbCfg = await readDbHalfvecConfig(engine);
    enabled = dbCfg.enabled;
  }

  if (!enabled) return undefined;

  if (extra?.inTransaction) {
    const cached = stateFor(engine).catalog;
    if (!cached || cached.dims === null) return undefined;
    return { dims: cached.dims };
  }

  const dims = await probeHalfvecDims(engine);
  if (dims === null) return undefined;
  return { dims };
}
