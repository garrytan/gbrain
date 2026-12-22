/**
 * Which pages' stored vectors are shown to be the ones the current settings ask for. A chunk's model label and embed
 * time describe the last vector written to any column, and a dump restores no trace of a dropped column, so neither
 * proves what the main column holds. The recorded embedding input does: it is written with the vector and names its
 * column, model, dimensions, wrapping and text.
 */
import type { BrainEngine } from '../engine.ts';
import { acceptedEmbeddingInputHashes, isContextualMode, synopsisBodyHash, type EmbeddingInputContext } from '../embedding-input-hash.ts';
import { segmentSynopsisInputHashes, segmentSynopsisLead } from '../page-body/segment-synopsis.ts';
import { normalizeEngineColumn } from '../search/embedding-column.ts';
import { readRecordedVectorInputsSql } from '../engine-sql/revision-receipt.ts';

const PAGE_BATCH = 100;

/**
 * Those of `pageIds` whose every chunk records an input the page would produce now for the built-in column under `model`. A page
 * embedded without a title prefix never counts: gbrain also records that input for a vector it only assumes is current.
 */
export async function readPagesWithProvenVectors(engine: BrainEngine, pageIds: number[], model: string): Promise<Set<number>> {
  const proven = new Set<number>();
  const { name: column, dimensions } = normalizeEngineColumn(undefined);
  for (let i = 0; i < pageIds.length; i += PAGE_BATCH) {
    for (const page of await readRecordedVectorInputsSql(engine, pageIds.slice(i, i + PAGE_BATCH))) {
      if (!isContextualMode(page.mode) || page.chunks.length === 0) continue;
      const context: EmbeddingInputContext = {
        column,
        model,
        dimensions,
        title: page.title,
        corpusGeneration: page.corpus_generation,
        bodyHash: synopsisBodyHash(page.chunks),
      };
      const synopsis =
        page.segmented && page.mode === 'per_chunk_synopsis'
          ? segmentSynopsisInputHashes(context, await segmentSynopsisLead(engine, page), page.chunks)
          : null;
      const current = page.chunks.every(
        (chunk) =>
          chunk.embedding_input_hash !== null &&
          (chunk.embedding_input_hash === synopsis?.get(chunk) || acceptedEmbeddingInputHashes(context, page.mode, chunk).includes(chunk.embedding_input_hash)),
      );
      if (current) proven.add(page.id);
    }
  }
  return proven;
}
