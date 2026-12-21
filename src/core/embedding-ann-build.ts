/**
 * #5088: deferred ANN (HNSW) index build for `gbrain migrate embeddings`.
 *
 * The schema transition drops `content_chunks.embedding` and used to recreate
 * its HNSW indexes before the bulk re-embed, so every vector write inserted
 * into a live HNSW graph (measured 4x slower on PGLite; the reporter's PGLite
 * run stalled). The transition now restores only the non-ANN dependent
 * indexes (the stale drain needs them) and records the HNSW definitions in
 * the migration marker (`deferred_ann_indexes`). This phase builds them after
 * the drain and before the marker clears, one at a time, removing each from
 * the marker once it is valid, so a killed run resumes where it stopped.
 *
 * The worklist covers every text-embedding column the transition rebuilds
 * (`content_chunks` plus the dim-pinned tables). Postgres builds with CREATE
 * INDEX CONCURRENTLY on a reserved connection (writes continue) and drops an
 * INVALID remnant of an interrupted build first; PGLite builds plainly. The
 * per-type cap policy (vector 2,000, halfvec 4,000 dimensions) is applied
 * again at build time.
 */
import type { BrainEngine } from './engine.ts';
import type { EngineKind } from './sql-engine-kind.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import {
  HALFVEC_CHUNK_INDEX_NAME,
  chunkEmbeddingIndexSql,
  halfvecChunkIndexSql,
  hnswIndexExpected,
  isPostgresEngineKind,
  parseHalfvecChunkIndexDef,
  supportsHalfvec,
  withHnswBuildMemory,
} from './vector-index.ts';
import { invalidateHalfvecCatalogCache } from './search/vector-halfvec-index.ts';

export type DeferredAnnRecipe = 'column' | 'chunks_embedding_halfvec';

export interface DeferredAnnIndex {
  name: string;
  def: string;
  recipe?: DeferredAnnRecipe;
  dims?: number;
}

export const ANN_BUILD_MESSAGE = 'building vector index after re-embed (search runs unindexed until done)';

const HNSW_TARGET = / ON (?:ONLY )?(?:public\.)?([a-z_][a-z0-9_]*) USING hnsw \(([a-z_][a-z0-9_]*) /;

/** Resolve the owning (table, column) of a valid column or typed halfvec expression HNSW index definition. */
export function deferredAnnHnswTarget(def: string): { table: string; column: string } | null {
  const m = HNSW_TARGET.exec(def);
  if (m) return { table: m[1]!, column: m[2]! };
  const hv = parseHalfvecChunkIndexDef(def);
  return hv ? { table: hv.table, column: hv.column } : null;
}
const ANN_DEF = /^CREATE INDEX (?:IF NOT EXISTS )?([a-z_][a-z0-9_]{0,62}) ON (?:public\.)?([a-z_][a-z0-9_]*) USING hnsw \(embedding (?:vector|halfvec)_(?:cosine|l2|ip)_ops\)(?: WITH \([a-z_]+ ?= ?'?[0-9]+'?(?:, ?[a-z_]+ ?= ?'?[0-9]+'?)*\))?(?: WHERE [A-Za-z0-9_ ().,:<>=!'-]+)?$/;

/**
 * Only HNSW definitions over the `embedding` column of the given tables — or
 * the strictly typed `chunks_embedding_halfvec` expression recipe on
 * `content_chunks` — are accepted: the marker lives in the config table, so a
 * planted row must never become arbitrary DDL. Whitespace is normalized and
 * halfvec recipes are re-emitted canonically from their parsed structure.
 */
export function parseDeferredAnnIndexes(raw: unknown, tables: readonly string[] = ['content_chunks']): DeferredAnnIndex[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry): DeferredAnnIndex[] => {
    if (!entry || typeof entry.name !== 'string' || typeof entry.def !== 'string' || entry.def.includes(';')) return [];
    const def = entry.def.replace(/\s+/g, ' ').trim();
    const rawRecipe = (entry as { recipe?: unknown }).recipe;
    const rawDims = (entry as { dims?: unknown }).dims;
    const match = ANN_DEF.exec(def);
    if (match && match[1] === entry.name && tables.includes(match[2]!)) {
      if (rawRecipe !== undefined && rawRecipe !== 'column') return [];
      if (rawDims !== undefined) return [];
      return [{ name: entry.name, def }];
    }
    if (tables.includes('content_chunks')) {
      if (rawRecipe !== undefined && rawRecipe !== 'chunks_embedding_halfvec') return [];
      const parsedHv = parseHalfvecChunkIndexDef(def);
      if (parsedHv && parsedHv.name === entry.name) {
        if (rawDims !== undefined && rawDims !== parsedHv.dims) return [];
        const canonicalDef = halfvecChunkIndexSql(parsedHv.dims, {
          name: parsedHv.name,
          withClause: parsedHv.withClause,
          whereClause: parsedHv.whereClause,
        });
        return [{ name: parsedHv.name, def: canonicalDef, recipe: 'chunks_embedding_halfvec', dims: parsedHv.dims }];
      }
    }
    return [];
  });
}

/** The canonical chunk ANN index definition, in pg_get_indexdef form. */
export function canonicalChunkAnnIndex(): DeferredAnnIndex {
  return { name: 'idx_chunks_embedding', def: chunkEmbeddingIndexSql(1).replace(/;\s*$/, '') };
}

/** Typed deferred-ANN entry for the opt-in Postgres halfvec expression HNSW index. */
export function halfvecChunkAnnIndex(
  dims: number,
  opts: { name?: string; withClause?: string; whereClause?: string } = {},
): DeferredAnnIndex {
  const name = opts.name ?? HALFVEC_CHUNK_INDEX_NAME;
  return {
    name,
    def: halfvecChunkIndexSql(dims, { name, withClause: opts.withClause, whereClause: opts.whereClause }),
    recipe: 'chunks_embedding_halfvec',
    dims,
  };
}

export function mergeDeferredAnnIndexes(a: DeferredAnnIndex[], b: DeferredAnnIndex[]): DeferredAnnIndex[] {
  const byName = new Map<string, DeferredAnnIndex>();
  for (const entry of [...a, ...b]) byName.set(entry.name, entry);
  return [...byName.values()];
}

/** null = absent; otherwise whether the index is valid (an interrupted CONCURRENTLY build leaves it invalid). */
export async function annIndexValidity(engine: Pick<BrainEngine, 'executeRaw'>, name: string): Promise<boolean | null> {
  const rows = await engine.executeRaw<{ valid: boolean }>(
    `SELECT i.indisvalid AS valid FROM pg_class c JOIN pg_index i ON i.indexrelid = c.oid
      WHERE c.relname = $1 AND c.relkind = 'i'`, [name]);
  return rows.length ? rows[0]!.valid === true : null;
}

export interface AnnBuildResult { built: string[]; already_valid: string[]; skipped_over_cap: string[]; skipped_unsupported?: string[] }

/**
 * Partition content_chunks dependent indexes captured via pg_depend before DROP COLUMN embedding:
 * non-HNSW dependents replay immediately; HNSW dependents (including typed halfvec expression
 * recipes rewritten to targetDim) defer until after the re-embed drain.
 */
export function partitionDependentChunkAnnIndexes(
  engineKind: EngineKind,
  targetDim: number,
  dependentIndexes: readonly { name: string; def: string }[],
  allowedTables: readonly string[],
): { deferred: DeferredAnnIndex[]; replayNow: string[] } {
  let hasFp32Dependent = false;
  const halfvecDeferred: DeferredAnnIndex[] = [];
  const extraColumnAnn: DeferredAnnIndex[] = [];
  const replayNow: string[] = [];
  const isPg = isPostgresEngineKind(engineKind);
  for (const idx of dependentIndexes) {
    if (idx.name === 'idx_chunks_embedding') { hasFp32Dependent = true; continue; }
    if (/USING hnsw/i.test(idx.def)) {
      const parsedHv = parseHalfvecChunkIndexDef(idx.def);
      if (parsedHv) {
        if (isPg && hnswIndexExpected('halfvec', targetDim)) {
          halfvecDeferred.push(halfvecChunkAnnIndex(targetDim, {
            name: parsedHv.name,
            withClause: parsedHv.withClause,
            whereClause: parsedHv.whereClause,
          }));
        }
        continue;
      }
      hasFp32Dependent = true;
      if (hnswIndexExpected('vector', targetDim)) extraColumnAnn.push(...parseDeferredAnnIndexes([idx], allowedTables));
      continue;
    }
    replayNow.push(idx.def);
  }
  const skipCanonicalFp32 = isPg && halfvecDeferred.length > 0 && !hasFp32Dependent;
  const deferred: DeferredAnnIndex[] = [
    ...(!skipCanonicalFp32 && hnswIndexExpected('vector', targetDim) ? [canonicalChunkAnnIndex()] : []),
    ...extraColumnAnn,
    ...halfvecDeferred,
  ];
  return { deferred, replayNow };
}

async function postgresSupportsHalfvec(engine: Pick<BrainEngine, 'executeRaw'>): Promise<boolean> {
  try {
    const [row] = await engine.executeRaw<{ extversion: string | null; has_type: boolean }>(
      `SELECT (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS extversion,
              EXISTS (SELECT 1 FROM pg_type WHERE typname = 'halfvec') AS has_type`,
    );
    return Boolean(row && supportsHalfvec(row.extversion ?? undefined) && row.has_type === true);
  } catch (err) { // silent-read-ok: pgvector extension/type probe fails closed to unsupported on older/non-pgvector installs
    rethrowCapabilityRefusal(err);
    return false;
  }
}

/**
 * Build every pending ANN index recorded in the marker. `readPending` and
 * `writePending` keep this module independent of the marker's full shape.
 */
export async function buildDeferredAnnIndexes(
  engine: BrainEngine,
  io: {
    targetDims: number;
    readPending: () => Promise<DeferredAnnIndex[]>;
    writePending: (pending: DeferredAnnIndex[]) => Promise<void>;
    assertOwned?: () => Promise<void>;
    log?: (line: string) => void;
    monitorIntervalMs?: number;
  },
): Promise<AnnBuildResult> {
  const log = io.log ?? ((line: string) => process.stderr.write(line + '\n'));
  const result: AnnBuildResult = { built: [], already_valid: [], skipped_over_cap: [] };
  let pending = await io.readPending();
  const total = pending.length;
  let index = 0;
  while (pending.length > 0) {
    const next = pending[0]!;
    index++;
    await io.assertOwned?.();
    const parsedHv = parseHalfvecChunkIndexDef(next.def);
    const validity = await annIndexValidity(engine, next.name);
    if (!hnswIndexExpected(parsedHv || /halfvec_/.test(next.def) ? 'halfvec' : 'vector', io.targetDims)) {
      result.skipped_over_cap.push(next.name);
    } else if (parsedHv && (!isPostgresEngineKind(engine.kind) || !(await postgresSupportsHalfvec(engine)))) {
      (result.skipped_unsupported ??= []).push(next.name);
    } else if (validity === true) {
      result.already_valid.push(next.name);
    } else {
      log(`[migrate] ${ANN_BUILD_MESSAGE}: ${next.name} (${index}/${total})`);
      const started = Date.now();
      const buildSql = parsedHv
        ? halfvecChunkIndexSql(io.targetDims, {
            concurrently: true,
            ifNotExists: true,
            name: parsedHv.name,
            withClause: parsedHv.withClause,
            whereClause: parsedHv.whereClause,
          })
        : next.def.replace(/^CREATE INDEX (?:IF NOT EXISTS )?/, 'CREATE INDEX CONCURRENTLY IF NOT EXISTS ');
      if (engine.kind === 'postgres') {
        await engine.withReservedConnection(async conn => {
          if (validity === false) await conn.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${next.name}`);
          // CONCURRENTLY cannot run in a transaction, so SET LOCAL is unavailable: lift the session timeout on this reserved backend and restore it below.
          await conn.executeRaw('SET statement_timeout = 0');
          const build = conn.executeRaw(buildSql);
          const timer = setInterval(() => {
            void engine.executeRaw<{ blocks_done: number; blocks_total: number; phase: string }>(
              `SELECT p.blocks_done, p.blocks_total, p.phase FROM pg_stat_progress_create_index p
                 JOIN pg_class c ON c.oid = p.relid WHERE c.relname = 'content_chunks' LIMIT 1`)
              .then(rows => {
                const row = rows[0];
                const pct = row && Number(row.blocks_total) > 0 ? ` ${Math.round(100 * Number(row.blocks_done) / Number(row.blocks_total))}%` : '';
                log(`[migrate] building ${next.name}: ${Math.round((Date.now() - started) / 1000)}s${row ? ` (${row.phase}${pct})` : ''}`);
              })
              .catch(() => {});
          }, io.monitorIntervalMs ?? 30_000);
          try { await build; } finally { clearInterval(timer); await conn.executeRaw('RESET statement_timeout').catch(() => {}); }
        });
      } else {
        if (validity === false) await engine.executeRaw(`DROP INDEX IF EXISTS ${next.name}`);
        const create = () => engine.executeRaw(next.def.replace(/^CREATE INDEX (?:IF NOT EXISTS )?/, 'CREATE INDEX IF NOT EXISTS '));
        // Graduation also defers non-HNSW indexes through here; only an HNSW build is sized.
        const hnsw = deferredAnnHnswTarget(next.def);
        await (hnsw ? withHnswBuildMemory(engine, hnsw.table, hnsw.column, create) : create());
      }
      if (await annIndexValidity(engine, next.name) !== true) {
        throw new Error(`vector index ${next.name} is not valid after its build; rerun the migration to rebuild it`);
      }
      if (parsedHv) invalidateHalfvecCatalogCache(engine);
      log(`[migrate] vector index ${next.name} ready (${Math.round((Date.now() - started) / 1000)}s)`);
      result.built.push(next.name);
    }
    pending = pending.slice(1);
    await io.writePending(pending);
  }
  return result;
}
