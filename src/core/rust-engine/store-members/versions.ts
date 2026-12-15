import type { PurgeVersionBodyQuery, PurgeVersionBodyRow } from '../../engine-sql/segmented-purge-writes.ts';
import { LARGE_PAGE_VERSIONS_KEPT } from '../../page-body/limits.ts';

/** Page version members (BrainEngine createVersion, getVersions). getVersions serves the caller's `excludePrivate` policy. `revertToVersion` is not served: it reads pages through raw SQL. */
import type { PageVersion, GetVersionsOpts, PageVersionRows } from '../../page-state/version-types.ts';
import { toCreatedVersion, toVersion } from '../store-codec.ts';
import { isAbortedTransaction, storeErrorCode } from '../store-errors.ts';
import { refuseMember, storeCall, takeOptions, type StoreMember } from './common.ts';
import { PAGE_ROWS_CALLER, callerTiers, refuseUnmodelledLineage, storeVersionPolicy } from './private-provenance.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';

/**
 * Like the SQL engines, the store versions a segmented page by reference to its live body generation.
 * A rollback-only transaction's `invalid_state` passes through unchanged.
 */
export const createVersion: StoreMember<[slug: string, opts?: { sourceId?: string }], PageVersion> = async (brain, slug, opts) => {
  const scope = takeOptions('createVersion', opts, ['sourceId']);
  return toCreatedVersion(await storeCall({ member: 'createVersion', slug, sourceId: scope.sourceId as string | undefined },
    () => brain.createVersion(slug, scope).catch((error: unknown) => {
      if (storeErrorCode(error) === 'invalid_state' && !isAbortedTransaction(error)) refuseMember('createVersion', 'a segmented page');
      throw error;
    })));
};

export const getVersions: StoreMember<[slug: string, opts?: GetVersionsOpts<boolean>], PageVersionRows<boolean>> = async (brain, slug, opts) => {
  // `readPolicyOpts` carries these policy keys to every page read, but get_versions' SQL never reads either one.
  const scope = takeOptions('getVersions', opts, ['sourceId', 'sourceIds', 'limit', 'includeBody', 'excludePrivate'], ['requireSafeChunks', 'takesHoldersAllowList']);
  const policy = await storeVersionPolicy(brain, 'getVersions', opts?.excludePrivate, await callerTiers(brain, opts?.excludePrivate, PAGE_ROWS_CALLER));
  await refuseUnmodelledLineage(brain, 'getVersions', policy, { slug });
  scope.excludePrivate = policy ?? null;
  const rows: PageVersion[] = await storeCall({ member: 'getVersions', slug }, () => brain.getVersions(slug, scope));
  return rows.map((row) => toVersion(row)) as PageVersionRows<boolean>;
};

function requireInteger(member: string, name: string, value: number): void {
  if (!Number.isSafeInteger(value)) refuseMember(member, `a ${name} that is not an integer`);
}

export const readLatestVersionId: StoreMember<[pageId: number], number | null> = async (brain, pageId) => {
  const member = 'readLatestVersionId';
  requireInteger(member, 'page id', pageId);
  return storeCall({ member }, () => brain.readLatestVersionId(pageId));
};

export const stampVersionChangeReason: StoreMember<[spec: { pageId: number; afterVersionId: number; reason: string }], number> = async (brain, spec) => {
  const member = 'stampVersionChangeReason';
  requireInteger(member, 'page id', spec.pageId);
  requireInteger(member, 'version id', spec.afterVersionId);
  if (typeof spec.reason !== 'string') refuseMember(member, 'a reason that is not text');
  return storeCall({ member }, () => brain.stampVersionChangeReason({ pageId: spec.pageId, afterVersionId: spec.afterVersionId, reason: spec.reason }));
};

export const listPurgeVersionBodies: StoreMember<[query: PurgeVersionBodyQuery], PurgeVersionBodyRow[]> = async (brain, query) =>
  storeCall({ member: 'listPurgeVersionBodies' }, () => brain.listPurgeVersionBodies({ sourceId: query.sourceId, pageIds: [...query.pageIds],
    after: query.after, needle: query.needle, escaped: query.escaped }));

/** GST-2497: the holding-page version cap the fence fact append runs (engine-sql/version-prune.ts); answers how many it deleted. */
export const pruneHoldingPageVersions: StoreMember<[pageId: number], number> = async (brain, pageId) => {
  const member = 'pruneHoldingPageVersions';
  requireInteger(member, 'page id', pageId);
  throwIfRequestAborted(); // a cancelled request deletes no version, as the SQL arms' executor refuses each statement
  return storeCall({ member }, () => brain.pruneHoldingPageVersions(pageId));
};

/** #9737: the owner's `gbrain pages prune-history` delete of exactly the named inline versions (engine-sql/version-prune.ts); answers how many it deleted. */
export const pruneInlineVersionsById: StoreMember<[page: { pageId: number; sourceId: string; slug: string; type?: string | null; keep?: number | null }, versionIds: readonly number[]], number> = async (brain, page, versionIds) => {
  const member = 'pruneInlineVersionsById';
  requireInteger(member, 'page id', page.pageId);
  for (const versionId of versionIds) requireInteger(member, 'version id', versionId);
  throwIfRequestAborted(); // a cancelled request deletes no version, as the SQL arms' executor refuses each statement
  return storeCall({ member, sourceId: page.sourceId, slug: page.slug }, () => brain.pruneInlineVersionsById({ ...page, versionIds: [...versionIds] }));
};

/** The number of saved versions of a page (engine-sql/version-prune.ts countPageVersionRows). */
export const countPageVersionRows: StoreMember<[pageId: number], number> = async (brain, pageId) => {
  const member = 'countPageVersionRows';
  requireInteger(member, 'page id', pageId);
  return Number(await storeCall({ member }, () => brain.countPageVersionRows(pageId)));
};
