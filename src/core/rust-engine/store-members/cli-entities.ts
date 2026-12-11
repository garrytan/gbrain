import type { RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery,SiblingCandidateRow } from '../../engine-sql/entity-reads.ts';
import { refuseMember } from './common.ts';
import { refuseUnmodelledLineage, retirementHopPolicy, storeNativeCached, storePagePolicy } from './private-provenance.ts';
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
  const excludePrivate = await storePagePolicy(brain, 'readIdentitySiblingCandidates', opts.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readIdentitySiblingCandidates', excludePrivate ?? undefined);
  return storeCall({ member: 'readIdentitySiblingCandidates', sourceId }, () => brain.readIdentitySiblingCandidates(sourceId, {
    types: [...q.types], subject: q.subject, limit: Math.max(0, Math.floor(q.limit)), excludeQuarantined: opts.excludeQuarantined === true,
    excludePrivate: excludePrivate ?? null }));
};

export const readSiblingGroupRows: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }], SiblingCandidateRow[]> = async (brain, sourceId, slugs, opts) => {
  const taken = takeOptions('readSiblingGroupRows', opts, ['excludePrivate']);
  const excludePrivate = await storePagePolicy(brain, 'readSiblingGroupRows', taken.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readSiblingGroupRows', excludePrivate ?? undefined, {slug: slugs[0]});
  return storeCall({ member: 'readSiblingGroupRows', sourceId }, () => brain.readSiblingGroupRows(sourceId, [...slugs], excludePrivate ?? null));
};

export const findExactSlug: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }], string | null> = (brain, sourceId, slugs, opts) =>
  storeCall({ member: 'findExactSlug', sourceId }, () => brain.findExactSlug(sourceId, [...slugs], opts?.retired ?? null));

export const readRetirementHop: StoreMember<[sourceId: string, slug: string, privacy: RetirementPrivacy], RetirementHopRow | null> =
  async (brain, sourceId, slug, privacy) => {
    const policy = await retirementHopPolicy(brain, privacy);
    await refuseUnmodelledLineage(brain, 'readRetirementHop', policy, { slug });
    // The callerless member-access hop ignores the comparison stamp (a named limit): after the lineage guard, it
    // fails closed by name on every unstamped non-native store, whatever the caller's restricted bit — a
    // restricted:false record must not open a seeded copy's empty rulebook either.
    if (privacy === 'member_access' && (!brain || (await storeNativeCached(brain)) !== true)) {
      refuseMember('readRetirementHop', 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
    }
    return storeCall({ member: 'readRetirementHop', slug, sourceId }, () => brain.readRetirementHop(sourceId, slug, policy ?? null));
  };

export const readPageChunkerVersion: StoreMember<[pageId: number], { chunker_version: number | null } | null> =
  async (brain, pageId) =>
    (await storeCall({ member: 'readPageChunkerVersion' }, () => brain.readPageChunkerVersion(pageId)) as { chunker_version: number | null } | null) ?? null;
