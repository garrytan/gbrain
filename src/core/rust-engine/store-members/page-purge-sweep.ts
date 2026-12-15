import type { BrainEngine } from '../../engine.ts';
import { byId } from '../../engine-sql/page-purge-sweep.ts';
import { byText } from '../../engine-sql/page-purge.ts';
import type { WriteGateReceiptRow } from '../../engine-sql/trust-write-gate.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember,storeCall,type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const deletePurgedPageTrustProposals: Member<'deletePurgedPageTrustProposals'> = (brain, sourceId, pageId, factIds, takeIds) =>
  storeCall({ member: 'deletePurgedPageTrustProposals', sourceId }, () => brain.deletePurgedPageTrustProposals(sourceId, pageId, [...factIds], [...takeIds]));

export const deletePurgedSlugStoreRows: Member<'deletePurgedSlugStoreRows'> = (brain, sourceId, slugs) =>
  storeCall({ member: 'deletePurgedSlugStoreRows', sourceId }, () => brain.deletePurgedSlugStoreRows(sourceId, [...slugs]));

export const deletePurgedSlugHolds: Member<'deletePurgedSlugHolds'> = (brain, sourceId, pages) => {
  if(pages.some(p=>p.id!=null)) refuseMember('deletePurgedSlugHolds','page-ID-bound purge semantics: native holds are keyed by source and slug, not page ID or candidate pages');
  return storeCall({ member: 'deletePurgedSlugHolds', sourceId }, () => brain.deletePurgedSlugHolds(sourceId, pages.map(p => ({ slug: p.slug, deletedAt: p.deletedAt ?? null }))));
};

export const deletePurgedPageFacts: Member<'deletePurgedPageFacts'> = (brain, sourceId, slug) =>
  storeCall({ member: 'deletePurgedPageFacts', sourceId }, () => brain.deletePurgedPageFacts(sourceId, slug));

export const deletePurgedPageGateReceipts: Member<'deletePurgedPageGateReceipts'> = (brain, pageId, factIds, takeIds, holdIds) =>
  storeCall({ member: 'deletePurgedPageGateReceipts' }, () => brain.deletePurgedPageGateReceipts(pageId, [...factIds], [...takeIds], [...holdIds]));

export const listWriteGateReceiptsFor: Member<'listWriteGateReceiptsFor'> = async (brain, targetTable, targetId, limit) =>
  (await storeCall({ member: 'listWriteGateReceiptsFor' }, () => brain.listWriteGateReceiptsFor(targetTable, targetId, limit)) as WriteGateReceiptRow[])
    .map(row => withDates(row, ['created_at', 'last_seen_at']));

/** ENG-11: removes page (sourceId, slug)'s receipts for any content hash but `contentHash` (all of them for null). */
export const clearStalePageGateReceipts: Member<'clearStalePageGateReceipts'> = async (brain, sourceId, slug, contentHash) => {
  await storeCall({ member: 'clearStalePageGateReceipts', sourceId }, () => brain.deleteStalePageWriteGateReceipts(sourceId, slug, contentHash));
};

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

export const sweepPageTextsForClaims: Member<'sweepPageTextsForClaims'> = async (brain, sourceId, cursor, forms, chunkBytes) => {
  const swept = await storeCall({ member: 'sweepPageTextsForClaims', sourceId }, () => brain.sweepPageTextsForClaims(sourceId, cursor, [...forms], chunkBytes)) as { last: string | null; deleted: string[] };
  return { last: swept.last, deleted: [...swept.deleted].sort(byText) };
};
