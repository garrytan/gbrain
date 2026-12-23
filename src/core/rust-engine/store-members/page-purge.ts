/**
 * The reads and fact-tombstone write of a page purge (BrainEngine listPurgeClaimFacts, listPurgeClaimTakes,
 * listPurgeSegmentClaims, listQueuedPagePurges, listPageLinkStreams, insertPageFactPurges, listPageVersionBodiesForPurge,
 * readPurgePageBody, listPageMirrorFacts, listPageMirrorTakeHashes, countPageCascadeRows and listPageVersionSourcePaths;
 * SQL in engine-sql/page-purge.ts), served from the store's fact, take, link, version, chunk, timeline and journal records
 * and its fact purge ledger (gbrain-store `facts/page_purge_reads.rs`, `facts/purge_ledger.rs`; rust/docs/store/facts.md).
 *
 * Each member sends the arguments of its BrainEngine member; the store call keeps its own name (snake case in the
 * store). The members whose SQL has no order (`DISTINCT`, `UNION`) answer sorted by the same comparator as the SQL
 * engines' functions (`byText`).
 */
import type { BrainEngine } from '../../engine.ts';
import { byText, type PageMirrorFactRow } from '../../engine-sql/page-purge.ts';
import { uuidText } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listPurgeClaimFacts: Member<'listPurgeClaimFacts'> = (brain, sourceId, slug) =>
  storeCall({ member: 'listPurgeClaimFacts', sourceId }, () => brain.listPurgeClaimFacts(sourceId, slug));

export const listPurgeClaimTakes: Member<'listPurgeClaimTakes'> = (brain, pageId) =>
  storeCall({ member: 'listPurgeClaimTakes' }, () => brain.listPurgeClaimTakes(pageId));

export const listPurgeSegmentClaims: Member<'listPurgeSegmentClaims'> = async (brain, sourceId, slug, pageId) =>
  ((await storeCall({ member: 'listPurgeSegmentClaims', sourceId }, () => brain.listPurgeSegmentClaims(sourceId, slug, pageId))) as string[]).sort(byText);

export const listQueuedPagePurges: Member<'listQueuedPagePurges'> = (brain, sourceId, afterSequence, limit) =>
  storeCall({ member: 'listQueuedPagePurges', sourceId }, () => brain.listQueuedPagePurges(sourceId, afterSequence, limit));

export const listPageLinkStreams: Member<'listPageLinkStreams'> = async (brain, sourceId, pageId) =>
  ((await storeCall({ member: 'listPageLinkStreams', sourceId }, () => brain.listPageLinkStreams(sourceId, pageId))) as string[]).sort(byText);

export const insertPageFactPurges: Member<'insertPageFactPurges'> = async (brain, sourceId, slug, requestId, actor) => {
  let uuid: string;
  try { uuid = uuidText(requestId); }
  catch (error) { throw Object.assign(error instanceof Error ? error : new Error(String(error)), { code: '22P02' }); }
  await storeCall({ member: 'insertPageFactPurges', sourceId }, () => brain.insertPageFactPurges(sourceId, slug, uuid, actor));
};

export const isFactPurged: Member<'isFactPurged'> = (brain, sourceId, visibility, claim, entitySlug) =>
  storeCall({ member: 'isFactPurged', sourceId }, () => brain.isFactPurged(sourceId, visibility, claim, entitySlug));

export const listPageVersionBodiesForPurge: Member<'listPageVersionBodiesForPurge'> = (brain, pageId) =>
  storeCall({ member: 'listPageVersionBodiesForPurge' }, () => brain.listPageVersionBodiesForPurge(pageId));

export const readPurgePageBody: Member<'readPurgePageBody'> = (brain, pageId) =>
  storeCall({ member: 'readPurgePageBody' }, () => brain.readPurgePageBody(pageId));

/** `marks` is '*': the store's purge ledger keeps no signs, so its tombstones cover every spelling (#13216). */
export const listPageMirrorFacts: Member<'listPageMirrorFacts'> = async (brain, sourceId, slug) =>
  ((await storeCall({ member: 'listPageMirrorFacts', sourceId }, () => brain.listPageMirrorFacts(sourceId, slug))) as Array<Omit<PageMirrorFactRow, 'marks'>>)
    .map(row => ({ ...row, marks: '*' }));

export const listPageMirrorTakeHashes: Member<'listPageMirrorTakeHashes'> = async (brain, pageId) =>
  ((await storeCall({ member: 'listPageMirrorTakeHashes' }, () => brain.listPageMirrorTakeHashes(pageId))) as string[]).sort(byText);

export const countPageCascadeRows: Member<'countPageCascadeRows'> = (brain, pageId) =>
  storeCall({ member: 'countPageCascadeRows' }, () => brain.countPageCascadeRows(pageId));

export const listPageVersionSourcePaths: Member<'listPageVersionSourcePaths'> = async (brain, pageId) =>
  ((await storeCall({ member: 'listPageVersionSourcePaths' }, () => brain.listPageVersionSourcePaths(pageId))) as string[]).sort(byText);
