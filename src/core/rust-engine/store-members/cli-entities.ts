import type { FuzzyEntityCandidateRow, PrefixCandidateQuery, PrefixCandidateRow, PrefixTitleRow, RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery,SiblingCandidateRow } from '../../engine-sql/entity-reads.ts';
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

/** The store returns the matches in slug byte order; Postgres states no order (`LIMIT 2` with no `ORDER BY`). */
export const findExactBasenameCandidates: StoreMember<[sourceId: string, slugs: readonly string[]], string[]> = (brain, sourceId, slugs) =>
  storeCall({ member: 'findExactBasenameCandidates', sourceId }, () => brain.findExactBasenameCandidates(sourceId, [...slugs]));

/** entities/resolve.ts: the live pages among the slugs, retired or not, each once. */
export const readLiveSlugs: StoreMember<[sourceId: string, slugs: readonly string[]], string[]> = (brain, sourceId, slugs) =>
  storeCall({ member: 'readLiveSlugs', sourceId }, () => brain.readLiveSlugs(sourceId, [...slugs], null)) as Promise<string[]>;

/** entities/resolve.ts: the prefix candidates with their connection counts; one pattern caps at five, a list at ten. */
export const readPrefixCandidates: StoreMember<[sourceId: string, q: PrefixCandidateQuery], PrefixCandidateRow[]> = (brain, sourceId, q) => {
  const taken = takeOptions('readPrefixCandidates', q, ['patterns', 'pattern']);
  if (('patterns' in taken) === ('pattern' in taken)) refuseMember('readPrefixCandidates', 'one of pattern or patterns');
  const patterns = 'patterns' in taken ? [...(taken.patterns as readonly string[])] : [taken.pattern as string];
  const limit = 'patterns' in taken ? 10 : 5;
  return storeCall({ member: 'readPrefixCandidates', sourceId }, () =>
    brain.readPrefixCandidates(sourceId, patterns, limit)) as Promise<PrefixCandidateRow[]>;
};

/** entities/resolve.ts: the distinct entity directories of the prefix pages, at most two. */
export const readPrefixDirs: StoreMember<[sourceId: string, patterns: readonly string[]], string[]> = (brain, sourceId, patterns) =>
  storeCall({ member: 'readPrefixDirs', sourceId }, () => brain.readPrefixDirs(sourceId, [...patterns])) as Promise<string[]>;

/** entities/resolve.ts: the prefix pages titled the bare name, ignoring case, at most three. */
export const readPrefixTitleMatches: StoreMember<[sourceId: string, patterns: readonly string[], title: string], PrefixTitleRow[]> = (brain, sourceId, patterns, title) =>
  storeCall({ member: 'readPrefixTitleMatches', sourceId }, () => brain.readPrefixTitleMatches(sourceId, [...patterns], title)) as Promise<PrefixTitleRow[]>;

/** pg_trgm `similarity` and `%` as PGLite computes them (keyword/trgm.rs); the store always has the trigram functions. */
export const findFuzzyEntityCandidates: StoreMember<[sourceId: string, title: string, fragment: string], FuzzyEntityCandidateRow[]> = (brain, sourceId, title, fragment) =>
  storeCall({ member: 'findFuzzyEntityCandidates', sourceId }, () => brain.findFuzzyEntityCandidates(sourceId, title, fragment)) as Promise<FuzzyEntityCandidateRow[]>;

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
