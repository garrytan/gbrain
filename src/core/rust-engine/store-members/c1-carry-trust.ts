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

/**
 * The fence append's trust read (engine-sql/fence-append-trust.ts): the id, stored tier and write origin of the live page
 * at (source, slug), or of the page with that id, deleted or not. Served from the store's page trust rows
 * (rust/crates/gbrain-store/src/cli_reads/import.rs `read_page_trust_rows`), whose by-key read keeps live pages only and
 * whose by-id read keeps deleted ones too, as the two statements do. No `flagged` column is read, so a seeded store
 * answers it too. An id that is not a non-negative integer names no page.
 */
export const readPageTrustForFenceAppend: Member<'readPageTrustForFenceAppend'> = async (brain, target) => {
  const byId = 'id' in target;
  if (byId && !(Number.isSafeInteger(target.id) && target.id >= 0)) return null;
  const rows: Array<{ id: number; trust_tier: string; write_origin: unknown }> = await storeCall({ member: 'readPageTrustForFenceAppend' },
    () => brain.readPageTrustRows(byId
      ? { ids: [target.id], keys: [], includeDeleted: false }
      : { ids: [], keys: [{ source_id: target.sourceId, slug: target.slug }], includeDeleted: false }));
  const row = rows[0];
  return row ? { id: Number(row.id), trust_tier: row.trust_tier, write_origin: row.write_origin ?? null } : null;
};

/**
 * Sets a page's tier and origin back after a fence append (engine-sql/fence-append-trust.ts), through the store's trust
 * stamp (rust/crates/gbrain-store/src/pages.rs `restore_page_trust`): a raise is kept only under a promotion that covers
 * it. An id that is not a non-negative integer names no page, so nothing is written.
 */
export const restorePageTrust: Member<'restorePageTrust'> = async (brain, pageId, trustTier, writeOrigin) => {
  if (!(Number.isSafeInteger(pageId) && pageId >= 0)) return;
  await storeCall({ member: 'restorePageTrust' }, () => brain.restorePageTrust({ pageId, trustTier, writeOrigin }));
};
