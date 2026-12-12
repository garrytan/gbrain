import type { LegacyUnscopedRead } from './brands.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';

import { callerAccessAllowedSql, privatePagesFilterForCaller, remoteReadFloorSql } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { extractionLagStatement } from './pages.ts';
import { ignoredPrivacyLabelSql, NOTICE_READ_TIMEOUT_MS, privacyLabelKeySql, SCAN_CAP } from '../search/ignored-privacy-labels.ts';

/**
 * The page policy a retirement hop applies to the page it reads (alias `p`), rendered in the caller's access record:
 * none, the caller's page policy (`privatePagesFilterForCaller`), the remote read floor (`remoteReadFloorSql`), or
 * member access alone (`callerAccessAllowedSql`).
 */
export type RetirementPrivacy = 'none' | 'caller' | 'floor' | 'member_access';

/**
 * Live pages of one source, by slug (`slugs`) or updated since a database timestamp (`since`), that carry a privacy
 * label gbrain does not recognize and no visibility key (ignored-privacy-labels.ts `ignoredPrivacyLabelSql`), at most
 * `limit` (default SCAN_CAP) of them, in no particular order.
 */
export async function readIgnoredPrivacyLabelPages(exec: TimedRawRead, sourceId: string,
  scope: { slugs: readonly string[] } | { since: string }, opts: { limit?: number; timeoutMs?: number; honorAliases?: boolean } = {}): Promise<IgnoredLabelPageRow[]> {
  const bySlug = 'slugs' in scope;
  const limit = Math.max(0, Math.floor(opts.limit ?? SCAN_CAP));
  const within = bySlug ? sqlFragment`p.slug = ANY(${[...new Set(scope.slugs)]}::text[])` : sqlFragment`p.updated_at >= ${scope.since}::timestamptz`;
  const { text, params } = renderFragment(sqlFragment`SELECT p.type, p.frontmatter FROM pages p
      WHERE p.source_id = ${sourceId} AND ${within} AND p.deleted_at IS NULL
        AND ${trustedSql(privacyLabelKeySql('p'))} AND ${trustedSql(ignoredPrivacyLabelSql('p', { honorAliases: opts.honorAliases }))}
      LIMIT ${limit}`);
  return exec.executeRaw<IgnoredLabelPageRow>(text, params, { timeoutMs: opts.timeoutMs ?? NOTICE_READ_TIMEOUT_MS });
}

/**
 * The type and frontmatter of the live page at `slug` in the source, or null (put_page's ignored-label notice reads the
 * page it stored back, so the stored frontmatter decides). `timeoutMs` bounds the Postgres statement.
 */
export async function readLivePageFrontmatter(exec: TimedRawRead, sourceId: string, slug: string,
  opts: { timeoutMs?: number } = {}): Promise<IgnoredLabelPageRow | null> {
  const [page] = await exec.executeRaw<IgnoredLabelPageRow>(
    'SELECT type, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [sourceId, slug],
    { timeoutMs: opts.timeoutMs ?? NOTICE_READ_TIMEOUT_MS });
  return page ?? null;
}

export interface IgnoredLabelPageRow { type: string | null; frontmatter: Record<string, unknown> | null }

/**
 * An engine's own `executeRaw`, for the reads whose call sites bound them with `timeoutMs` (a transaction-local
 * `statement_timeout` on Postgres; PGLite ignores it). The engine passes itself so the bound holds as before.
 */
export interface TimedRawRead {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean }): Promise<R[]>;
}

export interface SiblingCandidateRow { slug: string; title: string | null; type: string | null; identity: string | null }

export interface SiblingCandidateQuery {
  /** Linkable entity types a candidate must have. */
  types: readonly string[];
  /** The normalized title subject: a candidate's lowercased title is it, or ends with `: ` and it. */
  subject: string;
  limit: number;
  /** Apply the private-page predicate (untrusted callers). */
  excludePrivate?: boolean;
  excludeQuarantined?: boolean;
}

export async function readIdentitySiblingCandidates(exec: LegacyUnscopedRead, sourceId: string, q: SiblingCandidateQuery): Promise<SiblingCandidateRow[]> {
  const priv = q.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const quarantined = q.excludeQuarantined ? sqlFragment` AND ${trustedSql(quarantineFilterFragment('pages'))}` : sqlFragment``;
  const like = `%: ${q.subject.replace(/[\\%_]/g, m => `\\${m}`)}`;
  const limit = Math.max(0, Math.floor(q.limit));
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
      WHERE source_id = ${sourceId} AND deleted_at IS NULL AND type = ANY(${[...q.types]}::text[])
        AND (lower(title) = ${q.subject} OR lower(title) LIKE ${like})${priv}${quarantined}
      ORDER BY slug COLLATE "C" LIMIT ${limit}`);
  return exec.executeRaw<SiblingCandidateRow>(text, params);
}

export async function readSiblingGroupRows(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: { excludePrivate?: boolean } = {}): Promise<SiblingCandidateRow[]> {
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
        WHERE source_id = ${sourceId} AND deleted_at IS NULL AND slug = ANY(${[...slugs]}::text[])${priv}`);
  return exec.executeRaw<SiblingCandidateRow>(text, params);
}

export async function findExactSlug(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: { retired?: boolean } = {}): Promise<string | null> {
  if (slugs.length === 0) return null;
  const retired = opts.retired === undefined ? sqlFragment``
    : opts.retired ? sqlFragment` AND ${trustedSql(retiredPageSql('pages'))}` : sqlFragment` AND NOT ${trustedSql(retiredPageSql('pages'))}`;
  // An ordered join, not ORDER BY array_position: the planner then stops at the first index hit.
  const { text, params } = renderFragment(sqlFragment`SELECT pages.slug FROM unnest(${[...slugs]}::text[]) WITH ORDINALITY AS wanted(slug, n)
    JOIN pages ON pages.source_id = ${sourceId} AND pages.slug = wanted.slug AND pages.deleted_at IS NULL${retired}
    ORDER BY wanted.n LIMIT 1`);
  const [row] = await exec.executeRaw<{ slug: string }>(text, params);
  return row?.slug ?? null;
}

/**
 * At most two of `slugs` that hold a live page of the source, retired or not, in no stated order (entities/resolve.ts
 * `findExactBasenameCandidates`: the `<dir>/<basename>` slugs of a reference).
 */
export async function findExactBasenameCandidates(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT slug FROM pages
        WHERE source_id = ${sourceId} AND deleted_at IS NULL AND slug = ANY(${[...slugs]}::text[])
        LIMIT 2`);
  const rows = await exec.executeRaw<{ slug: string }>(text, params);
  return rows.map(r => r.slug);
}

/** The slugs among `slugs` at which a live page sits in the source, retired or not, each once, in no set order (entities/resolve.ts `tryOrgDirVariant`). */
export async function readLiveSlugs(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  const { text, params } = renderFragment(
    sqlFragment`SELECT slug FROM pages WHERE source_id = ${sourceId} AND deleted_at IS NULL AND slug = ANY(${[...slugs]}::text[])`);
  const rows = await exec.executeRaw<{ slug: string }>(text, params);
  return rows.map(row => row.slug);
}

/** Which prefix read of the entity resolver: `patterns` (findPrefixCandidates, `LIKE ANY`, ten) or `pattern` (tryPrefixExpansion, one `LIKE`, five). */
export type PrefixCandidateQuery = { patterns: readonly string[] } | { pattern: string };

/** A prefix candidate with its connection count: inbound plus outbound ranking links plus content chunks. */
export interface PrefixCandidateRow { slug: string; connection_count: number }

/**
 * The live, non-retired pages of the source whose slug matches the LIKE pattern (or any of the patterns), most connected
 * first (inbound and outbound ranking links, `rankingLinkSql`, plus every content chunk), then by slug.
 *
 * Correlated subqueries scoped to the slug-LIKE candidates, not derived-table joins: the LIKE filter is selective, so
 * each candidate hits the indexes on links.to_page_id, links.from_page_id and content_chunks.page_id directly and the
 * work stays bounded per candidate instead of aggregating the whole links and content_chunks tables per call.
 */
export async function readPrefixCandidates(exec: LegacyUnscopedRead, sourceId: string, q: PrefixCandidateQuery): Promise<PrefixCandidateRow[]> {
  const many = 'patterns' in q;
  const match = many ? sqlFragment`p.slug LIKE ANY(${[...q.patterns]}::text[])` : sqlFragment`p.slug LIKE ${q.pattern}`;
  const limit = many ? sqlFragment`LIMIT 10` : sqlFragment`LIMIT 5`;
  // chunk-visibility-ok: moved verbatim from entities/resolve.ts; it counts every chunk row to rank pages, and no chunk text or row leaves the read
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug,
              ((SELECT COUNT(*)::int FROM links l WHERE l.to_page_id = p.id AND ${trustedSql(rankingLinkSql('l'))})
               + (SELECT COUNT(*)::int FROM links l WHERE l.from_page_id = p.id AND ${trustedSql(rankingLinkSql('l'))})
               + (SELECT COUNT(*)::int FROM content_chunks WHERE page_id = p.id))
                AS connection_count
       FROM pages p
       WHERE p.source_id = ${sourceId}
         AND p.deleted_at IS NULL
         AND NOT ${trustedSql(retiredPageSql('p'))}
         AND ${match}
       ORDER BY connection_count DESC, p.slug ASC
       ${limit}`);
  return exec.executeRaw<PrefixCandidateRow>(text, params);
}

/**
 * The distinct entity directories (`split_part(slug, '/', 1)`) of the live, non-retired pages of the source whose slug
 * matches any LIKE pattern, at most two and in no set order: tryUnambiguousPrefixExpansion asks only whether there is one.
 */
export async function readPrefixDirs(exec: LegacyUnscopedRead, sourceId: string, patterns: readonly string[]): Promise<string[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT split_part(slug, '/', 1) AS dir FROM pages
        WHERE source_id = ${sourceId} AND deleted_at IS NULL AND NOT ${trustedSql(retiredPageSql('pages'))}
          AND slug LIKE ANY(${[...patterns]}::text[])
        LIMIT 2`);
  const rows = await exec.executeRaw<{ dir: string }>(text, params);
  return rows.map(r => r.dir);
}

/** A prefix page whose title is the bare name. */
export interface PrefixTitleRow { slug: string; title: string | null }

/**
 * The live, non-retired pages of the source whose slug matches any LIKE pattern and whose lowered title equals the
 * lowered `title`, at most three and in no set order (tryUnambiguousPrefixExpansion keeps only an exact single match).
 */
export async function readPrefixTitleMatches(exec: LegacyUnscopedRead, sourceId: string, patterns: readonly string[], title: string): Promise<PrefixTitleRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title FROM pages
        WHERE source_id = ${sourceId} AND deleted_at IS NULL AND NOT ${trustedSql(retiredPageSql('pages'))}
          AND slug LIKE ANY(${[...patterns]}::text[]) AND lower(title) = lower(${title})
        LIMIT 3`);
  return exec.executeRaw<PrefixTitleRow>(text, params);
}

/** One fuzzy entity candidate: the page, its type, and the greater of its title and slug pg_trgm similarities. */
export interface FuzzyEntityCandidateRow { slug: string; title: string; type: string | null; score: number }

/**
 * Up to five live, unretired pages of one source whose lowercased title is trigram-similar to `title` (pg_trgm `%`)
 * or whose slug contains `fragment` (ILIKE), scored by the greater of the two pg_trgm similarities, best first and
 * then by slug. A brain without pg_trgm throws its own error (42883); the caller decides what that means.
 */
export async function findFuzzyEntityCandidates(exec: LegacyUnscopedRead, sourceId: string, title: string, fragment: string): Promise<FuzzyEntityCandidateRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type,
         GREATEST(
           similarity(lower(title), ${title}),
           similarity(slug, ${fragment})
         ) AS score
       FROM pages
       WHERE source_id = ${sourceId}
         AND deleted_at IS NULL
         AND NOT ${trustedSql(retiredPageSql('pages'))}
         AND (
           lower(title) % ${title}
           OR slug ILIKE '%' || ${fragment} || '%'
         )
       ORDER BY score DESC, slug ASC
       LIMIT 5`);
  return exec.executeRaw<FuzzyEntityCandidateRow>(text, params);
}

/** One retirement hop: the page, whether it is retired (`retiredPageSql`), and its trimmed redirect target. */
export interface RetirementHopRow { slug: string; type: string | null; retired: boolean; target: string | null }

function retirementPrivacySql(privacy: RetirementPrivacy): SqlFragment {
  switch (privacy) {
    case 'none': return sqlFragment``;
    case 'caller': return sqlFragment`AND ${trustedSql(privatePagesFilterForCaller('p'))}`;
    case 'floor': return sqlFragment`AND ${trustedSql(remoteReadFloorSql('p'))}`;
    case 'member_access': return sqlFragment`AND ${trustedSql(callerAccessAllowedSql('p'))}`;
  }
}

/**
 * The live page at `slug` in the source with whether it is retired and its `superseded_by` (else `merged_into`)
 * value, trimmed, as the redirect target; null when no live page sits there or `privacy` hides it.
 */
export async function readRetirementHop(exec: LegacyUnscopedRead, sourceId: string, slug: string, privacy: RetirementPrivacy): Promise<RetirementHopRow | null> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug, p.type, ${trustedSql(retiredPageSql('p'))} AS retired,
              COALESCE(NULLIF(btrim(p.frontmatter->>'superseded_by'), ''), NULLIF(btrim(p.frontmatter->>'merged_into'), '')) AS target
         FROM pages p
        WHERE p.source_id = ${sourceId} AND p.slug = ${slug} AND p.deleted_at IS NULL ${retirementPrivacySql(privacy)}
        LIMIT 1`);
  const [row] = await exec.executeRaw<RetirementHopRow>(text, params);
  return row ?? null;
}

export async function readPageChunkerVersion(exec: TimedRawRead, pageId: number): Promise<{ chunker_version: number | null } | null> {
  const [row] = await exec.executeRaw<{ chunker_version: number | null }>('SELECT chunker_version FROM pages WHERE id = $1', [pageId]);
  return row ? { chunker_version: row.chunker_version === null ? null : Number(row.chunker_version) } : null;
}

/**
 * Whether the image page at `slug` of the source (any row, live or soft-deleted) carries chunks sealed past the
 * safe-chunk fence, as `{ has_visual }` (whether any chunk holds an image vector); null when no row passes the fence
 * (import-file.ts importImageFile: an unchanged image whose index is complete is skipped). The fence test is written
 * out (`safeChunksFilter('p')`, SAFE_FENCE_CHUNKER_VERSION 4); the caller raw-SQL pins rebuild it from the builder.
 */
export async function readImageSealProbe(exec: TimedRawRead, sourceId: string, slug: string): Promise<{ has_visual: boolean } | null> {
  const [row] = await exec.executeRaw<{ has_visual: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id = p.id AND c.embedding_image IS NOT NULL) AS has_visual
         FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.chunker_version >= 4`,
    [sourceId, slug]);
  return row ? { has_visual: row.has_visual === true } : null;
}

/** One page a text-mention probe lists; `date` is `COALESCE(effective_date, updated_at)`. */
export interface TextMentionPageRow { slug: string; source_id: string; title: string | null; type: string | null; frontmatter: Record<string, unknown> | null; date: Date | string | null }

/** The live pages at `slugs` in `sourceIds`, in no set order (the entity card's text-mention probe; the caller keeps the keyword hits only). */
export async function readTextMentionPages(exec: TimedRawRead, sourceIds: readonly string[], slugs: readonly string[]): Promise<TextMentionPageRow[]> {
  return exec.executeRaw<TextMentionPageRow>(
    `SELECT slug, source_id, title, type, frontmatter, COALESCE(effective_date, updated_at) AS date
       FROM pages WHERE deleted_at IS NULL AND source_id = ANY($1::text[]) AND slug = ANY($2::text[])`,
    [[...sourceIds], [...slugs]]);
}

export interface ExtractionLagQuery {
  sourceId?: string;
  versionTs: string;
  attendance: boolean;
  held?: boolean;
  guests?: boolean;
  wantedProducers?: readonly string[];
  /** Statement bound; default 10 s. */
  timeoutMs?: number;
}

export interface ExtractionLagCounts { total: number; stale: number; attendance_blocked: number; held: number }

/** The link-extraction lag row (`extractionLagStatement`): live pages, stale, attendance-blocked and held counts. */
export async function readExtractionLagCounts(exec: TimedRawRead, q: ExtractionLagQuery): Promise<ExtractionLagCounts | undefined> {
  const { timeoutMs, ...shape } = q;
  const { text, params } = extractionLagStatement(shape);
  return (await exec.executeRaw<ExtractionLagCounts>(text, params, { timeoutMs: timeoutMs ?? 10_000, jitOff: true }))[0];
}
