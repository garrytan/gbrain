/**
 * The Rust store adapters for the page trust reads timeline projection (trust/timeline-projection.ts) and get_page's
 * trust read (ops/get-page-projection.ts) reach: the stored tier of each named page, the live check timeline
 * projection makes before its insert, and the `needs_rederive` check. The native store and N-API members were already
 * here; these adapters expose them. Carried by hand from the store members of the earlier part 8 branch (914f9cfd1b).
 *
 * Export only BrainEngine members from this file, each a `StoreMember` named after the member it serves: index.ts
 * spreads the whole module into STORE_MEMBERS, so every export is served. Helpers stay unexported.
 */
import type { BrainEngine } from '../../engine.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

/** The id and stored tier of each named page, deleted or not, in no set order; a key no page has answers nothing. */
export const listPageTrustTiersByKey: Member<'listPageTrustTiersByKey'> = async (brain, refs) => {
  if (refs.length === 0) return [];
  const rows: Array<{ id: number; source_id: string; slug: string; trust_tier: string | null }> = await storeCall(
    { member: 'listPageTrustTiersByKey' }, () => brain.listPageTrustTiersByKey(refs.map(r => ({ source_id: r.source_id, slug: r.slug }))));
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, trust_tier: r.trust_tier ?? null }));
};

/**
 * The source, slug and stored type of each listed page by id, deleted or not, once each and in id order, as
 * engine-sql/trust-tier-reads.ts listPageRefsByIds answers; an unknown id answers nothing. A non-integer id refuses
 * (the SQL casts it to bigint).
 */
export const listPageRefsByIds: Member<'listPageRefsByIds'> = async (brain, ids) => {
  if (ids.length === 0) return [];
  const wanted = [...new Set(ids.map(Number))];
  if (!wanted.every(Number.isSafeInteger)) refuseMember('listPageRefsByIds', 'a page id that is not an integer');
  const rows: Array<{ id: number; source_id: string; slug: string; type: string | null }> = await storeCall(
    { member: 'listPageRefsByIds' }, () => brain.listPageRefsByIds({ ids: wanted }));
  return rows.map(r => ({ id: Number(r.id), source_id: r.source_id, slug: r.slug, type: r.type ?? null }));
};

/** The named pages that are live. A store transaction is serialized, so the live check needs no row lock: no other write runs until it commits. */
export const lockLivePagesByKey: Member<'lockLivePagesByKey'> = async (brain, refs) => {
  if (refs.length === 0) return [];
  return storeCall({ member: 'lockLivePagesByKey' }, () => brain.lockLivePagesByKey(refs.map(r => ({ source_id: r.source_id, slug: r.slug }))));
};

/** Whether a purge marked the page in `needs_rederive` (generations/needs_rederive.rs); false for a missing page. */
export const pageAwaitsRederive: Member<'pageAwaitsRederive'> = async (brain, pageId) => {
  if (!Number.isSafeInteger(pageId)) refuseMember('pageAwaitsRederive', 'a page id that is not an integer');
  return storeCall({ member: 'pageAwaitsRederive' }, () => brain.pageAwaitsRederive(pageId));
};
