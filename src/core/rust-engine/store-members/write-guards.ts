/**
 * The page write guards (BrainEngine readPageOrigin, listRevivalPages, listOriginClaims, bindPageOrigin, stampPageIngest,
 * sealImportedPage, detachPageOrigin, readPageDatabaseOnlyReason, bumpPageKnowledgeRevision, removePageFrontmatterKeys, setPageType, readLivePageBody, readPageIndexingState, readInlinePageRegions, readStoredPageTier, hasSegmentStorage): the reads and
 * writes a page write runs around the page row (engine-sql/write-guards.ts on the SQL engines). The store runs one
 * write transaction at a time, so the advisory locks PGLite takes before it lists origin claims are already held,
 * and `listOriginClaims` takes none.
 *
 * What each member answers and why: rust/docs/store/write-guards.md.
 */
import type { RevivalPageRow } from '../../engine-sql/write-guards.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

/** The tombstones a restore of `slug` revives, by source id in byte order. */
export const listRevivalPages: StoreMember<[slug: string, sourceId: string | null], RevivalPageRow[]> = async (brain, slug, sourceId) =>
  ((await storeCall({ member: 'listRevivalPages', slug, sourceId: sourceId ?? undefined }, () => brain.listRevivalPages(slug, sourceId))) as Array<{ id: number; source_id: string }>)
    .map(row => ({ id: Number(row.id), source_id: row.source_id }));

/** True once a segment text or a body staging is stored; the store keeps neither until the page-body family lands. */
export const hasSegmentStorage: StoreMember<[], boolean> = (brain) => storeCall({ member: 'hasSegmentStorage' }, () => brain.hasSegmentStorage());
