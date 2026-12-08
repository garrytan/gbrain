import type { RustEngine } from '../../rust-engine.ts';
import { annotateTemporalRow } from '../../link-validity.ts';
import { isTemporalLinkType } from '../../link-validity.ts';
import type { EdgeTemporalOpts } from '../../link-validity.ts';
import type { LinkReadPage } from '../../link-validity.ts';
import type { StoreBrain } from '../store.ts';
import { atomically } from './link-refresh.ts';
import { linkRelationshipKeysTouching } from './link-refresh.ts';
import { refreshOnStore } from './link-refresh.ts';
import { checkTemporalDates } from './link-temporal-dates.ts';
/** Link members (BrainEngine addLink, addLinksBatch, removeLink, getLinks, getBacklinks). */
import type { LinkBatchInput } from '../../engine.ts';
import type { LinkReadScope } from '../../link-validity.ts';
import type { Link } from '../../types.ts';
import { storeCall, takeOptions, throwIfAborted, type StoreMember } from './common.ts';
import { CALLER_RECORD, refuseUnmodelledLineage, storePagePolicy, type StorePrivacyPolicy } from './private-provenance.ts';

type EndpointSources = { fromSourceId?: string; toSourceId?: string; originSourceId?: string };

export const addLink = async function addLink(this: RustEngine, brain: StoreBrain, from: string, to: string, context?: string, linkType?: string,
  linkSource?: string, originSlug?: string, originField?: string, opts?: EndpointSources): Promise<void> {
  const sources = takeOptions('addLink', opts, ['fromSourceId', 'toSourceId', 'originSourceId']);
  const write = (store: StoreBrain) => storeCall({ member: 'addLink', slug: from }, () =>
    store.addLink(from, to, { context, linkType, linkSource, originSlug, originField, ...sources }));
  if (!isTemporalLinkType(linkType)) { await write(brain); return; }
  await atomically(this, 'addLink', async store => {
    await write(store);
    await refreshOnStore(store, await linkRelationshipKeysTouching(store, 'addLink', { pairs: [{ from_slug: from,
      from_source_id: opts?.fromSourceId ?? 'default', to_slug: to, to_source_id: opts?.toSourceId ?? 'default' }] }));
  });
};

const BATCH_FIELDS = ['from_slug', 'to_slug', 'link_type', 'context', 'link_source', 'origin_slug', 'origin_field',
  'from_source_id', 'to_source_id', 'origin_source_id', 'link_kind', 'resolution_type'] as const;

export const addLinksBatch = async function addLinksBatch(this: RustEngine, brain: StoreBrain, links: LinkBatchInput[],
  opts?: { auditSite?: unknown; signal?: AbortSignal }): Promise<number> {
  takeOptions('addLinksBatch', opts, [], ['auditSite', 'signal']);
  throwIfAborted(opts?.signal);
  // The store keeps `link_kind` and `resolution_type` on the link record (gbrain-store links.rs `LinkRecord`) and
  // rejects a value outside their allowed sets with the same check-violation PGLite raises.
  for (const link of links) takeOptions('addLinksBatch', link, BATCH_FIELDS);
  const write = (store: StoreBrain): Promise<number> => storeCall({ member: 'addLinksBatch' }, () => store.addLinksBatch(links));
  const pairs = links.filter(l => isTemporalLinkType(l.link_type)).map(l => ({ from_slug: l.from_slug,
    from_source_id: l.from_source_id ?? 'default', to_slug: l.to_slug, to_source_id: l.to_source_id ?? 'default' }));
  if (!pairs.length) return write(brain);
  return atomically(this, 'addLinksBatch', async store => {
    const written = await write(store);
    await refreshOnStore(store, await linkRelationshipKeysTouching(store, 'addLinksBatch', { pairs }));
    return written;
  });
};

export const removeLink = async function removeLink(this: RustEngine, brain: StoreBrain, from: string, to: string, linkType?: string,
  linkSource?: string, opts?: { fromSourceId?: string; toSourceId?: string }): Promise<number> {
  const sources = takeOptions('removeLink', opts, ['fromSourceId', 'toSourceId']);
  const remove = (store: StoreBrain): Promise<number> => storeCall({ member: 'removeLink', slug: from }, () => store.removeLink(from, to, { linkType, linkSource, ...sources }));
  if (linkType !== undefined && !isTemporalLinkType(linkType)) return remove(brain);
  // The keys a delete can change are read before it; the removal and the refresh commit together.
  return atomically(this, 'removeLink', async store => {
    const before = await linkRelationshipKeysTouching(store, 'removeLink', {
      pairs: [{ from_slug: from, from_source_id: opts?.fromSourceId ?? 'default', to_slug: to, to_source_id: opts?.toSourceId ?? 'default' }] });
    const removed = await remove(store);
    if (removed) await refreshOnStore(store, before);
    return removed;
  });
};

/**
 * The scope of `getLinks` / `getBacklinks`: the source filter, and `excludePrivate` as the page policy the SQL applies
 * to both endpoints and the origin page (engine-sql/links.ts `privatePagesFilterForCaller` on `f` and `t`,
 * `privateLinkOriginFilterForCaller` on `l`, all the same page policy). A caller whose policy is wider than the
 * store's refuses (private-provenance.ts). `requireSafeChunks` and `takesHoldersAllowList` (readPolicyOpts) are never
 * read by the link SQL, so they change nothing here either. The keyset page and the temporal policy still refuse.
 */
function linkScope(member: 'getLinks' | 'getBacklinks', opts: LinkReadScope | undefined): Record<string, unknown> {
  const scope = takeOptions(member, opts, ['sourceId', 'sourceIds'], ['excludePrivate', 'requireSafeChunks', 'takesHoldersAllowList']);
  const excludePrivate = storePagePolicy(member, opts?.excludePrivate, CALLER_RECORD);
  return { ...scope, ...(excludePrivate ? { excludePrivate } : {}) };
}

export const getLinks: StoreMember<[slug: string, opts?: LinkReadScope], Link[]> = (brain, slug, opts) =>
  readLinks(brain, 'getLinks', slug, opts);

export const getBacklinks: StoreMember<[slug: string, opts?: LinkReadScope], Link[]> = (brain, slug, opts) =>
  readLinks(brain, 'getBacklinks', slug, opts);



/**
 * `getLinks` / `getBacklinks`: the store applies the page policy, the keyset page and the temporal match, and returns
 * the raw temporal columns, which are annotated here as engine-sql's `finishTemporal` does. `excludePrivate` is the page
 * policy the SQL applies to both endpoints and the origin page (engine-sql/links.ts `privatePagesFilterForCaller` on `f`
 * and `t`, `privateLinkOriginFilterForCaller` on `l`, all the same page policy). A caller whose policy is wider than the
 * store's refuses (private-provenance.ts), and so does one the store cannot model (`refuseUnmodelledLineage`).
 * `requireSafeChunks` and `takesHoldersAllowList` (the rest of readPolicyOpts) gate chunk and take reads only;
 * engine-sql's link reads never read them, so the store ignores them too. With no policy the store gets exactly the
 * source filter, the page and the temporal option.
 */
async function readLinks(brain: StoreBrain, member: 'getLinks' | 'getBacklinks', slug: string,
  opts: LinkReadScope | undefined): Promise<Link[]> {
  const o = takeOptions(member, opts, ['sourceId', 'sourceIds', 'temporal', 'page', 'excludePrivate', 'includeRederiveHidden'], ['requireSafeChunks', 'takesHoldersAllowList']);
  checkTemporalDates((o.page as LinkReadPage | undefined)?.relationship?.policy);
  const { excludePrivate: _asked, ...rest } = o;
  const excludePrivate = storePagePolicy(member, o.excludePrivate, CALLER_RECORD);
  await refuseUnmodelledLineage(brain, member, excludePrivate as StorePrivacyPolicy | undefined, { slug });
  const scope = { ...rest, ...(excludePrivate ? { excludePrivate } : {}) };
  const rows: Link[] = await storeCall({ member, slug }, () => member === 'getLinks' ? brain.getLinks(slug, scope) : brain.getBacklinks(slug, scope));
  const temporal = (o.page as LinkReadPage | undefined)?.count ? undefined : o.temporal as EdgeTemporalOpts | undefined;
  return temporal ? rows.map(r => annotateTemporalRow(r, temporal.asOf)) : rows;
}
