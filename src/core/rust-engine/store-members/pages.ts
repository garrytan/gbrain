/** Page members (BrainEngine getPage .. resolveSlugs, softDeletePage, restorePage, deletePage). */
import type { PageSnapshot } from '../../page-state/types.ts';
import type { PageWriteOptions, PageSnapshotOptions } from '../../page-state/types.ts';
import type { GetPageOpts, Page, PageFilters, PageInput, PageReadScope } from '../../types.ts';
import { toGetPage, toListPage, toPutPage, withIsoDates } from '../store-codec.ts';
import { overlayStoreSnapshot, storeNormalizer, type StoreSnapshot } from '../snapshot-overlay.ts';
import { assertOriginUnclaimed, sourceOriginScope } from '../../persistence/origin-guard.ts';
import type { SyncOriginScope } from '../../persistence/sync-origin.ts';
import type { BrainEngine } from '../../engine.ts';
import type { RustEngine } from '../../rust-engine.ts';
import { validateSlug, currentStoredSlug, normalizeSlug } from '../../utils.ts';
import { isRevisionRejection, mapStoreError } from '../store-errors.ts';
import type { StoreBrain } from '../store.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { PAGE_ROWS_CALLER, pageReadOpts, inNonOwnerMemberSession, refuseUnmodelledLineage, storeFoldersUnseeded, storePagePolicy, type PagePolicyOpts, type StorePrivacyPolicy } from './private-provenance.ts';

const READ_SCOPE = ['sourceId', 'sourceIds', 'includeDeleted', 'excludePrivate', 'resolveAlias', 'requireUnambiguous',
  'requireLiveSource', 'preserveExactIdentity'] as const;

/**
 * The store scope of a page read: `excludePrivate` becomes the page policy (`privatePagesFilterForCaller('p')`, with the
 * caller's reader identity and private-readable grant), under which a hidden page reads as missing. `getPage` and
 * `listPages` pass the opt-in of the shadow-compared page reads (`pageReadOpts(brain, PAGE_ROWS_CALLER)`,
 * private-provenance.ts): on a seeded store they serve a remote caller's plain record only on an unrestricted brain and
 * refuse every other caller by name; a store that holds its brain serves them from its own folder rules.
 */
function pageScope(member: string, opts: object | undefined, allowed: readonly string[], ignored: readonly string[] = [],
  policyOpts: PagePolicyOpts = { callerReaders: true }, inWriteTransaction = false): Record<string, unknown> {
  const scope = takeOptions(member, opts, allowed, ignored);
  // A non-owner member's session reads under the caller's page policy even when the call leaves `excludePrivate` out or
  // sends false — outside the caller's write transaction. A read inside that transaction answers the raw row, as the
  // SQL engines' readPageSnapshot in a transaction does: the write's own read-back (the row it just saved) must see the
  // row even when the caller's read policy hides it, and the transaction's own checks decide what it keeps.
  if (!inWriteTransaction && inNonOwnerMemberSession()) scope.excludePrivate = true;
  if ('excludePrivate' in scope) scope.excludePrivate = storePagePolicy(member, scope.excludePrivate, policyOpts) ?? null;
  return scope;
}

/**
 * PGLite reads a page by its exact stored spelling. The store lowercases the slug it is asked for, so a slug with capitals
 * would find the lowercase page that PGLite's exact read misses (and `get` would add `resolved_slug`). A write stores the
 * slug lowercased, so such a read answers nothing, as on PGLite, once its options pass. A seeded store (or a brain swapped
 * from PGLite/Postgres) can hold a page under that exact spelling (seed/core.rs keeps the stored slug), and the store serves
 * that row byte-identically: the read looks the one exact key up (`exactSlug`, in each source of the scope, as the ordinary
 * read does) and answers it under the caller's scope and page policy, or answers nothing when no page holds that spelling —
 * never the lowercase page for it (chooseSpelling in ops/slug-params.ts does not try another spelling after it either).
 */
const hasCapitals = (slug: string) => slug !== slug.toLowerCase();

async function capitalRead(brain: StoreBrain, member: string, slug: string, scope: Record<string, unknown>): Promise<StoreSnapshot | null> {
  // The caller's scope and page policy apply (a hidden or deleted page reads as missing, as the ordinary read does), and
  // the exact key only is read: a capital spelling never answers its lowercase look-alike.
  return storeCall({ member, slug }, () => brain.readPageSnapshot(slug, { ...scope, exactSlug: true }));
}

export const readPageSnapshot: StoreMember<[slug: string, opts?: PageSnapshotOptions], PageSnapshot | null> = async function readPageSnapshot(this: RustEngine, brain, slug, opts) {
  // The exact-slug read judges its page by the page policy of `page_hidden`, which reads an audience of several identities.
  // Inside the caller's write transaction the read answers the raw row (pageScope above), so the write's own read-back
  // sees the row it saved whatever the caller's read policy says about it.
  const scope = pageScope('readPageSnapshot', opts, READ_SCOPE, [], { callerReaders: true, audience: true }, this._txScope?.writeTransaction === true);
  const snapshot: StoreSnapshot | null = hasCapitals(slug)
    ? await capitalRead(brain, 'readPageSnapshot', slug, scope)
    : await storeCall({ member: 'readPageSnapshot', slug }, () => brain.readPageSnapshot(slug, scope));
  return snapshot === null ? null : overlayStoreSnapshot(storeNormalizer(brain), { ...snapshot, page: toGetPage(snapshot.page) });
};

/** readPolicyOpts keys the page SQL never reads (page-state/snapshot.ts, engine-sql/pages.ts listPages). */
const UNREAD_POLICY_KEYS = ['requireSafeChunks', 'takesHoldersAllowList'] as const;

/**
 * `getPage` reads the snapshot (pglite-engine.ts `getPage` → page-state/snapshot.ts). `excludePrivate` is the page
 * policy the snapshot SQL adds (`privatePagesFilterForCaller('p')`); a caller whose policy is wider than the store's
 * refuses (private-provenance.ts). `readPolicyOpts` (get_write_attribution) also passes `requireSafeChunks` and
 * `takesHoldersAllowList`; the SQL page read reads neither (they fence chunk and take reads, not the page row), and the
 * store ignores them too. The snapshot's withdrawals and the source's `*` purges are overlaid on the text as PGLite
 * does (snapshot-overlay.ts). A store that holds its brain serves that overlaid text with or without `excludePrivate`; a
 * seeded store (the shadow's) still refuses a read under `excludePrivate` (`withdrawal_overlay`) when the snapshot names
 * either: the shadow compares that read against a primary the store's ledger rows may not match. A read without
 * `excludePrivate` returns the overlaid text.
 */

export const getPage: StoreMember<[slug: string, opts?: GetPageOpts], Page | null> = async (brain, slug, opts) => {
  const scope = pageScope('getPage', opts, READ_SCOPE, UNREAD_POLICY_KEYS, pageReadOpts(brain, PAGE_ROWS_CALLER));
  const excludePrivate = (scope.excludePrivate ?? undefined) as StorePrivacyPolicy | undefined;
  await refuseUnmodelledLineage(brain, 'getPage', excludePrivate, { slug });
  const snapshot: StoreSnapshot | null = hasCapitals(slug)
    ? await capitalRead(brain, 'getPage', slug, scope)
    : await storeCall({ member: 'getPage', slug }, () => brain.readPageSnapshot(slug, scope));
  if (excludePrivate && storeFoldersUnseeded(brain) && snapshot !== null && ((snapshot.withdrawals ?? []).length > 0 || (snapshot.globalPurges?.count ?? 0) > 0)) {
    refuseMember('getPage', 'excludePrivate on a page with withdrawals or purges: the shadow does not compare the overlaid text', 'withdrawal_overlay');
  }
  return snapshot === null ? null : (await overlayStoreSnapshot(storeNormalizer(brain), { ...snapshot, page: toGetPage(snapshot.page) })).page;
};

/** The revision the page has now, for the error a rejected revision check throws. `null` when there is no page. */
async function currentRevision(brain: StoreBrain, slug: string, sourceId: string | undefined): Promise<string | null> {
  const snapshot = await brain.readPageSnapshot(slug, { sourceId, includeDeleted: true, exactSlug: true }).catch(() => null);
  return snapshot?.revision ?? null;
}

export const putPage = async function putPage(this: RustEngine, brain: StoreBrain, slug: string, page: PageInput, opts?: PageWriteOptions): Promise<Page> {
  const options = takeOptions('putPage', opts, ['sourceId', 'allowEmptyOverwrite', 'expectedRevision', 'force', 'contextualRetrieval'], ['inline']);
  const sourceId = options.sourceId as string | undefined;
  // The store refuses a second live page of the source that records `source_path`, comparing paths as written. A source-root
  // source below its repository root also has the legacy repository-root spelling of each path, which only the files on disk
  // can settle (sameSyncOrigin). While managed mode is held (this engine does not report managed_persistence) such a source's
  // path is not written here. Where it is served, the origin guard the SQL engines run inside putPage (assertOriginUnclaimed,
  // on the typed origin reads) runs in the write's own transaction first.
  if (page.source_path) {
    const scope = await legacyOriginScope(brain, sourceId ?? 'default');
    if (scope?.scope) {
      if (!this.capabilities.has('managed_persistence')) refuseMember('putPage', 'source_path in a source-root source below its repository root');
      if (!this._txScope) return this.transaction(tx => tx.putPage(slug, page, opts));
      await assertOriginUnclaimed(this as unknown as BrainEngine, { sourceId: sourceId ?? 'default', slug: validateSlug(slug), sourcePath: page.source_path, revive: true, scope });
    }
  }
  // takeOptions drops an undefined `expectedRevision` (no check) and keeps `null` (the page must not exist); the store tells them apart.
  // A write running under `withStoredSlug` (an existing-page write the journal replays) addresses
  // the page held under the exact spelling, as the SQL engines' validateSlug keeps the scope's
  // spelling; every other putPage stores the normal form (the store's exact_slug is absent).
  const exactSlug = currentStoredSlug() === slug;
  try {
    return toPutPage(await brain.putPage(slug, withIsoDates(page), { ...options, index: false, ...(exactSlug ? { exactSlug: true } : {}) }));
  } catch (error) {
    // The revision the SQL engines report is the one at the key validateSlug chose.
    const current = isRevisionRejection(error) ? await currentRevision(brain, exactSlug ? slug : normalizeSlug(slug), sourceId) : null;
    throw mapStoreError(error, { member: 'putPage', slug, sourceId, expectedRevision: opts?.expectedRevision, currentRevision: current });
  }
};

async function legacyOriginScope(brain: StoreBrain, sourceId: string): Promise<SyncOriginScope | undefined> {
  const sources: Array<{ id: string; local_path: string | null; config: Record<string, unknown> }> =
    await storeCall({ member: 'putPage', sourceId }, () => brain.listAllSources({ includeArchived: true }));
  const source = sources.find((row) => row.id === sourceId);
  return source ? sourceOriginScope(sourceId, source.local_path, source.config?.slug_root_mode) : undefined;
}

export const deletePage: StoreMember<[slug: string, opts?: { sourceId?: string; ifUnchanged?: { revision: string | null; contentHash: string | null } }], void> = async (brain, slug, opts) => {
  const scope = takeOptions('deletePage', opts, ['sourceId', 'ifUnchanged']);
  await storeCall({ member: 'deletePage', slug }, () => brain.deletePage(slug, scope));
};

export const softDeletePage: StoreMember<[slug: string, opts?: { sourceId?: string }], { slug: string } | null> = async (brain, slug, opts) => {
  const scope = takeOptions('softDeletePage', opts, ['sourceId']);
  return storeCall({ member: 'softDeletePage', slug }, () => brain.softDeletePage(slug, scope));
};

export const restorePage: StoreMember<[slug: string, opts?: { sourceId?: string }], boolean> = async (brain, slug, opts) => {
  const scope = takeOptions('restorePage', opts, ['sourceId']);
  return storeCall({ member: 'restorePage', slug }, () => brain.restorePage(slug, scope));
};

const LIST_FILTERS = ['type', 'tag', 'limit', 'offset', 'updated_after', 'updatedAfterKeyset', 'slugAfter', 'slugPrefix',
  'excludeSlugPrefixes', 'includeDeleted', 'sort', 'sourceId', 'sourceIds', 'excludePrivate', 'listColumnsOnly', 'omitBodies'] as const;

/**
 * A page as PGLite's `listPages({ listColumnsOnly: true })` row reads: only the list columns (id, source, slug, type,
 * title, dates, effective date, a segmented body's storage and size), with a blank body and timeline and empty
 * frontmatter. `content_hash` and `emotional_weight` are present and undefined, as rowToPage leaves them when the list
 * columns omit them. Every other page field is absent.
 */
function listColumns(page: Page, keepFrontmatter = false): Page {
  const { id, source_id, slug, type, title, created_at, updated_at, updated_at_iso, deleted_at, effective_date,
    effective_date_source, body_storage, body_bytes } = page;
  return {
    id, source_id, slug, type, title, compiled_truth: '', timeline: '', frontmatter: keepFrontmatter ? page.frontmatter : {}, content_hash: undefined,
    emotional_weight: undefined, created_at, updated_at,
    ...(updated_at_iso !== undefined && { updated_at_iso }),
    ...(deleted_at !== undefined && { deleted_at }),
    ...(effective_date !== undefined && { effective_date }),
    ...(effective_date_source !== undefined && { effective_date_source }),
    ...(body_storage === 'segmented' && { body_storage, body_bytes }),
  };
}

export const listPages: StoreMember<[filters?: PageFilters], Page[]> = async (brain, filters) => {
  // The store reads whole pages; `listColumnsOnly` keeps PGLite's list projection of each (listColumns), and `omitBodies`
  // (#10302, household scans) the same projection with the frontmatter kept. `excludePrivate` is the page policy of
  // engine-sql/pages.ts (`privatePagesFilterForCaller('p')`); a caller whose policy is wider than the store's refuses
  // (private-provenance.ts). `requireSafeChunks` and `takesHoldersAllowList` (readPolicyOpts) fence chunk and take reads,
  // and the SQL page list reads neither, so they change nothing here, as on getPage.
  const { listColumnsOnly, omitBodies, ...options } = pageScope('listPages', filters, LIST_FILTERS, UNREAD_POLICY_KEYS, pageReadOpts(brain, PAGE_ROWS_CALLER));
  await refuseUnmodelledLineage(brain, 'listPages', (options.excludePrivate ?? undefined) as StorePrivacyPolicy | undefined);
  const pages: Page[] = await storeCall({ member: 'listPages' }, () => brain.listPages(options));
  return pages.map((page) => (listColumnsOnly === true ? listColumns(toListPage(page))
    : omitBodies === true ? listColumns(toListPage(page), true) : toListPage(page)));
};

/**
 * An exact live slug first, otherwise up to five trigram-similar titles or slugs containing the name, as PGLite
 * ranks them (the store's `pg_trgm` port: same similarity, same 0.3 threshold, ties by slug then source).
 */
export const resolveSlugs: StoreMember<[partial: string, opts?: PageReadScope], string[]> = async (brain, partial, opts) => {
  // PGLite's resolveSlugs reads only the source scope and excludePrivate; the rest of a read policy has no effect there.
  const scope = pageScope('resolveSlugs', opts, ['sourceId', 'sourceIds', 'excludePrivate'], ['requireSafeChunks', 'takesHoldersAllowList', 'minTrust', 'suppressFlagged']);
  const found: string[] = await storeCall({ member: 'resolveSlugs' }, () => brain.resolveSlugs(partial, scope));
  return found;
};
