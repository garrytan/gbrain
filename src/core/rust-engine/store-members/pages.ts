/** Page members (BrainEngine getPage .. resolveSlugs, softDeletePage, restorePage, deletePage). */
import type { PageSnapshot } from '../../page-state/types.ts';
import type { PageWriteOptions, PageSnapshotOptions } from '../../page-state/types.ts';
import type { GetPageOpts, Page, PageFilters, PageInput, PageReadScope } from '../../types.ts';
import { toGetPage, toListPage, toPutPage, withIsoDates } from '../store-codec.ts';
import { sourceOriginScope } from '../../persistence/origin-guard.ts';
import { contentHash } from '../../utils.ts';
import { isRevisionRejection, mapStoreError } from '../store-errors.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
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

/** Where `value` holds a -0 (object keys and array indexes), which the JSON round trip below turns into 0. */
function negativeZeroPaths(value: unknown, path: Array<string | number>): Array<Array<string | number>> {
  if (Object.is(value, -0)) return [path];
  if (Array.isArray(value)) return value.flatMap((item, index) => negativeZeroPaths(item, [...path, index]));
  if (value !== null && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => negativeZeroPaths(item, [...path, key]));
  return [];
}

/**
 * The page as the SQL engines store it, for the two inputs the store cannot read the way they do:
 *  - `content_hash`, when the caller sent none, is computed here, over the text as JavaScript holds it (and marked, so the
 *    store also refuses the hash it would have computed itself, which an older brain holds its purge records under).
 *    The store only sees the text after the addon call has turned a lone surrogate into U+FFFD, so it would hash two
 *    different lone halves alike, where `contentHash` (hashing JSON that spells each lone half out) tells them apart.
 *  - the frontmatter goes through JSON as the SQL engines write it, so NaN and Infinity become null and -0 becomes 0;
 *    the addon refuses a non-finite number outright ("Failed to convert js number to serde_json::Number"). The paths of
 *    the -0 values go along, so the store can recompute the hash it used to give such a page.
 */
function sameAsSqlEngines(page: PageInput): PageInput & { content_hash_from_engine?: boolean; negative_zero_paths?: Array<Array<string | number>> } {
  const zeros = page.frontmatter ? negativeZeroPaths(page.frontmatter, []) : [];
  return {
    ...page,
    ...(page.content_hash ? {} : { content_hash: contentHash(page), content_hash_from_engine: true }),
    ...(zeros.length ? { negative_zero_paths: zeros } : {}),
    ...(page.frontmatter ? { frontmatter: JSON.parse(JSON.stringify(page.frontmatter)) } : {}),
  };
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
    return toPutPage(await brain.putPage(slug, withIsoDates(sameAsSqlEngines(page)), { ...options, index: false }));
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
  const excludePrivate = await storePagePolicy(brain, 'listPages', filters?.excludePrivate === true, await callerTiers(brain, filters?.excludePrivate, PAGE_ROWS_CALLER));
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
