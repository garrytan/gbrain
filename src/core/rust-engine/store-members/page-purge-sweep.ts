/**
 * The deletes and reads of a page purge's sweep, its segment storage and its slug stores (BrainEngine deletePurgedPageTrustProposals, deletePurgedPageHolds,
 * deletePurgedPageGateReceipts, deletePurgedPageFacts, deletePurgedPageFiles, listPageTimelineReceipts, listPageSegmentShas,
 * countPageManifestRows, deletePageStagings, deletePageSegmentTexts, sweepPageTextsForClaims, listPageChangeReasons,
 * listRequestsRecordingReasons, deletePurgedSlugStoreRows, deletePurgedSlugHolds and listPageSecretOccurrences; SQL in engine-sql/page-purge-sweep.ts,
 * facts-purge.ts and purge-slug-stores.ts), served from the store's decide, trust, write-gate, fact, file, journal, version,
 * page-body, take-proposal, loop and alias records (gbrain-store `eval_capture/decide_proposals/purge.rs`,
 * `trust/proposals/purge.rs`, `trust/write_gate/purge.rs`, `facts/page_purge_sweep.rs`, `facts/page_purge_journal.rs`,
 * `raw_files/purge.rs`, `page_body/purge_sweep.rs`; rust/docs/store/facts.md).
 *
 * Each member sends the arguments of its BrainEngine member; the store call keeps its own name (snake case in the store). The
 * members whose SQL has no order (`RETURNING`, `UNION`) answer sorted by the same comparator as the SQL engines' functions
 * (`byText`, `byId`). The deletes take no row lock: the store admits one write transaction at a time, so the transaction a
 * purge opens already serializes its writers.
 *
 * Answered here, without a store call:
 * - `listPageSecretOccurrences` is served from the store's secret store (the page-level occurrences, by id). `deletePurgedSlugStoreRows` also
 * takes the occurrence ids a caller read before it deleted the page, because the delete clears the page id that finds an occurrence
 * recorded under a slug the page had before a rename.
 * `deletePurgedSlugStoreRows` answers `core_edit_notices: 0` (the store keeps no core edit notices). The store keeps a secret store and
 * scrubs it in the same write (its occurrences and sealed originals, counted in `removed` when any went), so it answers `secretStore: false`
 * and the purge runs no SQL scrub on top (persistence/purge-slug-stores.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { byId } from '../../engine-sql/page-purge-sweep.ts';
import { byText } from '../../engine-sql/page-purge.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const deletePurgedPageTrustProposals: Member<'deletePurgedPageTrustProposals'> = (brain, sourceId, pageId, factIds, takeIds) =>
  storeCall({ member: 'deletePurgedPageTrustProposals', sourceId }, () => brain.deletePurgedPageTrustProposals(sourceId, pageId, [...factIds], [...takeIds]));

export const deletePurgedPageHolds: Member<'deletePurgedPageHolds'> = async (brain, sourceId, slug) =>
  ((await storeCall({ member: 'deletePurgedPageHolds', sourceId }, () => brain.deletePurgedPageHolds(sourceId, slug))) as string[]).sort(byId);

export const deletePurgedPageGateReceipts: Member<'deletePurgedPageGateReceipts'> = (brain, pageId, factIds, takeIds, holdIds) =>
  storeCall({ member: 'deletePurgedPageGateReceipts' }, () => brain.deletePurgedPageGateReceipts(pageId, [...factIds], [...takeIds], [...holdIds]));

export const deletePurgedPageFacts: Member<'deletePurgedPageFacts'> = (brain, sourceId, slug) =>
  storeCall({ member: 'deletePurgedPageFacts', sourceId }, () => brain.deletePurgedPageFacts(sourceId, slug));

export const deletePurgedPageFiles: Member<'deletePurgedPageFiles'> = async (brain, sourceId, slug, pageId) =>
  ((await storeCall({ member: 'deletePurgedPageFiles', sourceId }, () => brain.deletePurgedPageFiles(sourceId, slug, pageId))) as string[]).sort(byText);

export const listPageTimelineReceipts: Member<'listPageTimelineReceipts'> = (brain, sourceId, slugs, limit, after, withDiffs) =>
  storeCall({ member: 'listPageTimelineReceipts', sourceId }, () => brain.listPageTimelineReceipts(sourceId, [...slugs], limit, after, withDiffs));

export const listPageSegmentShas: Member<'listPageSegmentShas'> = async (brain, sourceId, slug, pageId) =>
  ((await storeCall({ member: 'listPageSegmentShas', sourceId }, () => brain.listPageSegmentShas(sourceId, slug, pageId))) as string[]).sort(byText);

export const countPageManifestRows: Member<'countPageManifestRows'> = (brain, pageId) =>
  storeCall({ member: 'countPageManifestRows' }, () => brain.countPageManifestRows(pageId));

export const deletePageStagings: Member<'deletePageStagings'> = (brain, sourceId, slug, pageId) =>
  storeCall({ member: 'deletePageStagings', sourceId }, () => brain.deletePageStagings(sourceId, slug, pageId));

export const deletePageSegmentTexts: Member<'deletePageSegmentTexts'> = (brain, sourceId, shas) =>
  storeCall({ member: 'deletePageSegmentTexts', sourceId }, () => brain.deletePageSegmentTexts(sourceId, [...shas]));

export const sweepPageTextsForClaims: Member<'sweepPageTextsForClaims'> = async (brain, sourceId, cursor, forms, chunkBytes) => {
  const swept = await storeCall({ member: 'sweepPageTextsForClaims', sourceId }, () => brain.sweepPageTextsForClaims(sourceId, cursor, [...forms], chunkBytes)) as { last: string | null; deleted: string[] };
  return { last: swept.last, deleted: [...swept.deleted].sort(byText) };
};

/** NULL first, then the reasons in text order: the sort `listPageChangeReasons` gives every engine. */
const nullsFirst = (a: { reason: string | null }, b: { reason: string | null }): number =>
  a.reason === b.reason ? 0 : a.reason === null ? -1 : b.reason === null ? 1 : byText(a.reason, b.reason);

export const listPageChangeReasons: Member<'listPageChangeReasons'> = async (brain, sourceId, slug, pageId) =>
  ((await storeCall({ member: 'listPageChangeReasons', sourceId }, () => brain.listPageChangeReasons(sourceId, slug, pageId))) as Array<{ reason: string | null }>).sort(nullsFirst);

export const listRequestsRecordingReasons: Member<'listRequestsRecordingReasons'> = (brain, sourceId, slug) =>
  storeCall({ member: 'listRequestsRecordingReasons', sourceId }, () => brain.listRequestsRecordingReasons(sourceId, slug));

/** `ifPresent` changes nothing here: every store the scrub names exists, and the ones the store does not keep answer 0. */
export const deletePurgedSlugStoreRows: Member<'deletePurgedSlugStoreRows'> = (brain, sourceId, slugs, opts) =>
  storeCall({ member: 'deletePurgedSlugStoreRows', sourceId }, () => brain.deletePurgedSlugStoreRows(sourceId, [...slugs], [...opts?.secretOccurrences ?? []]));

/**
 * The holds of the pages' slugs (up to each page's `deletedAt`) and their receipts. The store keeps a hold by source and slug
 * alone, so the page id the SQL engines bind holds by is not sent (rust/docs/store/facts.md).
 */
export const deletePurgedSlugHolds: Member<'deletePurgedSlugHolds'> = (brain, sourceId, pages) =>
  storeCall({ member: 'deletePurgedSlugHolds', sourceId }, () => brain.deletePurgedSlugHolds(sourceId, pages.map(p => ({ slug: p.slug, deletedAt: p.deletedAt ?? null }))));

/** The page-level occurrences of the pages, by occurrence id (the SQL engines' `id::text`); `scrubPurgedSlugStores` hands them back to `deletePurgedSlugStoreRows`. */
export const listPageSecretOccurrences: Member<'listPageSecretOccurrences'> = async (brain, pageIds) =>
  (await storeCall({ member: 'listPageSecretOccurrences' }, () => brain.listPageSecretOccurrences([...pageIds]))) as Array<{ id: string; page_id: number }>;
