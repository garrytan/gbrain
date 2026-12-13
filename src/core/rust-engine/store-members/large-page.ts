/**
 * The large-page write guard's reads (engine-sql/large-page.ts; rust/docs/store/large-page.md): the stored body size
 * of a live page, which a remote put_page measures before it is queued, and append_page's sizes by id after its write.
 */
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import type { PageBodySizes } from '../../engine-sql/large-page.ts';

export const readStoredBodyBytes: StoreMember<[string, string], number | null> = async (brain, slug, sourceId) =>
  storeCall({ member: 'readStoredBodyBytes', slug, sourceId }, () => brain.readStoredBodyBytes(slug, sourceId));

export const readPageBodySizes: StoreMember<[number], PageBodySizes | null> = async (brain, pageId) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('readPageBodySizes', 'a page id that is not an integer');
  return storeCall({ member: 'readPageBodySizes' }, () => brain.readPageBodySizes(pageId));
};
