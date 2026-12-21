/**
 * Opt-in Postgres halfvec expression HNSW Stage-1 candidate selection
 * (HALFVEC-289839). Default OFF: zero behavior, SQL, plan, or catalog overhead
 * unless explicitly enabled via `GBRAIN_VECTOR_HALFVEC_INDEX` (wins when set)
 * or `search.vector_halfvec_index`.
 *
 * Canonical storage (`content_chunks.embedding vector(N)`) is untouched. When
 * enabled AND the live Postgres catalog confirms pgvector >= 0.7 with the
 * `halfvec` type and a valid, ready expression HNSW index matching the column
 * width, Stage 1 walks `(embedding::halfvec(D)) <=> $1::halfvec(D)` and Stage 2
 * computes exact `fp32` cosine (`embedding <=> $1::vector`) for at most
 * `search.vector_halfvec_rerank_limit` (default 100, range 20..500) surviving
 * candidates to keep cold TOAST decompression bounded.
 *
 * Any unsupported environment (PGLite, pgvector < 0.7, missing/INVALID/
 * dimension-mismatched index) falls back silently to canonical `fp32` search.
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
export const VECTOR_HALFVEC_RERANK_LIMIT_ENV = 'GBRAIN_VECTOR_HALFVEC_RERANK_LIMIT';
export const VECTOR_HALFVEC_RERANK_LIMIT_KEY = 'search.vector_halfvec_rerank_limit';
export const VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT = 100;
export const VECTOR_HALFVEC_RERANK_LIMIT_MIN = 20;
export const VECTOR_HALFVEC_RERANK_LIMIT_MAX = 500;

const CATALOG_CACHE_TTL_MS = 60_000;

export interface VectorHalfvecIndexSetting {
  enabled: boolean;
  via: 'env' | 'config' | null;
}

export interface VectorHalfvecRerankLimitSetting {
  limit: number;
  via: 'env' | 'config' | null;
}

export interface HalfvecStage1Plan {
  dims: number;
  rerankLimit: number;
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

export function parseVectorHalfvecRerankLimit(value: unknown): number | undefined {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    n = Number(trimmed);
  } else {
    return undefined;
  }
  if (!Number.isInteger(n) || n < VECTOR_HALFVEC_RERANK_LIMIT_MIN || n > VECTOR_HALFVEC_RERANK_LIMIT_MAX) {
    return undefined;
  }
  return n;
}

export function readVectorHalfvecIndex(
  cfg: Pick<GBrainConfig, 'search'> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): VectorHalfvecIndexSetting {
  const fromEnv = parseVectorHalfvecFlag(env[VECTOR_HALFVEC_INDEX_ENV]);
  if (fromEnv !== undefined) return { enabled: fromEnv, via: 'env' };
  const fromConfig = parseVectorHalfvecFlag(cfg?.search?.vector_halfvec_index);
  if (fromConfig !== undefined) return { enabled: fromConfig, via: 'config' };
  return { enabled: false, via: null };
}

export function readVectorHalfvecRerankLimit(
  cfg: Pick<GBrainConfig, 'search'> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): VectorHalfvecRerankLimitSetting {
  const fromEnv = parseVectorHalfvecRerankLimit(env[VECTOR_HALFVEC_RERANK_LIMIT_ENV]);
  if (fromEnv !== undefined) return { limit: fromEnv, via: 'env' };
  const fromConfig = parseVectorHalfvecRerankLimit(cfg?.search?.vector_halfvec_rerank_limit);
  if (fromConfig !== undefined) return { limit: fromConfig, via: 'config' };
  return { limit: VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT, via: null };
}

export function vectorHalfvecIndexValueProblem(value: string): string | null {
  return parseVectorHalfvecFlag(value) === undefined
    ? `${VECTOR_HALFVEC_INDEX_KEY} must be true or false (got '${value}'). Nothing was written.`
    : null;
}

export function vectorHalfvecRerankLimitValueProblem(value: string): string | null {
  return parseVectorHalfvecRerankLimit(value) === undefined
    ? `${VECTOR_HALFVEC_RERANK_LIMIT_KEY} must be an integer between ${VECTOR_HALFVEC_RERANK_LIMIT_MIN} and ${VECTOR_HALFVEC_RERANK_LIMIT_MAX} (got '${value}'). Nothing was written.`
    : null;
}

interface EngineHalfvecState {
  resolvedIndex?: boolean;
  resolvedRerank?: number;
  catalog?: { at: number; dims: number | null };
  dbConfig?: { at: number; enabled: boolean; rerankLimit: number };
}

let engineState = new WeakMap<object, EngineHalfvecState>();
let loggedEnabled = false;

function stateFor(engine: object): EngineHalfvecState {
  const key = engineKey(engine);
  let state = engineState.get(key);
  if (!state) {
    state = {};
    engineState.set(key, state);
  }
  return state;
}

export function resolveVectorHalfvecIndex(
  engine: object,
  cfg: Pick<GBrainConfig, 'search'> | null | undefined,
): boolean {
  const state = stateFor(engine);
  if (state.resolvedIndex !== undefined) return state.resolvedIndex;
  const setting = readVectorHalfvecIndex(cfg);
  state.resolvedIndex = setting.enabled;
  if (setting.enabled && !loggedEnabled) {
    loggedEnabled = true;
    console.error(
      `[gbrain] vector search halfvec expression HNSW opt-in enabled (${setting.via === 'env' ? VECTOR_HALFVEC_INDEX_ENV : VECTOR_HALFVEC_INDEX_KEY}); uses valid halfvec index when present with bounded fp32 reranking.`,
    );
  }
  return setting.enabled;
}

export function resolveVectorHalfvecRerankLimit(
  engine: object,
  cfg: Pick<GBrainConfig, 'search'> | null | undefined,
): number {
  const state = stateFor(engine);
  if (state.resolvedRerank !== undefined) return state.resolvedRerank;
  const setting = readVectorHalfvecRerankLimit(cfg);
  state.resolvedRerank = setting.limit;
  return setting.limit;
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
    COALESCE(
      (SELECT array_agg(pg_get_indexdef(i.indexrelid) ORDER BY c.relname)
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
         JOIN pg_am am ON am.oid = c.relam
        WHERE i.indrelid = to_regclass('content_chunks')
          AND am.amname = 'hnsw'
          AND i.indisvalid = true
          AND i.indisready = true),
      ARRAY[]::text[]
    ) AS valid_hnsw_defs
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
    const [row] = await engine.executeRaw<{
      extversion: string | null;
      has_halfvec_type: boolean;
      col_type: string | null;
      col_dims: number | null;
      valid_hnsw_defs: string[] | null;
    }>(HALFVEC_CAPABILITY_SQL);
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
      && Array.isArray(row.valid_hnsw_defs)
    ) {
      const matched = row.valid_hnsw_defs.some(def => {
        const parsed = parseHalfvecChunkIndexDef(def);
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
): Promise<{ enabled: boolean; rerankLimit: number }> {
  const state = stateFor(engine);
  const now = performance.now();
  if (state.dbConfig && now - state.dbConfig.at < CATALOG_CACHE_TTL_MS) {
    return { enabled: state.dbConfig.enabled, rerankLimit: state.dbConfig.rerankLimit };
  }
  try {
    const rows = await engine.executeRaw<{ key: string; value: string }>(
      `SELECT key, value FROM config WHERE key = ANY($1::text[])`,
      [[VECTOR_HALFVEC_INDEX_KEY, VECTOR_HALFVEC_RERANK_LIMIT_KEY]],
    );
    const map = new Map(rows.map(r => [r.key, r.value]));
    const enabled = parseVectorHalfvecFlag(map.get(VECTOR_HALFVEC_INDEX_KEY)) ?? false;
    const rerankLimit = parseVectorHalfvecRerankLimit(map.get(VECTOR_HALFVEC_RERANK_LIMIT_KEY)) ?? VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT;
    state.dbConfig = { at: now, enabled, rerankLimit };
    return { enabled, rerankLimit };
  } catch (err) { // silent-read-ok: opt-in DB knob read falls back to default OFF when config table is unreadable
    rethrowCapabilityRefusal(err);
    return { enabled: false, rerankLimit: VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT };
  }
}

/**
 * Resolves whether a Postgres `searchVector` / `explainVectorSearch` call should
 * use the opt-in Stage-1 halfvec expression HNSW path + bounded fp32 rerank.
 * Fast-exits with zero DB queries whenever opt-in is OFF or a non-`embedding` column is queried.
 */
export async function resolvePostgresHalfvecStage1(
  engine: Pick<BrainEngine, 'kind' | 'executeRaw'> & object,
  opts: SearchOpts | undefined,
  options: { inTransaction?: boolean } = {},
): Promise<HalfvecStage1Plan | undefined> {
  const resolvedCol = normalizeEngineColumn(opts?.embeddingColumn);
  if (!isPostgresEngineKind(engine.kind) || resolvedCol.name !== 'embedding' || resolvedCol.type !== 'vector') {
    return undefined;
  }
  const mergedCfg = MERGED_CONFIG_BY_ENGINE.get(engineKey(engine));
  let enabled: boolean;
  let dbCfg: { enabled: boolean; rerankLimit: number } | undefined;
  if (opts?.vectorHalfvecIndex !== undefined) {
    enabled = opts.vectorHalfvecIndex === true;
  } else {
    const fromEnvOrMerged = readVectorHalfvecIndex(mergedCfg);
    if (fromEnvOrMerged.via !== null) {
      enabled = fromEnvOrMerged.enabled;
    } else if (mergedCfg !== undefined || options.inTransaction) {
      // connectEngine already merged DB config into MERGED_CONFIG_BY_ENGINE;
      // absence there means the knob is unset (default OFF), zero DB round-trip.
      enabled = false;
    } else {
      dbCfg = await readDbHalfvecConfig(engine);
      enabled = dbCfg.enabled;
    }
  }
  if (!enabled) return undefined;

  const dims = options.inTransaction
    ? (engineState.get(engineKey(engine))?.catalog?.dims ?? null)
    : await probeHalfvecDims(engine);
  if (dims === null) return undefined;

  const explicitRerank = parseVectorHalfvecRerankLimit(opts?.vectorHalfvecRerankLimit);
  if (explicitRerank !== undefined) return { dims, rerankLimit: explicitRerank };
  const fromEnvOrMergedLimit = readVectorHalfvecRerankLimit(mergedCfg);
  if (fromEnvOrMergedLimit.via !== null) return { dims, rerankLimit: fromEnvOrMergedLimit.limit };
  if (mergedCfg !== undefined || options.inTransaction) {
    return { dims, rerankLimit: VECTOR_HALFVEC_RERANK_LIMIT_DEFAULT };
  }
  dbCfg ??= await readDbHalfvecConfig(engine);
  return { dims, rerankLimit: dbCfg.rerankLimit };
}

/** Invalidate cached catalog/config probes for an engine after halfvec DDL or config writes. */
export function invalidateHalfvecCatalogCache(engine: object): void {
  engineState.delete(engineKey(engine));
}

/** @internal test seam */
export function _resetVectorHalfvecIndexForTests(): void {
  engineState = new WeakMap();
  loggedEnabled = false;
}
