/**
 * Entity and mention reads the CLI made through executeRaw (engine-sql/entity-reads.ts), answered from the store.
 *
 * The store keeps no mention-pass state: no pass time, and every live page is due, as on a PGLite brain where the pass
 * never ran. `readExtractionLagCounts` is served by the extraction members (extraction.ts). `excludePrivate` applies the page policy (private-provenance.ts `storePagePolicy`), and
 * refuses for a caller whose members, grants or lineage change it. `readRetirementHop` applies the hop's page policy
 * the same way (retirementHopPolicy).
 */
import type { TextMentionPageRow, IgnoredLabelPageRow, LivePageTypeRow, ResolverPrivacy, RetirementHopRow, RetirementPrivacy, SiblingCandidateQuery, SiblingCandidateRow } from '../../engine-sql/entity-reads.ts';
import { ignoredPrivacyLabels, SCAN_CAP } from '../../search/ignored-privacy-labels.ts';
import { storeCall, takeOptions } from './common.ts';
import type { StoreMember } from './common.ts';
import { retirementHopPolicy, storePagePolicy } from './private-provenance.ts';

export const readIdentitySiblingCandidates: StoreMember<[sourceId: string, q: SiblingCandidateQuery], SiblingCandidateRow[]> = (brain, sourceId, q) => {
  const opts = takeOptions('readIdentitySiblingCandidates', q, ['types', 'subject', 'limit', 'excludeQuarantined', 'excludePrivate']);
  const excludePrivate = storePagePolicy('readIdentitySiblingCandidates', opts.excludePrivate, { callerReaders: true });
  return storeCall({ member: 'readIdentitySiblingCandidates', sourceId }, () => brain.readIdentitySiblingCandidates(sourceId, {
    types: [...q.types], subject: q.subject, limit: Math.max(0, Math.floor(q.limit)), excludeQuarantined: opts.excludeQuarantined === true,
    excludePrivate: excludePrivate ?? null }));
};

/** mentions/siblings.ts siblingCanonical: the live pages at the slugs; the store reads the page policy as readIdentitySiblingCandidates does. */
export const readSiblingGroupRows: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { excludePrivate?: boolean }], SiblingCandidateRow[]> = (brain, sourceId, slugs, opts) => {
  const taken = takeOptions('readSiblingGroupRows', opts, ['excludePrivate']);
  const excludePrivate = storePagePolicy('readSiblingGroupRows', taken.excludePrivate, { callerReaders: true });
  return storeCall({ member: 'readSiblingGroupRows', sourceId }, () => brain.readSiblingGroupRows(sourceId, [...slugs], excludePrivate ?? null));
};

export const findExactSlug: StoreMember<[sourceId: string, slugs: readonly string[], opts?: { retired?: boolean }], string | null> = (brain, sourceId, slugs, opts) =>
  storeCall({ member: 'findExactSlug', sourceId }, () => brain.findExactSlug(sourceId, [...slugs], opts?.retired ?? null));

export const readRetirementHop: StoreMember<[sourceId: string, slug: string, privacy: RetirementPrivacy], RetirementHopRow | null> =
  (brain, sourceId, slug, privacy) => {
    const policy = retirementHopPolicy(privacy);
    return storeCall({ member: 'readRetirementHop', slug, sourceId }, () => brain.readRetirementHop(sourceId, slug, policy ?? null));
  };

/** entities/resolve.ts: the live pages among the slugs with their types, under the resolver privacy (retirementHopPolicy). */
export const readLivePageTypes: StoreMember<[sourceId: string, slugs: readonly string[], privacy: ResolverPrivacy], LivePageTypeRow[]> =
  (brain, sourceId, slugs, privacy) => {
    const policy = retirementHopPolicy(privacy, 'readLivePageTypes');
    return storeCall({ member: 'readLivePageTypes', sourceId }, () => brain.readLivePageTypes(sourceId, [...slugs], policy ?? null)) as Promise<LivePageTypeRow[]>;
  };

/** The live page's type and frontmatter, or null; the store has no statement deadline, so `timeoutMs` is not read. */
export const readLivePageFrontmatter: StoreMember<[sourceId: string, slug: string, opts?: { timeoutMs?: number }], IgnoredLabelPageRow | null> =
  async (brain, sourceId, slug, opts) => {
    takeOptions('readLivePageFrontmatter', opts, [], ['timeoutMs']);
    return (await storeCall({ member: 'readLivePageFrontmatter', sourceId }, () => brain.readLivePageFrontmatter(sourceId, slug)) as IgnoredLabelPageRow | null) ?? null;
  };

/** The stored chunker version of the page row with the id, live, deleted or segmented; null when no row has the id. */
export const readPageChunkerVersion: StoreMember<[pageId: number], { chunker_version: number | null } | null> =
  async (brain, pageId) =>
    (await storeCall({ member: 'readPageChunkerVersion' }, () => brain.readPageChunkerVersion(pageId)) as { chunker_version: number | null } | null) ?? null;

/** The live pages at the slugs in the sources; the store's ISO date string becomes the Date both SQL engines return. */
export const readTextMentionPages: StoreMember<[sourceIds: readonly string[], slugs: readonly string[]], TextMentionPageRow[]> =
  async (brain, sourceIds, slugs) => {
    const rows = await storeCall({ member: 'readTextMentionPages' }, () => brain.readTextMentionPages([...sourceIds], [...slugs])) as TextMentionPageRow[];
    return rows.map(r => ({ ...r, date: r.date === null ? null : new Date(r.date) }));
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
