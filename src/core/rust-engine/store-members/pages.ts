import { overlayStoreSnapshot } from '../snapshot-overlay.ts';
import { storeNormalizer } from '../snapshot-overlay.ts';
import type { StoreSnapshot } from '../snapshot-overlay.ts';
import type { PagePolicyOpts } from './private-provenance.ts';
/** Page members (BrainEngine getPage .. resolveSlugs, softDeletePage, restorePage, deletePage). */
import type { PageSnapshot } from '../../page-state/types.ts';
import type { PageWriteOptions, PageSnapshotOptions } from '../../page-state/types.ts';
import type { GetPageOpts, Page, PageFilters, PageInput, PageReadScope } from '../../types.ts';
import { toGetPage, toListPage, toPutPage, withIsoDates } from '../store-codec.ts';
import { sourceOriginScope } from '../../persistence/origin-guard.ts';
import { isRevisionRejection, mapStoreError } from '../store-errors.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { PAGE_ROWS_CALLER, refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

const READ_SCOPE = ['sourceId', 'sourceIds', 'includeDeleted'
,
 'excludePrivate', 'resolveAlias', 'requireUnambiguous',
  'requireLiveSource', 'preserveExactIdentity'
] as const;
/** readPolicyOpts keys the page SQL never reads (page-state/snapshot.ts, engine-sql/pages.ts listPages). */
const UNREAD_POLICY_KEYS = ['requireSafeChunks', 'takesHoldersAllowList'] as const;

export const readPageSnapshot: StoreMember<[slug: string, opts?: PageSnapshotOptions], PageSnapshot | null> = async (brain, slug, opts) => {
  // The exact-slug read judges its page by the page policy of `page_hidden`, which reads an audience of several identities.
  const scope = pageScope('readPageSnapshot', opts, READ_SCOPE, [], { callerReaders: true, audience: true });
  if (hasCapitals(slug)) return capitalRead(brain, 'readPageSnapshot', slug, scope);
  const snapshot: StoreSnapshot | null = await storeCall({ member: 'readPageSnapshot', slug }, () => brain.readPageSnapshot(slug, scope));
  return snapshot === null ? null : overlayStoreSnapshot(storeNormalizer(brain), { ...snapshot, page: toGetPage(snapshot.page) });
};

/**
 * `getPage` reads the snapshot (pglite-engine.ts `getPage` → page-state/snapshot.ts). `excludePrivate` is the page
 * policy the snapshot SQL adds (`privatePagesFilterForCaller('p')`); a caller whose policy is wider than the store's
 * refuses (private-provenance.ts). PGLite overlays the page's withdrawals and the source's `*` purges on the text it
 * returns; this member does not, so a read under `excludePrivate` refuses when the snapshot names either, rather than
 * return text a withdrawal hides. A read without `excludePrivate` still returns the stored text, as before.
 */
export const getPage: StoreMember<[slug: string, opts?: GetPageOpts], Page | null> = async (brain, slug, opts) => {
  const scope = takeOptions('getPage', opts, READ_SCOPE, ['excludePrivate', ...UNREAD_POLICY_KEYS]);
  const excludePrivate = storePagePolicy('getPage', opts?.excludePrivate, PAGE_ROWS_CALLER);
  await refuseUnmodelledLineage(brain, 'getPage', excludePrivate, { slug });
  if (excludePrivate) scope.excludePrivate = excludePrivate;
  const snapshot: PageSnapshot | null = await storeCall({ member: 'getPage', slug }, () => brain.readPageSnapshot(slug, scope));
  if (excludePrivate && snapshot !== null && (snapshot.withdrawals.length > 0 || (snapshot.globalPurges?.count ?? 0) > 0)) {
    refuseMember('getPage', 'excludePrivate on a page with withdrawals or purges: the store does not overlay them', 'withdrawal_overlay');
  }
  return snapshot === null ? null : toGetPage(snapshot.page);
};

/** The revision the page has now, for the error a rejected revision check throws. `null` when there is no page. */
async function currentRevision(brain: StoreBrain, slug: string, sourceId: string | undefined): Promise<string | null> {
  const snapshot = await brain.readPageSnapshot(slug, { sourceId, includeDeleted: true }).catch(() => null);
  return snapshot?.revision ?? null;
}

export const putPage: StoreMember<[slug: string, page: PageInput, opts?: PageWriteOptions], Page> = async (brain, slug, page, opts) => {
  const options = takeOptions('putPage', opts, ['sourceId', 'allowEmptyOverwrite', 'expectedRevision', 'force', 'contextualRetrieval'], ['inline']);
  const sourceId = options.sourceId as string | undefined;
  // The store refuses a second live page of the source that records `source_path` (page_identity_changed), comparing
  // paths as written. A source-root source below its repository root also has the legacy repository-root spelling of
  // each path, which only the files on disk can settle (sameSyncOrigin), so such a source's path is not written here.
  if (page.source_path) await refuseLegacyOriginScope(brain, sourceId ?? 'default');
  // takeOptions drops an undefined `expectedRevision` (no check) and keeps `null` (the page must not exist); the store tells them apart.
  try {
    return toPutPage(await brain.putPage(slug, withIsoDates(page), { ...options, index: false }));
  } catch (error) {
    const current = isRevisionRejection(error) ? await currentRevision(brain, slug.toLowerCase(), sourceId) : null;
    throw mapStoreError(error, { member: 'putPage', slug, sourceId, expectedRevision: opts?.expectedRevision, currentRevision: current });
  }
};

async function refuseLegacyOriginScope(brain: StoreBrain, sourceId: string): Promise<void> {
  const sources: Array<{ id: string; local_path: string | null; config: Record<string, unknown> }> =
    await storeCall({ member: 'putPage', sourceId }, () => brain.listAllSources({ includeArchived: true }));
  const source = sources.find((row) => row.id === sourceId);
  const scope = source ? sourceOriginScope(sourceId, source.local_path, source.config?.slug_root_mode) : undefined;
  if (scope?.scope) refuseMember('putPage', 'source_path in a source-root source below its repository root');
}

export const deletePage: StoreMember<[slug: string, opts?: { sourceId?: string }], void> = async (brain, slug, opts) => {
  await storeCall({ member: 'deletePage', slug }, () => brain.deletePage(slug, takeOptions('deletePage', opts, ['sourceId'])));
};

export const softDeletePage: StoreMember<[slug: string, opts?: { sourceId?: string }], { slug: string } | null> = (brain, slug, opts) =>
  storeCall({ member: 'softDeletePage', slug }, () => brain.softDeletePage(slug, takeOptions('softDeletePage', opts, ['sourceId'])));

export const restorePage: StoreMember<[slug: string, opts?: { sourceId?: string }], boolean> = (brain, slug, opts) =>
  storeCall({ member: 'restorePage', slug }, () => brain.restorePage(slug, takeOptions('restorePage', opts, ['sourceId'])));

const LIST_FILTERS = ['type', 'tag', 'limit', 'offset', 'updated_after', 'updatedAfterKeyset', 'slugAfter', 'slugPrefix',
  'excludeSlugPrefixes', 'includeDeleted', 'sort', 'sourceId', 'sourceIds'] as const;

export const listPages: StoreMember<[filters?: PageFilters], Page[]> = async (brain, filters) => {
  // `listColumnsOnly` blanks the body and timeline in PGLite's rows, which the store does not do, so it refuses.
  // `excludePrivate` is the page policy of engine-sql/pages.ts (`privatePagesFilterForCaller('p')`); a caller whose
  // policy is wider than the store's refuses (private-provenance.ts).
  const options = takeOptions('listPages', filters, LIST_FILTERS, ['excludePrivate', ...UNREAD_POLICY_KEYS]);
  const excludePrivate = storePagePolicy('listPages', filters?.excludePrivate === true, PAGE_ROWS_CALLER);
  await refuseUnmodelledLineage(brain, 'listPages', excludePrivate);
  if (excludePrivate) options.excludePrivate = excludePrivate;
  const pages: Page[] = await storeCall({ member: 'listPages' }, () => brain.listPages(options));
  return pages.map((page) => toListPage(page));
};

/**
 * PGLite answers an exact live slug first and otherwise ranks titles and slugs by trigram similarity. The store has the
 * exact half; a name it cannot find exactly is refused, since "no exact page" is not "nothing resembles it".
 */
export const resolveSlugs: StoreMember<[partial: string, opts?: PageReadScope], string[]> = async (brain, partial, opts) => {
  const found: string[] = await storeCall({ member: 'resolveSlugs' }, () => brain.resolveSlugs(partial, takeOptions('resolveSlugs', opts, ['sourceId', 'sourceIds'])));
  if (found.length === 0) refuseMember('resolveSlugs', 'a name with no exact page needs trigram matching');
  return found;
};



/**
 * The store scope of a page read: `excludePrivate` becomes the page policy (`privatePagesFilterForCaller('p')`, with the
 * caller's reader identity and private-readable grant), under which a hidden page reads as missing. `getPage` and
 * `listPages` pass `PAGE_ROWS_CALLER`, the opt-in of the shadow-compared page reads (private-provenance.ts): on a seeded
 * store they serve a remote caller's plain record only on an unrestricted brain and refuse every other caller by name.
 */
function pageScope(member: string, opts: object | undefined, allowed: readonly string[], ignored: readonly string[] = [],
  policyOpts: PagePolicyOpts = { callerReaders: true }): Record<string, unknown> {
  const scope = takeOptions(member, opts, allowed, ignored);
  if ('excludePrivate' in scope) scope.excludePrivate = storePagePolicy(member, scope.excludePrivate, policyOpts) ?? null;
  return scope;
}


/**
 * PGLite reads a page by its exact stored spelling. The store lowercases the slug it is asked for, so a slug with capitals
 * would find the lowercase page that PGLite's exact read misses (and `get` would add `resolved_slug`). A write stores the
 * slug lowercased, so such a read answers nothing, as on PGLite, once its options pass. A seeded store can still hold a
 * page under that exact spelling (seed/core.rs keeps the stored slug). The read looks that one key up (`exactSlug`, in
 * each source of the scope, as the ordinary read does) and refuses when it is there, in any deleted state, so a put or an
 * existing-page write by that spelling stops before it writes a lowercase twin beside the page (legacy-slug-put.ts), and
 * a read never answers the lowercase page for it (the refusal is final: chooseSpelling in ops/slug-params.ts does not
 * try another spelling after it).
 */
const hasCapitals = (slug: string) => slug !== slug.toLowerCase();


async function capitalRead(brain: StoreBrain, member: string, slug: string, scope: Record<string, unknown>): Promise<null> {
  // The caller's scope and page policy apply: a page it may not read stays unseen, so the refusal never tells it one exists.
  const held: StoreSnapshot | null = await storeCall({ member, slug }, () =>
    brain.readPageSnapshot(slug, { ...scope, includeDeleted: true, exactSlug: true }));
  if (held !== null) refuseMember(member, 'a page stored under a spelling with capitals');
  return null;
}
