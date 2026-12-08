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
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }): Promise<R[]>;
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
