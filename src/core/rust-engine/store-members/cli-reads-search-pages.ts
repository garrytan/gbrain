/**
 * The page reads of hybrid search's ranking stage (BrainEngine slugsEndingIn, generatedPagesIn, livePageIdsAt) and the
 * twin reads of search collapse and get_page (readPageTwinCandidates, readPageTwinMeta), served by gbrain-store
 * `cli_reads::search_reads_pages`. Order, soft-delete and source rules of each member:
 * rust/docs/store/cli-reads-search-pages.md.
 */
import type { PageReadPolicy } from '../../types.ts';
import type { GeneratedPageRow, PageTwinRow } from '../../engine-sql/search-reads.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { CALLER_RECORD, callerTiers, refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

export const slugsEndingIn: StoreMember<[sourceId: string, word: string, policy?: PageReadPolicy], string[]> = async (brain, sourceId, word, policy) => {
  if (policy && (policy.beforeDate || policy.excludePrivate || policy.minTrust || policy.suppressFlagged || policy.sourceIds?.length || (policy.sourceId && policy.sourceId !== sourceId))) {
    refuseMember('slugsEndingIn', 'option policy');
  }
  return storeCall({ member: 'slugsEndingIn', sourceId }, () => brain.slugsEndingIn(sourceId, word));
};

export const generatedPagesIn: StoreMember<[ids: number[]], GeneratedPageRow[]> = async (brain, ids) =>
  ids.length === 0 ? [] : storeCall({ member: 'generatedPagesIn' }, () => brain.generatedPagesIn([...ids]));

export const livePageIdsAt: StoreMember<[refs: Array<{ slug: string; source_id: string }>], number[]> = async (brain, refs) =>
  refs.length === 0 ? [] : storeCall({ member: 'livePageIdsAt' }, () => brain.livePageIdsAt(refs.map(r => ({ slug: r.slug, source_id: r.source_id }))));

/**
 * `readPageTwinCandidates` (engine-sql/search-reads.ts): `excludePrivate` is the page policy the SQL adds
 * (`privatePagesFilterForCaller('p')`), read like getLinks reads it: a caller whose policy is wider than the store's
 * refuses (private-provenance.ts). The rows carry no page text, so no withdrawal overlay applies.
 */
export const readPageTwinCandidates: StoreMember<[slug: string, opts?: { sourceIds?: readonly string[]; excludePrivate?: boolean }], PageTwinRow[]> =
  async (brain, slug, opts) => {
    const excludePrivate = await storePagePolicy(brain, 'readPageTwinCandidates', opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, CALLER_RECORD));
    await refuseUnmodelledLineage(brain, 'readPageTwinCandidates', excludePrivate, { slug });
    return storeCall({ member: 'readPageTwinCandidates', slug }, () => brain.readPageTwinCandidates({
      slug,
      source_ids: opts?.sourceIds ? [...opts.sourceIds] : null,
      exclude_private: excludePrivate ?? null,
    }));
  };

/** `readPageTwinMeta` (engine-sql/search-reads.ts): the ids bind as `int[]`, so an id that is not a 32-bit integer refuses rather than guess at PGLite's cast error. */
export const readPageTwinMeta: StoreMember<[ids: readonly number[]], PageTwinRow[]> = async (brain, ids) => {
  for (const id of ids) {
    if (!Number.isInteger(id) || Math.abs(id) > 2 ** 31 - 1) refuseMember('readPageTwinMeta', 'a page id that is not a 32-bit integer');
  }
  return ids.length === 0 ? [] : storeCall({ member: 'readPageTwinMeta' }, () => brain.readPageTwinMeta([...ids]));
};
