import type { SqlFragment } from './fragment.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';
import type { SqlExecutor } from './executor.ts';
import { MENTION_COUNT_MARGIN_SECONDS } from './mention-pass.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { quarantineFilterFragment } from '../quarantine.ts';

import { callerAccessAllowedSql, privatePagesFilterForCaller, remoteReadFloorSql } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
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
    executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: {
        timeoutMs?: number;
    }): Promise<R[]>;
}

export interface SiblingCandidateRow { slug: string; title: string | null; type: string | null;
    identity: string | null; }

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
/** Live pages of one source whose titles may name `subject`, by slug, with frontmatter `identity` as text. */
export async function readIdentitySiblingCandidates(exec: LegacyUnscopedRead, sourceId: string, q: SiblingCandidateQuery): Promise<SiblingCandidateRow[]> {
    const priv = q.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment ``;
    const quarantined = q.excludeQuarantined ? sqlFragment ` AND ${trustedSql(quarantineFilterFragment('pages'))}` : sqlFragment ``;
    const like = `%: ${q.subject.replace(/[\\%_]/g, m => `\\${m}`)}`;
    const limit = Math.max(0, Math.floor(q.limit));
    const { text, params } = renderFragment(sqlFragment `SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
      WHERE source_id = ${sourceId} AND deleted_at IS NULL AND type = ANY(${[...q.types]}::text[])
        AND (lower(title) = ${q.subject} OR lower(title) LIKE ${like})${priv}${quarantined}
      ORDER BY slug COLLATE "C" LIMIT ${limit}`);
    return exec.executeRaw<SiblingCandidateRow>(text, params);
}
/**
 * The live pages of one source at `slugs`, in no set order, with frontmatter `identity` as text (mentions/siblings.ts
 * `siblingCanonical`: whether two or three pages one name resolved to form one identity-sibling group).
 */
export async function readSiblingGroupRows(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: {
    excludePrivate?: boolean;
} = {}): Promise<SiblingCandidateRow[]> {
    const priv = opts.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment ``;
    const { text, params } = renderFragment(sqlFragment `SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
        WHERE source_id = ${sourceId} AND deleted_at IS NULL AND slug = ANY(${[...slugs]}::text[])${priv}`);
    return exec.executeRaw<SiblingCandidateRow>(text, params);
}
/**
 * The first of `slugs` at which a live page sits in the source and is (`retired: true`) or is not (`retired: false`) a
 * retired page (entities/resolve.ts `retiredPageSql`), or is either when `retired` is omitted; null otherwise.
 */
export async function findExactSlug(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: {
    retired?: boolean;
} = {}): Promise<string | null> {
    if (slugs.length === 0)
        return null;
    const retired = opts.retired === undefined ? sqlFragment ``
        : opts.retired ? sqlFragment ` AND ${trustedSql(retiredPageSql('pages'))}` : sqlFragment ` AND NOT ${trustedSql(retiredPageSql('pages'))}`;
    // An ordered join, not ORDER BY array_position: the planner then stops at the first index hit.
    const { text, params } = renderFragment(sqlFragment `SELECT pages.slug FROM unnest(${[...slugs]}::text[]) WITH ORDINALITY AS wanted(slug, n)
    JOIN pages ON pages.source_id = ${sourceId} AND pages.slug = wanted.slug AND pages.deleted_at IS NULL${retired}
    ORDER BY wanted.n LIMIT 1`);
    const [row] = await exec.executeRaw<{
        slug: string;
    }>(text, params);
    return row?.slug ?? null;
}

export async function readPageChunkerVersion(exec: TimedRawRead, pageId: number): Promise<{ chunker_version: number | null } | null> {
  const [row] = await exec.executeRaw<{ chunker_version: number | null }>('SELECT chunker_version FROM pages WHERE id = $1', [pageId]);
  return row ? { chunker_version: row.chunker_version === null ? null : Number(row.chunker_version) } : null;
}


export interface MentionDueQuery {
    /** One source; null or absent counts every source. */
    sourceId?: string | null;
    /** The extractor version a page's mention state must carry to be current. */
    mentionVersion: number;
    /** Also count pages of these types whose derived aliases are behind their content or `version`. */
    aliases?: {
        types: readonly string[];
        version: number;
    };
    /** Leave out the pages the caller may not read (`privatePagesFilterForCaller`): an untrusted caller's count. */
    excludePrivate?: boolean;
}

/** A coverage count for one caller: `excludePrivate` leaves out the pages an untrusted caller may not read. */
export interface CoverageCountOpts {
    excludePrivate?: boolean;
}

/**
 * One source's mention-index status row (mentions/coverage.ts). counted_at is text with its microseconds
 * (`2026-08-10T12:00:00.000123Z`, as the Rust store returns it): a Date holds only milliseconds, and a
 * "written since the count" bound cut to the millisecond counts a page written earlier in that millisecond
 * twice. last_pass_at is what the driver returns.
 */
export interface MentionIndexStatusRow {
    source_id: string;
    state: string;
    pending: number;
    counted_at: Date | string | null;
    last_pass_at: Date | string | null;
    policy_fingerprint: string | null;
}

/** The mention-index status rows of `sourceIds`, in no defined order; a source with no row has none. */
export async function readMentionIndexStatus(exec: LegacyUnscopedRead, sourceIds: readonly string[]): Promise<MentionIndexStatusRow[]> {
    return exec.executeRaw<MentionIndexStatusRow>(`SELECT source_id, state, pending, to_char(counted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS counted_at, last_pass_at, policy_fingerprint FROM mention_index_status WHERE source_id = ANY($1::text[])`, [sourceIds]);
}

/**
 * The live (not soft-deleted) pages of one source: mention coverage's pending count for a source with no status row.
 * `excludePrivate` leaves out the pages the caller may not read.
 */
export async function countLivePagesInSource(exec: LegacyUnscopedRead, sourceId: string, opts: CoverageCountOpts = {}): Promise<number> {
    if (!opts.excludePrivate) {
        const [n] = await exec.executeRaw<{
            n: number;
        }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL', [sourceId]);
        return Number(n?.n ?? 0);
    }
    const { text, params } = renderFragment(sqlFragment `SELECT count(*)::int AS n FROM pages WHERE source_id = ${sourceId} AND deleted_at IS NULL AND ${trustedSql(privatePagesFilterForCaller('pages'))}`);
    const [n] = await exec.executeRaw<{
        n: number;
    }>(text, params);
    return Number(n?.n ?? 0);
}

/**
 * Live pages of one source written at or after `since` (a timestamptz text, `-infinity` for no
 * bound) that are not scanned at their current content or at `mentionVersion`: what mention
 * coverage adds to a status row's saved count. The bound binds as text: postgres.js serializes a
 * timestamptz parameter through `new Date()`, which cannot hold `-infinity`. `excludePrivate` leaves out the pages
 * the caller may not read.
 */
export async function countMentionDueSince(exec: LegacyUnscopedRead, sourceId: string, since: string, mentionVersion: number, opts: CoverageCountOpts = {}): Promise<number> {
    if (!opts.excludePrivate) {
        const [n] = await exec.executeRaw<{
            n: number;
        }>(`SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = $1 AND p.updated_at >= $2::text::timestamptz AND p.deleted_at IS NULL
          AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $3)`, [sourceId, since, mentionVersion]);
        return Number(n?.n ?? 0);
    }
    const { text, params } = renderFragment(sqlFragment `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = ${sourceId} AND p.updated_at >= ${since}::text::timestamptz AND p.deleted_at IS NULL
          AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM ${mentionVersion}) AND ${trustedSql(privatePagesFilterForCaller('p'))}`);
    const [n] = await exec.executeRaw<{
        n: number;
    }>(text, params);
    return Number(n?.n ?? 0);
}

/** A recount mention coverage saves on a source's status row (`recountMentionIndexStatus`). */
export interface MentionIndexRecount {
    /** The recounted pending pages. */
    pending: number;
    /** The fingerprint to store: the policy hash and this binary's index version stamp. */
    fingerprint: string;
    /** The fingerprint the caller read; the row is updated only while it still holds this one. */
    expectedFingerprint: string | null;
    /**
     * The clock reading taken with `pending` (`countPagesDueForMentionsAt`, microsecond ISO text); the row saves it less
     * `MENTION_COUNT_MARGIN_SECONDS` as `counted_at`. Unset: the write's own time less the margin.
     */
    countedAt?: string | null;
}

/**
 * Saves a recount on one source's mention-index status row: pending, counted_at, the fingerprint,
 * and `complete` becomes `pending` when the recount is above 0. A compare-and-set on the stored
 * fingerprint, so a pass that finished meanwhile is not overwritten; a source with no row is untouched.
 */
export async function recountMentionIndexStatus(exec: SqlExecutor, sourceId: string, r: MentionIndexRecount): Promise<void> {
    await exec.executeRaw(`UPDATE mention_index_status SET pending = $2, counted_at = COALESCE($5::text::timestamptz, now()) - ($6::int * interval '1 second'), policy_fingerprint = $3, updated_at = now(),
                state = CASE WHEN state = 'complete' AND $2::int > 0 THEN 'pending' ELSE state END
          WHERE source_id = $1 AND policy_fingerprint IS NOT DISTINCT FROM $4`, [sourceId, r.pending, r.fingerprint, r.expectedFingerprint, r.countedAt ?? null, MENTION_COUNT_MARGIN_SECONDS]);
}

/** The due count and the clock reading taken in the same statement (`countPagesDueForMentionsAt`). */
export interface MentionDueCountAt {
    n: number;
    /** `2026-08-10T12:00:00.000123Z`: the statement's time with its microseconds, for a status row's `counted_at`. */
    countedAt: string;
}

/**
 * `2026-08-10T12:00:00.000123Z`: a time with its microseconds, the text `counted_at` is read and written as.
 * Under READ COMMITTED it is the count statement's own time, so a page written after it cannot fall before it.
 * Under REPEATABLE READ or SERIALIZABLE (a role or database default can set them) the count sees the
 * transaction's snapshot, so it is the transaction's start: never newer than that snapshot.
 */
const STATEMENT_TIME_US = `to_char((CASE WHEN current_setting('transaction_isolation') = 'read committed' THEN statement_timestamp() ELSE now() END) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

function dueForMentionsFrom(q: MentionDueQuery) {
    const source = q.sourceId ?? null;
    const due = sqlFragment `(s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM ${q.mentionVersion})`;
    const aliasDue = q.aliases
        ? sqlFragment ` OR (p.type = ANY(${[...q.aliases.types]}::text[]) AND (s.alias_revision IS DISTINCT FROM p.knowledge_revision OR s.alias_version IS DISTINCT FROM ${q.aliases.version}))`
        : sqlFragment ``;
    const priv = q.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('p'))}` : sqlFragment ``;
    return sqlFragment `FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.deleted_at IS NULL AND (${source}::text IS NULL OR p.source_id = ${source}) AND (${due}${aliasDue})${priv}`;
}

/** Live pages due for the mention pass: no mention state, or state behind the page's content or the extractor version. */
export async function countPagesDueForMentions(exec: LegacyUnscopedRead, q: MentionDueQuery): Promise<number> {
    const { text, params } = renderFragment(sqlFragment `SELECT count(*)::int AS n ${dueForMentionsFrom(q)}`);
    const rows = await exec.executeRaw<{
        n: number;
    }>(text, params);
    return Number(rows[0]?.n ?? 0);
}

/**
 * `countPagesDueForMentions` and the time of its own statement, read in that statement so no write can fall between the
 * count and the time. A status write saves the time (less the margin) as `counted_at`.
 */
export async function countPagesDueForMentionsAt(exec: LegacyUnscopedRead, q: MentionDueQuery): Promise<MentionDueCountAt> {
    const { text, params } = renderFragment(sqlFragment `SELECT count(*)::int AS n, ${trustedSql(STATEMENT_TIME_US)} AS counted_at ${dueForMentionsFrom(q)}`);
    const rows = await exec.executeRaw<{
        n: number;
        counted_at: string;
    }>(text, params);
    return { n: Number(rows[0]?.n ?? 0), countedAt: String(rows[0]?.counted_at) };
}


/** One entity-card candidate row: the columns the card's tie-break and synopsis read. */
export interface EntityCardRow {
    slug: string;
    source_id: string;
    title: string;
    type: string | null;
    frontmatter: Record<string, unknown> | null;
    /** The bounded body prefix (`boundedBodyPrefixSql`), not the whole body. */
    compiled_truth: string | null;
    updated_at: Date | string | null;
    last_retrieved_at: Date | string | null;
}

/**
 * Which live pages of the source an entity-card read returns: the name arm (`lower(title)` equal to `titleLc`, a slug
 * in `slugs`, or a slug matching the LIKE pattern `slugLike`), or the hydrate arm (a slug in `slugs`).
 */
export type EntityCardMatch = {
    titleLc: string;
    slugs: readonly string[];
    slugLike: string;
} | {
    slugs: readonly string[];
};

export const ENTITY_CARD_COLUMNS_SQL = `slug, source_id, title, type, frontmatter, ${boundedBodyPrefixSql('pages')} AS compiled_truth, updated_at,
              GREATEST(last_retrieved_at, (SELECT r.last_retrieved_at FROM page_retrievals r WHERE r.page_id = pages.id)) AS last_retrieved_at`;

/** The entity card's candidate rows for `match`; `excludePrivate` applies the caller's page policy over `pages`. */
export async function readEntityCardRows(exec: LegacyUnscopedRead, sourceId: string, match: EntityCardMatch, opts: {
    excludePrivate?: boolean;
} = {}): Promise<EntityCardRow[]> {
    const priv = opts.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment ``;
    const cols = trustedSql(ENTITY_CARD_COLUMNS_SQL);
    const { text, params } = 'titleLc' in match
        ? renderFragment(sqlFragment `SELECT ${cols}
         FROM pages
        WHERE deleted_at IS NULL
          AND source_id = ${sourceId}
          AND ( lower(title) = ${match.titleLc}
             OR slug = ANY(${[...match.slugs]}::text[])
             OR slug LIKE ${match.slugLike} )${priv}`)
        : renderFragment(sqlFragment `SELECT ${cols}
           FROM pages
          WHERE deleted_at IS NULL AND source_id = ${sourceId} AND slug = ANY(${[...match.slugs]}::text[])${priv}`);
    return exec.executeRaw<EntityCardRow>(text, params);
}

/** One retirement hop: the page, whether it is retired (`retiredPageSql`), and its trimmed redirect target. */
export interface RetirementHopRow {
    slug: string;
    type: string | null;
    retired: boolean;
    target: string | null;
}

function retirementPrivacySql(privacy: RetirementPrivacy): SqlFragment {
    switch (privacy) {
        case 'none': return sqlFragment ``;
        case 'caller': return sqlFragment `AND ${trustedSql(privatePagesFilterForCaller('p'))}`;
        case 'floor': return sqlFragment `AND ${trustedSql(remoteReadFloorSql('p'))}`;
        case 'member_access': return sqlFragment `AND ${trustedSql(callerAccessAllowedSql('p'))}`;
    }
}

/**
 * The live page at `slug` in the source with whether it is retired and its `superseded_by` (else `merged_into`)
 * value, trimmed, as the redirect target; null when no live page sits there or `privacy` hides it.
 */
export async function readRetirementHop(exec: LegacyUnscopedRead, sourceId: string, slug: string, privacy: RetirementPrivacy): Promise<RetirementHopRow | null> {
    const { text, params } = renderFragment(sqlFragment `SELECT p.slug, p.type, ${trustedSql(retiredPageSql('p'))} AS retired,
              COALESCE(NULLIF(btrim(p.frontmatter->>'superseded_by'), ''), NULLIF(btrim(p.frontmatter->>'merged_into'), '')) AS target
         FROM pages p
        WHERE p.source_id = ${sourceId} AND p.slug = ${slug} AND p.deleted_at IS NULL ${retirementPrivacySql(privacy)}
        LIMIT 1`);
    const [row] = await exec.executeRaw<RetirementHopRow>(text, params);
    return row ?? null;
}

export interface NameVariantCandidateQuery {
    /** Page types a candidate may have. */
    types: readonly string[];
    /** LIKE patterns a candidate's slug may match instead. */
    slugPatterns: readonly string[];
    /** ILIKE patterns; a candidate's title or slug matches at least one, and `probe_hits` counts the ones it matches. */
    probes: readonly string[];
    limit: number;
}

export interface NameVariantCandidateRow {
    slug: string;
    title: string | null;
    type: string | null;
    frontmatter: Record<string, unknown> | null;
    probe_hits: number;
}

/**
 * The name-variant candidates of one source (verbs/entity-variants.ts `resolveNameVariant`): live pages of one of
 * `types` or with a slug matching `slugPatterns`, whose title or slug matches a probe, most probe hits first, then the
 * shortest title, then by slug, at most `limit`.
 */
export async function listNameVariantCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery): Promise<NameVariantCandidateRow[]> {
    const limit = Math.max(0, Math.floor(q.limit));
    const { text, params } = renderFragment(sqlFragment `SELECT slug, title, type, frontmatter,
              (SELECT count(*)::int FROM unnest(${[...q.probes]}::text[]) w WHERE pages.title ILIKE w OR pages.slug ILIKE w) AS probe_hits
         FROM pages
        WHERE deleted_at IS NULL AND source_id = ${sourceId}
          AND (type = ANY(${[...q.types]}::text[]) OR slug LIKE ANY(${[...q.slugPatterns]}::text[]))
          AND (title ILIKE ANY(${[...q.probes]}::text[]) OR slug ILIKE ANY(${[...q.probes]}::text[]))
        ORDER BY probe_hits DESC, length(title), slug COLLATE "C"
        LIMIT ${limit}`);
    return exec.executeRaw<NameVariantCandidateRow>(text, params);
}

/**
 * listNameVariantCandidates under the caller's page policy: with `excludePrivate`, a page the caller may not read
 * (`privatePagesFilterForCaller`) is never a candidate. Most probe hits first, then the shortest title, then slug in
 * byte order, at most `limit` (rank_entities' possible duplicates for a remote caller).
 */
export async function listVisibleNameVariantCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery, opts: {
    excludePrivate?: boolean;
} = {}): Promise<NameVariantCandidateRow[]> {
    const limit = Math.max(0, Math.floor(q.limit));
    const priv = opts.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment ``;
    const { text, params } = renderFragment(sqlFragment `SELECT slug, title, type, frontmatter,
              (SELECT count(*)::int FROM unnest(${[...q.probes]}::text[]) w WHERE pages.title ILIKE w OR pages.slug ILIKE w) AS probe_hits
         FROM pages
        WHERE deleted_at IS NULL AND source_id = ${sourceId}
          AND (type = ANY(${[...q.types]}::text[]) OR slug LIKE ANY(${[...q.slugPatterns]}::text[]))
          AND (title ILIKE ANY(${[...q.probes]}::text[]) OR slug ILIKE ANY(${[...q.probes]}::text[]))${priv}
        ORDER BY probe_hits DESC, length(title), slug COLLATE "C"
        LIMIT ${limit}`);
    return exec.executeRaw<NameVariantCandidateRow>(text, params);
}

/** One name-variant candidate as an entity-card row (`ENTITY_CARD_COLUMNS_SQL`) with its probe hits. */
export interface NameVariantCardCandidateRow extends EntityCardRow {
    probe_hits: number;
}

/**
 * listVisibleNameVariantCandidates as entity-card rows (the entity card's name-variant arm, verbs/entity-variants.ts):
 * the same candidates under the same page policy, with the card columns, most probe hits first, then the shortest
 * title, then by slug, at most `limit`.
 */
export async function listNameVariantCardCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery, opts: {
    excludePrivate?: boolean;
} = {}): Promise<NameVariantCardCandidateRow[]> {
    const limit = Math.max(0, Math.floor(q.limit));
    const priv = opts.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment ``;
    const { text, params } = renderFragment(sqlFragment `SELECT ${trustedSql(ENTITY_CARD_COLUMNS_SQL)},
                (SELECT count(*)::int FROM unnest(${[...q.probes]}::text[]) w WHERE pages.title ILIKE w OR pages.slug ILIKE w) AS probe_hits
           FROM pages
          WHERE deleted_at IS NULL AND source_id = ${sourceId}
            AND (type = ANY(${[...q.types]}::text[]) OR slug LIKE ANY(${[...q.slugPatterns]}::text[]))
            AND (title ILIKE ANY(${[...q.probes]}::text[]) OR slug ILIKE ANY(${[...q.probes]}::text[]))${priv}
          ORDER BY probe_hits DESC, length(title), slug COLLATE "C"
          LIMIT ${limit}`);
    return exec.executeRaw<NameVariantCardCandidateRow>(text, params);
}

export interface VariantPageRow {
    slug: string;
    title: string | null;
    type: string | null;
    frontmatter: Record<string, unknown> | null;
}

/**
 * The live pages of the source at `slugs`, in `slugs` order (a repeated slug reads once per mention), as the
 * name-variant rows (slug, title, type, frontmatter); with `excludePrivate`, only pages the caller may read
 * (`privatePagesFilterForCaller`).
 */
export async function readVisibleVariantPages(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: {
    excludePrivate?: boolean;
} = {}): Promise<VariantPageRow[]> {
    if (slugs.length === 0)
        return [];
    const priv = opts.excludePrivate ? sqlFragment ` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment ``;
    const { text, params } = renderFragment(sqlFragment `SELECT pages.slug, pages.title, pages.type, pages.frontmatter
         FROM unnest(${[...slugs]}::text[]) WITH ORDINALITY AS wanted(slug, n)
         JOIN pages ON pages.source_id = ${sourceId} AND pages.slug = wanted.slug AND pages.deleted_at IS NULL${priv}
        ORDER BY wanted.n`);
    return exec.executeRaw<VariantPageRow>(text, params);
}

/** One page a text-mention probe lists; `date` is `COALESCE(effective_date, updated_at)`. */
export interface TextMentionPageRow {
    slug: string;
    source_id: string;
    title: string | null;
    type: string | null;
    frontmatter: Record<string, unknown> | null;
    date: Date | string | null;
}

/** The live pages at `slugs` in `sourceIds`, in no set order (the entity card's text-mention probe; the caller keeps the keyword hits only). */
export async function readTextMentionPages(exec: TimedRawRead, sourceIds: readonly string[], slugs: readonly string[]): Promise<TextMentionPageRow[]> {
    return exec.executeRaw<TextMentionPageRow>(`SELECT slug, source_id, title, type, frontmatter, COALESCE(effective_date, updated_at) AS date
       FROM pages WHERE deleted_at IS NULL AND source_id = ANY($1::text[]) AND slug = ANY($2::text[])`, [[...sourceIds], [...slugs]]);
}

/** The entity resolver's privacy on a page read: none, the caller page policy, or the remote read floor. */
export type ResolverPrivacy = Exclude<RetirementPrivacy, 'member_access'>;

/** A live page the entity resolver weighs: its slug and type. */
export interface LivePageTypeRow {
    slug: string;
    type: string | null;
}

/**
 * The live pages of the source among `slugs`, retired or not, with their types, that `privacy` admits, each once, in
 * no set order (entities/resolve.ts `resolveStrictEntityReference`).
 */
export async function readLivePageTypes(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], privacy: ResolverPrivacy): Promise<LivePageTypeRow[]> {
    const { text, params } = renderFragment(sqlFragment `SELECT p.slug, p.type FROM pages p
      WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND p.slug = ANY(${[...slugs]}::text[]) ${retirementPrivacySql(privacy)}`);
    return exec.executeRaw<LivePageTypeRow>(text, params);
}

/**
 * Which title-similarity read of the entity resolver: `same_name` (the strict resolver's same-name arm, five pages),
 * `near` (the refusal's nearest entity pages, twenty) or `fuzzy` (`tryFuzzyMatch`, five, with the score, no privacy).
 */
export type TrigramCandidateQuery = {
    arm: 'same_name' | 'near';
    titleLc: string;
    slugFragment: string;
    privacy: ResolverPrivacy;
} | {
    arm: 'fuzzy';
    titleLc: string;
    slugFragment: string;
};

/** A title-similarity candidate; `score` (the larger of the title and slug trigram similarity) only on the `fuzzy` arm. */
export interface TrigramCandidateRow {
    slug: string;
    title: string;
    type: string | null;
    score?: number;
}

/**
 * The live, non-retired pages of the source whose lowered title is trigram-similar (`%`) to `titleLc` or whose slug
 * contains `slugFragment` (ILIKE, so `%` and `_` stay wildcards), best similarity first, then by slug. The statements
 * name `$1` the source, `$2` the lowered title and `$3` the slug fragment by hand, as entities/resolve.ts sent them,
 * because the title and fragment appear twice; no interpolated value is bound. Throws pg_trgm's error where the
 * extension is missing (the callers catch it).
 */
export async function readTrigramCandidates(exec: LegacyUnscopedRead, sourceId: string, q: TrigramCandidateQuery): Promise<TrigramCandidateRow[]> {
    const retired = trustedSql(retiredPageSql(q.arm === 'fuzzy' ? 'pages' : 'p'));
    const fragment = q.arm === 'fuzzy'
        ? sqlFragment `${trustedSql(`SELECT slug, title, type,
         GREATEST(
           similarity(lower(title), $2),
           similarity(slug, $3)
         ) AS score
       FROM pages
       WHERE source_id = $1
         AND deleted_at IS NULL
         AND NOT `)}${retired}${trustedSql(`
         AND (
           lower(title) % $2
           OR slug ILIKE '%' || $3 || '%'
         )
       ORDER BY score DESC, slug COLLATE "C" ASC
       LIMIT 5`)}`
        : q.arm === 'same_name'
            ? sqlFragment `${trustedSql(`SELECT p.slug, p.title, p.type FROM pages p
          WHERE p.source_id = $1 AND p.deleted_at IS NULL `)}${retirementPrivacySql(q.privacy)} AND NOT ${retired}${trustedSql(`
            AND (lower(p.title) % $2 OR p.slug ILIKE '%' || $3 || '%')
          ORDER BY GREATEST(similarity(lower(p.title), $2), similarity(p.slug, $3)) DESC, p.slug COLLATE "C" ASC
          LIMIT 5`)}`
            : sqlFragment `${trustedSql(`SELECT p.slug, p.title, p.type FROM pages p
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND NOT `)}${retired} ${retirementPrivacySql(q.privacy)}${trustedSql(`
        AND (lower(p.title) % $2 OR p.slug ILIKE '%' || $3 || '%')
      ORDER BY GREATEST(similarity(lower(p.title), $2), similarity(p.slug, $3)) DESC, p.slug COLLATE "C" ASC
      LIMIT 20`)}`;
    const { text, params } = renderFragment(fragment);
    if (params.length !== 0)
        throw new Error('readTrigramCandidates: a fragment bound a value ahead of the hand-numbered parameters');
    return exec.executeRaw<TrigramCandidateRow>(text, [sourceId, q.titleLc, q.slugFragment]);
}

/** Which prefix read of the entity resolver: `patterns` (findPrefixCandidates, `LIKE ANY`, ten) or `pattern` (tryPrefixExpansion, one `LIKE`, five). */
export type PrefixCandidateQuery = {
    patterns: readonly string[];
} | {
    pattern: string;
};

/** A prefix candidate with its connection count: inbound plus outbound ranking links plus content chunks. */
export interface PrefixCandidateRow {
    slug: string;
    connection_count: number;
}

/**
 * The live, non-retired pages of the source whose slug matches the LIKE pattern (or any of the patterns), most connected
 * first (inbound and outbound ranking links, `rankingLinkSql`, plus every content chunk), then by slug.
 */
export async function readPrefixCandidates(exec: LegacyUnscopedRead, sourceId: string, q: PrefixCandidateQuery): Promise<PrefixCandidateRow[]> {
    const inbound = trustedSql(rankingLinkSql('l'));
    const retired = trustedSql(retiredPageSql('p'));
    const fragment = 'patterns' in q
        ? sqlFragment `SELECT p.slug,
              ((SELECT COUNT(*)::int FROM links l WHERE l.to_page_id = p.id AND ${inbound})
               + (SELECT COUNT(*)::int FROM links l WHERE l.from_page_id = p.id AND ${inbound})
               + (SELECT COUNT(*)::int FROM content_chunks WHERE page_id = p.id))
                AS connection_count
       FROM pages p
       WHERE p.source_id = ${sourceId}
         AND p.deleted_at IS NULL
         AND NOT ${retired}
         AND p.slug LIKE ANY(${[...q.patterns]}::text[])
       ORDER BY connection_count DESC, p.slug COLLATE "C" ASC
       LIMIT 10`
        : sqlFragment `SELECT p.slug,
                ((SELECT COUNT(*)::int FROM links l WHERE l.to_page_id = p.id AND ${inbound})
                 + (SELECT COUNT(*)::int FROM links l WHERE l.from_page_id = p.id AND ${inbound})
                 + (SELECT COUNT(*)::int FROM content_chunks WHERE page_id = p.id))
                  AS connection_count
         FROM pages p
         WHERE p.source_id = ${sourceId}
           AND p.deleted_at IS NULL
           AND NOT ${retired}
           AND p.slug LIKE ${q.pattern}
         ORDER BY connection_count DESC, p.slug COLLATE "C" ASC
         LIMIT 5`;
    const { text, params } = renderFragment(fragment);
    return exec.executeRaw<PrefixCandidateRow>(text, params);
}
