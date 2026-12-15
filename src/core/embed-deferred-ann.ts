/**
 * #11762: a bulk `gbrain embed` on a single-owner brain (PGLite) writes every
 * vector into the live HNSW graph of `idx_chunks_embedding`, and each insert
 * costs more as the graph grows. `gbrain migrate embeddings` already builds the
 * graph once after the vectors land (#5088); this applies the same path to a
 * bulk embed that is about to write more vectors than the index holds (the first
 * embed after an import, or `--all`).
 *
 * The live index definition is recorded in its own marker (EMBED_DEFERRED_ANN_KEY,
 * not the migration marker: no model migration is in flight) and dropped in one
 * transaction; the drain runs with exact vector scans, as during a migration;
 * then `buildDeferredAnnIndexes` builds it, sized by `withHnswBuildMemory`. A run
 * that is aborted or crashes before the build leaves the marker, and the next
 * bulk embed builds the index before it starts.
 *
 * Postgres brains keep the live index: other processes search while the embed
 * runs, and a dropped index would send their searches to exact scans.
 */
import type { BrainEngine } from './engine.ts';
import { lacksRawSql } from './engine-capabilities.ts';
import { buildDeferredAnnIndexes, deferAnnIndex, parseDeferredAnnIndexes, type DeferredAnnIndex } from './embedding-ann-build.ts';

/** Config row holding the chunk ANN index a bulk embed dropped and has not rebuilt yet. */
export const EMBED_DEFERRED_ANN_KEY = 'embed.deferred_ann_indexes';
const CHUNK_ANN_INDEX = 'idx_chunks_embedding';
/** Below this many chunks to embed, live inserts are cheap enough that a rebuild buys nothing. */
export const EMBED_DEFER_MIN_PENDING = 1000;

export interface DeferredAnnOpts {
  dryRun?: boolean;
  /** `--all`: every chunk is re-embedded, so every chunk counts as pending. */
  all?: boolean;
  /** A source-scoped run embeds only that source's stale chunks. */
  sourceId?: string;
  /** An aborted drain leaves the marker for the next run instead of building now. */
  signal?: AbortSignal;
  minPending?: number;
  log?: (line: string) => void;
}

/** Capability check that tolerates partial test engines, like `lacksRawSql`. */
function hasSingleOwner(engine: BrainEngine): boolean {
  const caps = (engine as { capabilities?: { has?: unknown } }).capabilities;
  return typeof caps?.has === 'function' && (caps as ReadonlySet<string>).has('single_owner');
}

async function readPending(engine: BrainEngine): Promise<DeferredAnnIndex[]> {
  const raw = await engine.getConfig(EMBED_DEFERRED_ANN_KEY);
  if (!raw) return [];
  let parsed: unknown = null;
  try { parsed = JSON.parse(raw); } catch (error) { throw new Error(`${EMBED_DEFERRED_ANN_KEY} is not valid JSON; unset it and rebuild ${CHUNK_ANN_INDEX}`, { cause: error }); }
  return parseDeferredAnnIndexes(parsed);
}

async function writePending(engine: BrainEngine, pending: DeferredAnnIndex[]): Promise<void> {
  if (pending.length > 0) await engine.setConfig(EMBED_DEFERRED_ANN_KEY, JSON.stringify(pending));
  else await engine.unsetConfig(EMBED_DEFERRED_ANN_KEY);
}

/** Build the chunk ANN index an earlier bulk embed deferred, if any; returns the indexes built. */
export async function buildDeferredChunkAnnIndex(engine: BrainEngine, log: (line: string) => void): Promise<string[]> {
  if ((await readPending(engine)).length === 0) return [];
  const { getEmbeddingDimensions } = await import('./ai/gateway.ts');
  const result = await buildDeferredAnnIndexes(engine, {
    targetDims: getEmbeddingDimensions(),
    readPending: () => readPending(engine),
    writePending: pending => writePending(engine, pending),
    log: line => log(line.replace(/^\[migrate\]/, '[embed]')),
  });
  return result.built;
}

async function worthDeferring(engine: BrainEngine, opts: DeferredAnnOpts): Promise<boolean> {
  // A brain that searches another embedding column does not read this index on its hot path.
  const column = await engine.getConfig('search_embedding_column');
  if (column && column !== 'embedding') return false;
  const minPending = opts.minPending ?? EMBED_DEFER_MIN_PENDING;
  const pending = opts.all ? null : await engine.countStaleChunks(opts.sourceId ? { sourceId: opts.sourceId } : undefined);
  if (pending !== null && pending < minPending) return false;
  const stats = await engine.getStats();
  return pending === null ? stats.chunk_count >= minPending : pending > stats.embedded_count;
}

/**
 * Run a bulk embed drain, deferring `idx_chunks_embedding` when the brain has a
 * single owner and the drain will write more vectors than the index holds.
 */
export async function withDeferredChunkAnnIndex<T>(engine: BrainEngine, opts: DeferredAnnOpts, drain: () => Promise<T>): Promise<T> {
  if (opts.dryRun || lacksRawSql(engine) || !hasSingleOwner(engine)) return drain();
  const log = opts.log ?? ((line: string) => process.stderr.write(line + '\n'));
  await buildDeferredChunkAnnIndex(engine, log);
  if (!(await worthDeferring(engine, opts))) return drain();
  const deferred = await deferAnnIndex(engine, EMBED_DEFERRED_ANN_KEY, CHUNK_ANN_INDEX);
  if (!deferred) return drain();
  log(`[embed] ${deferred.name} deferred: it is built once the vectors are written (vector search runs unindexed until then)`);
  let out: T;
  try {
    out = await drain();
  } catch (error) {
    if (!opts.signal?.aborted) {
      await buildDeferredChunkAnnIndex(engine, log).catch(buildError =>
        log(`[embed] ${deferred.name} was not rebuilt (${buildError instanceof Error ? buildError.message : String(buildError)}); the next bulk embed builds it`));
    }
    throw error;
  }
  if (!opts.signal?.aborted) await buildDeferredChunkAnnIndex(engine, log);
  return out;
}
