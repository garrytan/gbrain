/** Page members (BrainEngine getPage .. resolveSlugs, softDeletePage, restorePage, deletePage). */
import type { PageSnapshot } from '../../page-state/types.ts';
import type { PageWriteOptions, PageSnapshotOptions } from '../../page-state/types.ts';
import type { GetPageOpts, Page, PageFilters, PageInput, PageReadScope } from '../../types.ts';
import { toGetPage, toListPage, toPutPage, withIsoDates } from '../store-codec.ts';
import { sourceOriginScope } from '../../persistence/origin-guard.ts';
import { isRevisionRejection, mapStoreError } from '../store-errors.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { rowToPage } from '../../utils.ts';
import { PAGE_ROWS_CALLER, callerTiers, refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

const READ_SCOPE = ['sourceId', 'sourceIds', 'includeDeleted'] as const;
/** The snapshot read's own options (page-state/snapshot.ts), as the store's ReadScope reads them. */
const SNAPSHOT_SCOPE = ['sourceId', 'sourceIds', 'includeDeleted', 'resolveAlias', 'requireUnambiguous', 'requireLiveSource', 'preserveExactIdentity'] as const;
/** readPolicyOpts keys the page SQL never reads (page-state/snapshot.ts, engine-sql/pages.ts listPages). */
const UNREAD_POLICY_KEYS = ['requireSafeChunks', 'takesHoldersAllowList'] as const;

/**
 * `readPageSnapshot` reads the snapshot (page-state/snapshot.ts). `excludePrivate` is the page policy the snapshot
 * SQL adds (`privatePagesFilterForCaller('p')`), applied by the store's own policy (private-provenance.ts, the same
 * tiers as `getPage`); under it the snapshot reports only the world-visible withdrawals and purges, as the SQL does.
 * A caller whose policy is wider than the store's models refuses, and so does a read whose lineage the store cannot
 * model, as `getPage` does.
 */
export const readPageSnapshot: StoreMember<[slug: string, opts?: PageSnapshotOptions], PageSnapshot | null> = async (brain, slug, opts) => {
  const scope = takeOptions('readPageSnapshot', opts, SNAPSHOT_SCOPE, ['excludePrivate', ...UNREAD_POLICY_KEYS]);
  const excludePrivate = await storePagePolicy(brain, 'readPageSnapshot', opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, PAGE_ROWS_CALLER));
  await refuseUnmodelledLineage(brain, 'readPageSnapshot', excludePrivate, { slug });
  if (excludePrivate) scope.excludePrivate = excludePrivate;
  const snapshot: PageSnapshot | null = await storeCall({ member: 'readPageSnapshot', slug }, () => brain.readPageSnapshot(slug, scope));
  // The store returns the page's stored text, not the text the SQL engines overlay a withdrawn or purged claim out of,
  // so a caller read on a page that holds either refuses, exactly as `getPage` does.
  if (excludePrivate && snapshot !== null && (snapshot.withdrawals.length > 0 || (snapshot.globalPurges?.count ?? 0) > 0)) {
    refuseMember('readPageSnapshot', 'excludePrivate on a page with withdrawals or purges: the store does not overlay them', 'withdrawal_overlay');
  }
  return snapshot === null ? null : { ...snapshot, page: toGetPage(snapshot.page) };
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
  const excludePrivate = await storePagePolicy(brain, 'getPage', opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, PAGE_ROWS_CALLER));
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

export const deletePage: StoreMember<[slug: string, opts?: { sourceId?: string; ifUnchanged?: { revision: string | null; contentHash: string | null } }], void> = async (brain, slug, opts) => {
  await storeCall({ member: 'deletePage', slug }, () => brain.deletePage(slug, takeOptions('deletePage', opts, ['sourceId', 'ifUnchanged'])));
};

export const softDeletePage: StoreMember<[slug: string, opts?: { sourceId?: string }], { slug: string } | null> = (brain, slug, opts) =>
  storeCall({ member: 'softDeletePage', slug }, () => brain.softDeletePage(slug, takeOptions('softDeletePage', opts, ['sourceId'])));

export const restorePage: StoreMember<[slug: string, opts?: { sourceId?: string }], boolean> = (brain, slug, opts) =>
  storeCall({ member: 'restorePage', slug }, () => brain.restorePage(slug, takeOptions('restorePage', opts, ['sourceId'])));

const LIST_FILTERS = ['type', 'tag', 'limit', 'offset', 'updated_after', 'updatedAfterKeyset', 'slugAfter', 'slugPrefix',
  'excludeSlugPrefixes', 'includeDeleted', 'sort', 'sourceId', 'sourceIds'] as const;

/** The columns PGLite's `listColumnsOnly` SELECT names (engine-sql/pages.ts listPages), in its order. */
const LIST_COLUMNS = ['id', 'source_id', 'slug', 'type', 'page_kind', 'title', 'created_at', 'updated_at', 'deleted_at',
  'effective_date', 'effective_date_source'] as const;

/**
 * `listColumnsOnly` is PGLite's list projection: the columns above, an empty body, timeline and frontmatter, and
 * `updated_at_iso`, mapped by `rowToPage`. The store's full row is cut to the same columns and mapped by the same
 * `rowToPage`, so the keys and values match. A segmented page needs `body_bytes`, which the store does not send, so a
 * list that holds one refuses.
 */
function toListColumnsPage(page: Record<string, unknown>): Page {
  if (page.compiled_truth === null || page.timeline === null) refuseMember('listPages', 'listColumnsOnly on a segmented page: the store does not send body_bytes');
  return rowToPage({ ...Object.fromEntries(LIST_COLUMNS.map((column) => [column, page[column]])), body_storage: 'inline',
    compiled_truth: '', timeline: '', frontmatter: {}, updated_at_iso: page.updated_at_iso });
}

export const listPages: StoreMember<[filters?: PageFilters], Page[]> = async (brain, filters) => {
  // `excludePrivate` is the page policy of engine-sql/pages.ts (`privatePagesFilterForCaller('p')`); a caller whose
  // policy is wider than the store's refuses (private-provenance.ts).
  const options = takeOptions('listPages', filters, LIST_FILTERS, ['excludePrivate', 'listColumnsOnly', ...UNREAD_POLICY_KEYS]);
  const excludePrivate = await storePagePolicy(brain, 'listPages', filters?.excludePrivate === true, await callerTiers(brain, filters?.excludePrivate, PAGE_ROWS_CALLER));
  await refuseUnmodelledLineage(brain, 'listPages', excludePrivate);
  if (excludePrivate) options.excludePrivate = excludePrivate;
  const pages: Page[] = await storeCall({ member: 'listPages' }, () => brain.listPages(options));
  return filters?.listColumnsOnly === true ? pages.map((page) => toListColumnsPage(page as unknown as Record<string, unknown>)) : pages.map((page) => toListPage(page));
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
