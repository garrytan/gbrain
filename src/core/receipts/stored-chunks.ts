/**
 * What a page's stored chunks show: whether they are the ones gbrain would build from the page now, and whether their
 * vectors are the ones the current settings ask for. Neither follows from the page's own records. A change that leaves
 * the text alone, such as a fact's trust tier, queues a rebuild, and that queue row can be gone before the rebuild ran.
 * A chunk's model label and embed time describe the last vector written to any column, and a dump restores no trace of a
 * dropped column. So the text is built again and compared, and a vector counts by the embedding input recorded with it,
 * which names its column, model, dimensions, wrapping and text.
 */
import { basename } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { healOversizedChunks } from '../embed-oversize-heal.ts';
import { resolveMaxChunkTokens } from '../embedding-input-limit.ts';
import { acceptedEmbeddingInputHashes, isContextualMode, synopsisBodyHash, type EmbeddingInputContext } from '../embedding-input-hash.ts';
import { readStoredChunksSql, type StoredPageChunks } from '../engine-sql/revision-receipt.ts';
import { isSegmentedPage, pageBodyBytes } from '../page-body/page-shape.ts';
import { pageSnapshotKey } from '../page-snapshot-batch.ts';
import { preparePageProjection } from '../page-state/projections.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { normalizeEngineColumn } from '../search/embedding-column.ts';

const PAGE_BATCH = 100;

export interface StoredChunksCheck {
  /** `unchecked`: gbrain has no way here to build the page's chunks again, as for a page stored in segments or words read from a picture. */
  text: 'current' | 'stale' | 'unchecked';
  /** Every chunk records an embedding input the page would produce now for the built-in column. Only ever true for current text. */
  vectorsProven: boolean;
}

type ChunkText = Pick<StoredPageChunks['chunks'][number], 'chunk_text' | 'chunk_source'>;

const sameText = (stored: readonly ChunkText[], built: readonly ChunkText[]): boolean =>
  stored.length === built.length && stored.every((chunk, i) => chunk.chunk_text === built[i]!.chunk_text && chunk.chunk_source === built[i]!.chunk_source);

async function checkText(engine: BrainEngine, { page }: PageSnapshot, stored: StoredPageChunks): Promise<StoredChunksCheck['text']> {
  if (isSegmentedPage(page)) return 'unchecked';
  if (stored.page_kind === 'image') {
    // An image is found by its file name, unless words were read from the picture.
    if (pageBodyBytes(page) > 0) return 'unchecked';
    const text = sanitizeRemoteBody(basename(page.source_path ?? page.title));
    return sameText(stored.chunks, [{ chunk_text: text, chunk_source: 'image_asset' }]) ? 'current' : 'stale';
  }
  if (stored.page_kind === 'code' && typeof page.frontmatter.file !== 'string' && !page.source_path) return 'unchecked';
  const maxChunkTokens = resolveMaxChunkTokens();
  const fenceOverlay = stored.page_kind === 'markdown' ? await loadFenceChunkOverlay(engine, { ...page, sourceId: page.source_id }) : undefined;
  const { chunks } = await preparePageProjection({ snapshot: { page }, pageKind: stored.page_kind, maxChunkTokens, fenceOverlay });
  // Embedding splits a chunk that is still too long for the model.
  return sameText(stored.chunks, chunks) || sameText(stored.chunks, healOversizedChunks(chunks as Parameters<typeof healOversizedChunks>[0], maxChunkTokens).chunks) ? 'current' : 'stale';
}

/** A page embedded without a title prefix never counts: gbrain also records that input for a vector it only assumes is current. */
function vectorsProven(page: StoredPageChunks, model: string): boolean {
  if (!isContextualMode(page.mode) || page.chunks.length === 0) return false;
  const { name: column, dimensions } = normalizeEngineColumn(undefined);
  const context: EmbeddingInputContext = { column, model, dimensions, title: page.title, corpusGeneration: page.corpus_generation, bodyHash: synopsisBodyHash(page.chunks) };
  const mode = page.mode;
  return page.chunks.every((chunk) => chunk.embedding_input_hash !== null && acceptedEmbeddingInputHashes(context, mode, chunk).includes(chunk.embedding_input_hash));
}

/** Checks the stored chunks of a source's live `pages`; one that has none is left out. `model` is null when vectors are not asked about. */
export async function checkStoredChunks(engine: BrainEngine, sourceId: string, pages: Array<{ id: number; slug: string }>, model: string | null): Promise<Map<number, StoredChunksCheck>> {
  const checked = new Map<number, StoredChunksCheck>();
  for (let i = 0; i < pages.length; ) {
    const batch = pages.slice(i, i + PAGE_BATCH);
    const { snapshots, covered } = await engine.readPageSnapshotsBatch(batch.map(({ slug }) => ({ slug, sourceId })), { absentIsNull: true });
    const read = batch.slice(0, covered);
    i += covered;
    const stored = await readStoredChunksSql(engine, read.map(({ id }) => id));
    for (const { id, slug } of read) {
      const page = stored.get(id);
      const snapshot = snapshots.get(pageSnapshotKey(sourceId, slug));
      if (!page) continue;
      const text = snapshot ? await checkText(engine, snapshot, page) : 'unchecked';
      checked.set(id, { text, vectorsProven: text === 'current' && model !== null && vectorsProven(page, model) });
    }
  }
  return checked;
}
