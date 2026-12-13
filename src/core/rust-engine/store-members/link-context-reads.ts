/**
 * The two link-context reads worldLinkContexts (eligibility/fence-overlay.ts) runs for a world-only caller:
 * readLinkContextMatches and readLinkContextOriginPages, served by the store (gbrain-store link_queries/site_reads.rs).
 * Both are unscoped by contract, as engine-sql/link-reads.ts sends them: the caller already read the rows it asks
 * about under its own scope, and these reads only decide which contexts it may keep.
 */
import type { LinkContextAsk, LinkContextMatch, LinkContextOriginPage } from '../../engine-sql/link-reads.ts';
import { storeCall, type StoreMember } from './common.ts';

/** `readLinkContextMatches`: an empty ask list reads nothing, as engine-sql/link-reads.ts returns early. */
export const readLinkContextMatches: StoreMember<[asks: readonly LinkContextAsk[]], LinkContextMatch[]> = async (brain, asks) => {
  if (asks.length === 0) return [];
  const rows: LinkContextMatch[] = await storeCall({ member: 'readLinkContextMatches' }, () => brain.readLinkContextMatches([...asks]));
  return rows.map(r => ({ ...r, i: Number(r.i), page_id: r.page_id == null ? null : Number(r.page_id) }));
};

/** `readLinkContextOriginPages`: an empty id list reads nothing, as engine-sql/link-reads.ts returns early. */
export const readLinkContextOriginPages: StoreMember<[ids: readonly number[]], LinkContextOriginPage[]> = async (brain, ids) => {
  if (ids.length === 0) return [];
  const rows: LinkContextOriginPage[] = await storeCall({ member: 'readLinkContextOriginPages' }, () => brain.readLinkContextOriginPages([...ids]));
  return rows.map(r => ({ ...r, id: Number(r.id) }));
};
