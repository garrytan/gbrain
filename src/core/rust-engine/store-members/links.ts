/** Link members (BrainEngine addLink, addLinksBatch, removeLink, getLinks, getBacklinks). */
import { relationshipRefreshContext } from '../relationship-refresh.ts';
import type { LinkBatchInput } from '../../engine.ts';
import { annotateTemporalRow, type LinkReadPage, type LinkReadScope } from '../../link-validity.ts';
import type { Link } from '../../types.ts';
import { refuseMember, storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import type { StoreBrain } from '../store.ts';
import { CALLER_RECORD, callerTiers, refuseUnmodelledLineage, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

type EndpointSources = { fromSourceId?: string; toSourceId?: string; originSourceId?: string };

export const addLink: StoreMember<[from: string, to: string, context?: string, linkType?: string, linkSource?: string,
  originSlug?: string, originField?: string, opts?: EndpointSources], void> =
  async (brain, from, to, context, linkType, linkSource, originSlug, originField, opts) => {
    const sources = takeOptions('addLink', opts, ['fromSourceId', 'toSourceId', 'originSourceId']);
    const refresh = await relationshipRefreshContext(brain);
    await storeCall({ member: 'addLink', slug: from }, () =>
      brain.addLink(from, to, { context, linkType, linkSource, originSlug, originField, ...sources, refresh }));
  };

const BATCH_FIELDS = ['from_slug', 'to_slug', 'link_type', 'context', 'link_source', 'origin_slug', 'origin_field',
  'from_source_id', 'to_source_id', 'origin_source_id', 'link_kind', 'resolution_type'] as const;

export const addLinksBatch: StoreMember<[links: LinkBatchInput[], opts?: { auditSite?: unknown; signal?: AbortSignal }], number> = async (brain, links, opts) => {
  takeOptions('addLinksBatch', opts, [], ['auditSite', 'signal']);
  throwIfAborted(opts?.signal);
  // The store keeps `link_kind` and `resolution_type` on the link record (gbrain-store links.rs `LinkRecord`) and
  // rejects a value outside their allowed sets with the same check-violation PGLite raises.
  for (const link of links) takeOptions('addLinksBatch', link, BATCH_FIELDS);
  const refresh = await relationshipRefreshContext(brain);
  return storeCall({ member: 'addLinksBatch' }, () => brain.addLinksBatch(links, refresh));
};

export const removeLink: StoreMember<[from: string, to: string, linkType?: string, linkSource?: string,
  opts?: { fromSourceId?: string; toSourceId?: string }], number> =
  async (brain, from, to, linkType, linkSource, opts) => {
    const sources = takeOptions('removeLink', opts, ['fromSourceId', 'toSourceId']);
    const refresh = await relationshipRefreshContext(brain);
    return storeCall({ member: 'removeLink', slug: from }, () => brain.removeLink(from, to, { linkType, linkSource, ...sources, refresh }));
  };

/** The fields of EdgeTemporalOpts (link-validity.ts) the store reads. */
export const TEMPORAL_FIELDS: readonly string[] = ['status', 'asOf', 'during', 'excludePrivate', 'disabled'];

/**
 * The scope of `getLinks` / `getBacklinks`: the source filter, and `excludePrivate` as the page policy the SQL applies
 * to both endpoints and the origin page (engine-sql/links.ts `privatePagesFilterForCaller` on `f` and `t`,
 * `privateLinkOriginFilterForCaller` on `l`, all the same page policy). A caller whose policy is wider than the
 * store's refuses (private-provenance.ts). `requireSafeChunks` and `takesHoldersAllowList` (readPolicyOpts) are never
 * read by the link SQL, so they change nothing here either. A temporal read returns each row's relationship columns
 * (`temporalLinkJoinSql` under the read's page policy), annotated here as `finishTemporal` of engine-sql/links.ts does.
 * The keyset page (LinkReadPage, link-validity.ts) goes to the store, which applies `linkPageSql`'s bounds, link type,
 * referrer type, relationship keep, context cut, LIMIT and count (gbrain-store links/link_read.rs `LinkPage`). The
 * relationship policy's own `excludePrivate` is dropped: the SQL replaces it with the read's `excludePrivate`, and so
 * does the store. A page field outside LinkReadPage refuses, and so does a temporal option or a relationship policy
 * with a field outside EdgeTemporalOpts.
 */
async function linkScope(brain: StoreBrain, member: 'getLinks' | 'getBacklinks', opts: LinkReadScope | undefined): Promise<Record<string, unknown>> {
  if (opts?.temporal && Object.entries(opts.temporal).some(([k, v]) => v !== undefined && !TEMPORAL_FIELDS.includes(k))) refuseMember(member, 'option temporal');
  const scope = takeOptions(member, opts, ['sourceId', 'sourceIds', 'temporal', 'page'], ['excludePrivate', 'requireSafeChunks', 'takesHoldersAllowList']);
  const excludePrivate = await storePagePolicy(brain, member, opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, CALLER_RECORD));
  return { ...scope, ...(opts?.page ? { page: storeLinkPage(member, opts.page) } : {}), ...(excludePrivate ? { excludePrivate } : {}) };
}

/** The fields of LinkReadPage (link-validity.ts) the store reads. */
const PAGE_FIELDS: readonly string[] = ['afterId', 'throughId', 'limit', 'linkType', 'fromType', 'relationship', 'contextChars', 'count'];

/** The keyset page as the store reads it: a field it does not model refuses; the relationship policy loses `excludePrivate`. */
function storeLinkPage(member: 'getLinks' | 'getBacklinks', page: LinkReadPage): Record<string, unknown> {
  const set = Object.entries(page).filter(([, v]) => v !== undefined);
  if (set.some(([k]) => !PAGE_FIELDS.includes(k))) refuseMember(member, 'option page');
  const rel = page.relationship;
  if (!rel) return Object.fromEntries(set);
  if (Object.entries(rel.policy).some(([k, v]) => v !== undefined && !TEMPORAL_FIELDS.includes(k))) refuseMember(member, 'option page');
  const { excludePrivate: _replaced, ...policy } = rel.policy;
  return { ...Object.fromEntries(set), relationship: { policy, keep: rel.keep } };
}

/**
 * `finishTemporal` of engine-sql/links.ts: a temporal read annotates each row with its relationship status at `asOf`.
 * A counting page's one `link_total` row is returned as it is.
 */
function finishTemporal(rows: Link[], opts: LinkReadScope | undefined): Link[] {
  const t = opts?.page?.count ? undefined : opts?.temporal;
  return t ? rows.map(row => annotateTemporalRow(row, t.asOf)) : rows;
}

export const getLinks: StoreMember<[slug: string, opts?: LinkReadScope], Link[]> = async (brain, slug, opts) => {
  const scope = await linkScope(brain, 'getLinks', opts);
  await refuseUnmodelledLineage(brain, 'getLinks', scope.excludePrivate as StorePrivacyPolicy | undefined, { slug });
  return finishTemporal(await storeCall({ member: 'getLinks', slug }, () => brain.getLinks(slug, scope)), opts);
};

export const getBacklinks: StoreMember<[slug: string, opts?: LinkReadScope], Link[]> = async (brain, slug, opts) => {
  const scope = await linkScope(brain, 'getBacklinks', opts);
  await refuseUnmodelledLineage(brain, 'getBacklinks', scope.excludePrivate as StorePrivacyPolicy | undefined, { slug });
  return finishTemporal(await storeCall({ member: 'getBacklinks', slug }, () => brain.getBacklinks(slug, scope)), opts);
};
