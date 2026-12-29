/**
 * #13556: the facts fences of a segmented page after a row's state changed (its trust tier, a hold) without a new page
 * revision. A segmented page's projection chunks only occurrences that have no chunk rows, so the occurrences whose
 * fences render differently now are re-chunked here, in place: same body generation, occurrence and knowledge revision,
 * the vector of every chunk whose text stands copied, no provider call. Every other occurrence keeps its rows.
 */
import type { BrainEngine } from '../engine.ts';
import { chunkFenceMarker } from '../eligibility/fence-overlay.ts';
import { reuseSegmentChunkVectors } from '../import-chunk-reuse.ts';
import { newFenceChunkBudget } from '../markdown-chunks.ts';
import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import { readEntryState } from './entry-state.ts';
import { stageOccurrenceChunks } from './ingest.ts';
import { PROJECTION_LOCK_HOLD_BYTES } from './limits.ts';
import { planBatch, readRechunkPage, reuseTier } from './rechunk.ts';
import type { StoredRegion } from './segmenter.ts';
import type { ManifestRowInput, SegmentChunkInput } from './types.ts';

/** A row whose entry state another version wrote cannot be chunked again without resegmenting the page; it keeps its chunks. */
const holdsFacts = (row: ManifestRowInput) => (row.protectedRegions as StoredRegion[]).some(region => region.kind === 'facts') && readEntryState(row.entryState) !== null;

/** The occurrences of `rows` that hold a facts fence, in batches of at most PROJECTION_LOCK_HOLD_BYTES. */
function* factsBatches<T extends ManifestRowInput>(rows: readonly T[]): Generator<T[]> {
  let batch: T[] = [], bytes = 0;
  for (const row of rows) {
    if (!holdsFacts(row)) continue;
    if (batch.length && bytes + row.byteLen > PROJECTION_LOCK_HOLD_BYTES) { yield batch; batch = []; bytes = 0; }
    batch.push(row);
    bytes += row.byteLen;
  }
  if (batch.length) yield batch;
}

/**
 * Re-chunks the facts occurrences of `rows` whose stored chunks are not what their fences render now. Each batch is
 * compared without a lock and, when it differs, again and replaced under the page lock. `renew` runs in each of those
 * transactions, as in `stageOccurrenceChunks`: false stops here (`lost`), as a moved body generation does (`moved`).
 */
export async function refreshFactsOccurrences(engine: BrainEngine, input: { sourceId: string; slug: string; pageId: number; generation: number;
  rows: readonly ManifestRowInput[]; renew: (tx: BrainEngine) => Promise<boolean> }): Promise<{ chunks: number; stopped?: 'moved' | 'lost' }> {
  const budget = newFenceChunkBudget();
  let chunks = 0;
  for (const batch of factsBatches(input.rows)) {
    const read = await readRechunkPage(engine, input.pageId);
    if (!read || Number(read.body_generation) !== input.generation) return { chunks, stopped: 'moved' };
    const compared = { ...budget };
    if (!(await planBatch(engine, read, batch, compared)).changed.length) { Object.assign(budget, compared); continue; }
    const staged = await engine.transaction(async tx => {
      await tx.lockPageKeys([{ sourceId: input.sourceId, slug: input.slug }]);
      const page = await readRechunkPage(tx, input.pageId);
      if (!page || page.deleted_at || Number(page.body_generation) !== input.generation) return 'moved';
      if (!await input.renew(tx)) return 'lost';
      const plan = await planBatch(tx, page, batch, budget);
      if (!plan.changed.length) return 0;
      await reuseSegmentChunkVectors(tx, { pageId: input.pageId, retiredOccurrences: plan.changed, chunks: plan.held, title: page.title, ...reuseTier(page) });
      const indexes = await tx.stageSegmentChunks(input.pageId, input.generation, plan.held);
      // chunk-visibility-ok: the rows this batch replaced, at or below the live generation it holds the page at
      await tx.executeRaw(`DELETE FROM content_chunks WHERE page_id=$1 AND occurrence_id=ANY($2::bigint[]) AND body_generation<=$3::bigint
        AND NOT (chunk_index=ANY($4::int[]))`, [input.pageId, plan.changed, input.generation, indexes]);
      return indexes.length;
    });
    if (typeof staged === 'string') return { chunks, stopped: staged };
    chunks += staged;
  }
  return { chunks };
}

/** Whether a marked passage of a segmented page is missing, or stands for a row that calls for none now. Reads only its facts occurrences. */
export async function factsMarkersStale(engine: BrainEngine, pageId: number): Promise<boolean> {
  const page = await readRechunkPage(engine, pageId);
  if (!page || page.deleted_at) return false;
  const generation = Number(page.body_generation);
  const marked = (occurrence: unknown, text: string) => `${Number(occurrence)}\0${text}`;
  for (const batch of factsBatches(await engine.readManifest(pageId, { generation }))) {
    const held: SegmentChunkInput[] = [];
    await stageOccurrenceChunks(engine, { pageId, sourceId: page.source_id, slug: page.slug, generation, occurrences: batch, title: page.title,
      frontmatter: page.frontmatter ?? {}, flags: page.body_flags ?? {}, chunking: { quarantined: false, tier: 'none', corpusGeneration: null }, retiredOccurrences: [], hold: held });
    const expected = held.filter(chunk => chunkFenceMarker(chunk.chunk_text)).map(chunk => marked(chunk.occurrence_id, chunk.chunk_text)).sort();
    const stored = (await engine.executeRaw<{ occurrence_id: unknown; chunk_text: string }>(`SELECT c.occurrence_id, c.chunk_text FROM content_chunks c JOIN pages p ON p.id = c.page_id
      WHERE c.page_id=$1 AND c.occurrence_id=ANY($2::bigint[]) AND ${chunkGenerationFilter('p', 'c')}`, [pageId, batch.map(row => row.occurrenceId)]))
      .filter(row => chunkFenceMarker(row.chunk_text)).map(row => marked(row.occurrence_id, row.chunk_text)).sort();
    if (JSON.stringify(expected) !== JSON.stringify(stored)) return true;
  }
  return false;
}
