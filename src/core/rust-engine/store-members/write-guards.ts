import type {InlinePageRegionsRow} from '../../engine-sql/write-guards.ts';
import {refuseMember} from './common.ts';
import type { RevivalPageRow } from '../../engine-sql/write-guards.ts';
import { storeCall, type StoreMember } from './common.ts';
export const listRevivalPages: StoreMember<[slug: string, sourceId: string | null], RevivalPageRow[]> = async (brain, slug, sourceId) =>
  ((await storeCall({ member: 'listRevivalPages', slug, sourceId: sourceId ?? undefined }, () => brain.listRevivalPages(slug, sourceId))) as Array<{ id: number; source_id: string }>)
    .map(row => ({ id: Number(row.id), source_id: row.source_id }));

export const hasSegmentStorage: StoreMember<[], boolean> = (brain) => storeCall({ member: 'hasSegmentStorage' }, () => brain.hasSegmentStorage());

export const readInlinePageRegions: StoreMember<[pageId: number], InlinePageRegionsRow | null> = async (brain, pageId) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('readInlinePageRegions', 'a page id that is not an integer');
  if (pageId < 1) return null;
  return storeCall({ member: 'readInlinePageRegions' }, () => brain.readInlinePageRegions(pageId));
};

export const readPageDatabaseOnlyReason: StoreMember<[sourceId: string, slug: string], string | null> = async (brain, sourceId, slug) =>
  (await storeCall({ member: 'readPageDatabaseOnlyReason', sourceId, slug }, () => brain.readPageDatabaseOnlyReason(sourceId, slug))) ?? null;

export const readStoredPageTier: StoreMember<[sourceId: string, slug: string], string | null> = (brain, sourceId, slug) =>
  storeCall({ member: 'readStoredPageTier', slug, sourceId }, () => brain.readStoredPageTier(sourceId, slug));
