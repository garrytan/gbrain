import type { RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery,SiblingCandidateRow } from '../../engine-sql/entity-reads.ts';
import { refuseUnmodelledLineage, retirementHopPolicy, storePagePolicy } from './private-provenance.ts';
import { storeNativeCached } from './private-provenance.ts';
import { currentCallerAccess } from '../../search/private-visibility.ts';
import { refuseMember } from './common.ts';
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
    // The callerless member-access baseline still judges folder rules (the retired page's stamps and the pending
    // prefixes), and a seeded copy holds none of them: the seed copies no access_rules rows, and no fact on a copy
    // can prove the primary's rulebook empty. After the lineage guard (a marked store refuses under its own name
    // first), the hop fails closed by name instead of returning the row the copy's empty rulebook would show —
    // callerPolicy's named over-refusal: an unrestricted primary's copy would answer identically, but the copy
    // cannot know that.
    if (privacy === 'member_access' && currentCallerAccess().restricted !== false && (!brain || (await storeNativeCached(brain)) !== true)) {
      refuseMember('readRetirementHop', 'excludePrivate for a caller on a restricted brain: the store holds no folder rules', 'folder_rules_unseeded');
    }
    return storeCall({ member: 'readRetirementHop', slug, sourceId }, () => brain.readRetirementHop(sourceId, slug, policy ?? null));
  };

export const readPageChunkerVersion: StoreMember<[pageId: number], { chunker_version: number | null } | null> =
  async (brain, pageId) =>
    (await storeCall({ member: 'readPageChunkerVersion' }, () => brain.readPageChunkerVersion(pageId)) as { chunker_version: number | null } | null) ?? null;
