/**
 * The read a page write makes before admission (BrainEngine readStoredPageHead; SQL in engine-sql/page-mutation-reads.ts).
 * The store answers the type, tier, title and frontmatter of the page record, a soft-deleted page too; the body storage
 * (`inline` or `segmented`) is the one column it keeps with the page's labels, so it is read beside the head.
 */
import type { StoredPageHead } from '../../engine-sql/page-mutation-reads.ts';
import { storeCall, type StoreMember } from './common.ts';

export const readStoredPageHead: StoreMember<[sourceId: string, slug: string], StoredPageHead | null> = async (brain, sourceId, slug) => {
  const head = await storeCall({ member: 'readStoredPageHead', sourceId, slug }, () => brain.readStoredPageHead(sourceId, slug)) as Omit<StoredPageHead, 'body_storage'> | null;
  if (!head) return null;
  const labels = await storeCall({ member: 'readStoredPageHead', sourceId, slug }, () => brain.readStoredPageLabels(sourceId, slug)) as { body_storage: string | null } | null;
  return { ...head, body_storage: labels?.body_storage ?? null };
};

export const readValidTimeAdvisoryRow: StoreMember<[sourceId: string, slug: string], import('../../engine-sql/pages.ts').ValidTimeAdvisoryRow | null> = (brain, sourceId, slug) =>
  storeCall({ member: 'readValidTimeAdvisoryRow', sourceId, slug }, () => brain.readValidTimeAdvisoryRow(sourceId, slug));
