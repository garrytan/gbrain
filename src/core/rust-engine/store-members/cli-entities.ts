import type { CoverageCountOpts } from '../../engine-sql/entity-reads.ts';
import type { MentionDueCountAt } from '../../engine-sql/entity-reads.ts';
import type { MentionDueQuery } from '../../engine-sql/entity-reads.ts';
import type { MentionIndexRecount } from '../../engine-sql/entity-reads.ts';
import type { MentionIndexStatusRow } from '../../engine-sql/entity-reads.ts';
import type { SiblingCandidateQuery,SiblingCandidateRow } from '../../engine-sql/entity-reads.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';
/**
 * The privacy-label page reads of the import notice (BrainEngine readIgnoredPrivacyLabelPages, readLivePageFrontmatter), served by
 * gbrain-store `cli_reads::entities`.
 */
import type { IgnoredLabelPageRow } from '../../engine-sql/entity-reads.ts';
import { ignoredPrivacyLabels, SCAN_CAP } from '../../search/ignored-privacy-labels.ts';
import { storeCall, takeOptions, type StoreMember } from './common.ts';

/** The live page's type and frontmatter, or null; the store has no statement deadline, so `timeoutMs` is not read. */
export const readLivePageFrontmatter: StoreMember<[sourceId: string, slug: string, opts?: { timeoutMs?: number }], IgnoredLabelPageRow | null> =
  async (brain, sourceId, slug, opts) => {
    takeOptions('readLivePageFrontmatter', opts, [], ['timeoutMs']);
    return (await storeCall({ member: 'readLivePageFrontmatter', sourceId }, () => brain.readLivePageFrontmatter(sourceId, slug)) as IgnoredLabelPageRow | null) ?? null;
  };

/** The store returns every live labelled page with no visibility key; the label rule itself is the TypeScript twin of the SQL. */
export const readIgnoredPrivacyLabelPages: StoreMember<[sourceId: string, scope: { slugs: readonly string[] } | { since: string },
  opts?: { limit?: number; timeoutMs?: number; honorAliases?: boolean }], IgnoredLabelPageRow[]> = async (brain, sourceId, scope, opts) => {
  const taken = takeOptions('readIgnoredPrivacyLabelPages', opts, ['limit', 'honorAliases'], ['timeoutMs']);
  const limit = Math.max(0, Math.floor(typeof taken.limit === 'number' ? taken.limit : SCAN_CAP));
  const honorAliases = typeof taken.honorAliases === 'boolean' ? taken.honorAliases : true;
  const rows = await storeCall({ member: 'readIgnoredPrivacyLabelPages', sourceId }, () => brain.readIgnoredPrivacyLabelPages(sourceId,
    'slugs' in scope ? { slugs: [...new Set(scope.slugs)] } : { since: scope.since })) as IgnoredLabelPageRow[];
  return rows.filter(row => ignoredPrivacyLabels(row, { honorAliases }).length > 0).slice(0, limit);
};

export const readIdentitySiblingCandidates: StoreMember<[sourceId: string, q: SiblingCandidateQuery], SiblingCandidateRow[]> = async (brain, sourceId, q) => {
  const opts = takeOptions('readIdentitySiblingCandidates', q, ['types', 'subject', 'limit', 'excludeQuarantined', 'excludePrivate']);
  const excludePrivate = storePagePolicy('readIdentitySiblingCandidates', opts.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readIdentitySiblingCandidates', excludePrivate ?? undefined);
  return storeCall({ member: 'readIdentitySiblingCandidates', sourceId }, () => brain.readIdentitySiblingCandidates(sourceId, {
    types: [...q.types], subject: q.subject, limit: Math.max(0, Math.floor(q.limit)), excludeQuarantined: opts.excludeQuarantined === true,
    excludePrivate: excludePrivate ?? null }));
};

export const readSiblingGroupRows: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }], SiblingCandidateRow[]> = async (brain, sourceId, slugs, opts) => {
  const taken = takeOptions('readSiblingGroupRows', opts, ['excludePrivate']);
  const excludePrivate = storePagePolicy('readSiblingGroupRows', taken.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readSiblingGroupRows', excludePrivate ?? undefined, {slug: slugs[0]});
  return storeCall({ member: 'readSiblingGroupRows', sourceId }, () => brain.readSiblingGroupRows(sourceId, [...slugs], excludePrivate ?? null));
};

export const findExactSlug: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }], string | null> = (brain, sourceId, slugs, opts) =>
  storeCall({ member: 'findExactSlug', sourceId }, () => brain.findExactSlug(sourceId, [...slugs], opts?.retired ?? null));

export const readPageChunkerVersion: StoreMember<[pageId: number], { chunker_version: number | null } | null> =
  async (brain, pageId) =>
    (await storeCall({ member: 'readPageChunkerVersion' }, () => brain.readPageChunkerVersion(pageId)) as { chunker_version: number | null } | null) ?? null;



/** The mention pass's status rows (the store's mention state); a source the pass never ran on has none, and coverage counts its live pages. */
export const readMentionIndexStatus: StoreMember<[sourceIds: readonly string[]], MentionIndexStatusRow[]> = (brain, sourceIds) =>
  storeCall({ member: 'readMentionIndexStatus' }, () => brain.readMentionIndexStatus({ sourceIds: [...sourceIds] }));


/**
 * The source's live pages: the due count at a version no page state holds (-1), so every live page is due whatever the
 * pass has scanned. `excludePrivate` leaves out the pages the caller may not read (the store page policy).
 */
export const countLivePagesInSource: StoreMember<[sourceId: string, opts?: CoverageCountOpts], number> = async (brain, sourceId, opts) => {
  const taken = takeOptions('countLivePagesInSource', opts, ['excludePrivate']);
  const excludePrivate = storePagePolicy('countLivePagesInSource', taken.excludePrivate, { callerReaders: true });
  return Number(await storeCall({ member: 'countLivePagesInSource', sourceId }, () =>
    brain.countPagesDueForMentions({ sourceId, mentionVersion: -1, excludePrivate: excludePrivate ?? null })));
};


/** The source's live pages written at or after `since` that have no mention state at their content and `mentionVersion`; `excludePrivate` as above. */
export const countMentionDueSince: StoreMember<[sourceId: string, since: string, mentionVersion: number, opts?: CoverageCountOpts], number> = async (brain, sourceId, since, mentionVersion, opts) => {
  const taken = takeOptions('countMentionDueSince', opts, ['excludePrivate']);
  const excludePrivate = storePagePolicy('countMentionDueSince', taken.excludePrivate, { callerReaders: true });
  return Number(await storeCall({ member: 'countMentionDueSince', sourceId }, () =>
    brain.countMentionDueSince({ sourceId, since, mentionVersion, excludePrivate: excludePrivate ?? null })));
};


/** The compare-and-set on the source's status row's fingerprint; a source with no row is untouched. */
export const recountMentionIndexStatus: StoreMember<[sourceId: string, recount: MentionIndexRecount], void> = async (brain, sourceId, recount) => {
  const r = takeOptions('recountMentionIndexStatus', recount, ['pending', 'fingerprint', 'expectedFingerprint', 'countedAt']);
  await storeCall({ member: 'recountMentionIndexStatus', sourceId }, () =>
    brain.recountMentionIndexStatus({ sourceId, pending: r.pending, fingerprint: r.fingerprint, expectedFingerprint: r.expectedFingerprint ?? null,
      countedAt: r.countedAt ?? null }));
};


export const countPagesDueForMentions: StoreMember<[q: MentionDueQuery], number> = async (brain, q) => {
  const opts = takeOptions('countPagesDueForMentions', q, ['sourceId', 'mentionVersion', 'aliases', 'excludePrivate']);
  const excludePrivate = storePagePolicy('countPagesDueForMentions', opts.excludePrivate, { callerReaders: true });
  return Number(await storeCall({ member: 'countPagesDueForMentions', sourceId: q.sourceId ?? undefined }, () =>
    brain.countPagesDueForMentions({ sourceId: opts.sourceId ?? null, mentionVersion: opts.mentionVersion, aliases: opts.aliases ?? null,
      excludePrivate: excludePrivate ?? null })));
};


/** The due count and the store's clock reading taken with it (ISO, microseconds), for the status write's `countedAt`. */
export const countPagesDueForMentionsAt: StoreMember<[q: MentionDueQuery], MentionDueCountAt> = async (brain, q) => {
  const opts = takeOptions('countPagesDueForMentionsAt', q, ['sourceId', 'mentionVersion', 'aliases', 'excludePrivate']);
  const excludePrivate = storePagePolicy('countPagesDueForMentionsAt', opts.excludePrivate, { callerReaders: true });
  const r = await storeCall({ member: 'countPagesDueForMentionsAt', sourceId: q.sourceId ?? undefined }, () =>
    brain.countPagesDueForMentionsAt({ sourceId: opts.sourceId ?? null, mentionVersion: opts.mentionVersion, aliases: opts.aliases ?? null,
      excludePrivate: excludePrivate ?? null })) as { n: number | string; counted_at: string };
  return { n: Number(r.n), countedAt: String(r.counted_at) };
};
