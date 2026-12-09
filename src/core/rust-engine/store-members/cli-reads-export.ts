import type { BodyManifestOutline } from '../../engine-sql/export-reads.ts';
import type { NormalizedFenceLines } from '../../engine-sql/export-reads.ts';
import type { SegmentedPageHead } from '../../engine-sql/export-reads.ts';
import type { BodyManifestRow } from '../../engine-sql/export-reads.ts';
import type { BodyManifestMeta } from '../../engine-sql/export-reads.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { mapStoreError } from '../store-errors.ts';
export const setLocalStatementTimeout = async function setLocalStatementTimeout(this: RustEngine, _brain: StoreBrain, ms: number): Promise<void> {
  if (this._txScope?.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'setLocalStatementTimeout' });
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error(`setLocalStatementTimeout: ms must be a non-negative integer, got ${ms}`);
};



/** Each body and timeline normalized line by line, as Postgres does it (`cli_reads::export::normalize_fence_lines`). */
export const normalizeFenceLines: StoreMember<[bodies: readonly string[], timelines: readonly string[]], NormalizedFenceLines[]> = (brain, bodies, timelines) =>
  storeCall({ member: 'normalizeFenceLines' }, () => brain.normalizeFenceLines([...bodies], [...timelines]));


/** A segmented body read: the page's body columns and revision, deleted or not (`cli_reads::export::read_segmented_page_head`). */
export const readSegmentedPageHead: StoreMember<[pageId: number], SegmentedPageHead | undefined> = async (brain, pageId) =>
  (await storeCall({ member: 'readSegmentedPageHead' }, () => brain.readSegmentedPageHead(pageId))) ?? undefined;


/**
 * A segmented body read: a generation's published manifest rows in seq order (`cli_reads::export::read_body_manifest_rows`).
 * The store sends `sha256` as hex; it comes back bytes, as on PGLite.
 */
export const readBodyManifestRows: StoreMember<[pageId: number, generation: number | null], BodyManifestRow[]> = async (brain, pageId, generation) => {
  const rows: Array<Omit<BodyManifestRow, 'sha256'> & { sha256: string }> =
    await storeCall({ member: 'readBodyManifestRows' }, () => brain.readBodyManifestRows(pageId, generation));
  return rows.map(row => ({ ...row, sha256: new Uint8Array(Buffer.from(row.sha256, 'hex')) }));
};


/** A segmented body read: the entry state and protected regions of the named occurrences in one generation (`cli_reads::export::read_body_manifest_meta`). */
export const readBodyManifestMeta: StoreMember<[pageId: number, occurrenceIds: readonly number[], generation: number], BodyManifestMeta[]> = (brain, pageId, occurrenceIds, generation) =>
  storeCall({ member: 'readBodyManifestMeta' }, () => brain.readBodyManifestMeta(pageId, [...occurrenceIds], generation));


/** A segmented body read: the seqs of one generation's rows that end at a forced cut (`cli_reads::export::list_forced_cut_seqs`). */
export const listForcedCutSeqs: StoreMember<[pageId: number, generation: number], number[]> = (brain, pageId, generation) =>
  storeCall({ member: 'listForcedCutSeqs' }, () => brain.listForcedCutSeqs(pageId, generation));


/** A segmented body read: the size the newest segmented version of a generation records (`cli_reads::export::read_segmented_version_body_bytes`). */
export const readSegmentedVersionBodyBytes: StoreMember<[pageId: number, generation: number], number | null> = async (brain, pageId, generation) =>
  (await storeCall({ member: 'readSegmentedVersionBodyBytes' }, () => brain.readSegmentedVersionBodyBytes(pageId, generation))) ?? null;



/** A segmented outline read: the facts slots and stored outline of the named occurrences in one generation (`cli_reads::export::read_body_manifest_outline`). */
export const readBodyManifestOutline: StoreMember<[pageId: number, occurrenceIds: readonly number[], generation: number], BodyManifestOutline[]> = (brain, pageId, occurrenceIds, generation) =>
  storeCall({ member: 'readBodyManifestOutline' }, () => brain.readBodyManifestOutline(pageId, [...occurrenceIds], generation));
