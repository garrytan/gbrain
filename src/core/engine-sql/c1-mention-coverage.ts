/**
 * C1 carry (row 2c-4): mention coverage's typed reads, a byte copy of rust-engine/main 31dafce26a
 * src/core/engine-sql/entity-reads.ts:36-179 below the imports. Coverage (mentions/coverage.ts) and the mention pass
 * (mentions/pass.ts) count through these members on every engine; the Rust store serves the same members
 * (store-members/c1-mention-coverage.ts). `excludePrivate` applies the caller's private-page filter.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import type { SqlExecutor } from './executor.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import { MENTION_COUNT_MARGIN_SECONDS } from './mention-pass.ts';
import { privatePagesFilterForCaller } from '../search/private-visibility.ts';

export interface MentionDueQuery {
  /** One source; null or absent counts every source. */
  sourceId?: string | null;
  /** The extractor version a page's mention state must carry to be current. */
  mentionVersion: number;
  /** Also count pages of these types whose derived aliases are behind their content or `version`. */
  aliases?: { types: readonly string[]; version: number };
  /** Leave out the pages the caller may not read (`privatePagesFilterForCaller`): an untrusted caller's count. */
  excludePrivate?: boolean;
}

/** A coverage count for one caller: `excludePrivate` leaves out the pages an untrusted caller may not read. */
export interface CoverageCountOpts { excludePrivate?: boolean }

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
  return exec.executeRaw<MentionIndexStatusRow>(
    `SELECT source_id, state, pending, to_char(counted_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS counted_at, last_pass_at, policy_fingerprint FROM mention_index_status WHERE source_id = ANY($1::text[])`, [sourceIds]);
}

/**
 * The live (not soft-deleted) pages of one source: mention coverage's pending count for a source with no status row.
 * `excludePrivate` leaves out the pages the caller may not read.
 */
export async function countLivePagesInSource(exec: LegacyUnscopedRead, sourceId: string, opts: CoverageCountOpts = {}): Promise<number> {
  if (!opts.excludePrivate) {
    const [n] = await exec.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id = $1 AND deleted_at IS NULL', [sourceId]);
    return Number(n?.n ?? 0);
  }
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS n FROM pages WHERE source_id = ${sourceId} AND deleted_at IS NULL AND ${trustedSql(privatePagesFilterForCaller('pages'))}`);
  const [n] = await exec.executeRaw<{ n: number }>(text, params);
  return Number(n?.n ?? 0);
}

/**
 * Live pages of one source written at or after `since` (a timestamptz text, `-infinity` for no
 * bound) that are not scanned at their current content or at `mentionVersion`: what mention
 * coverage adds to a status row's saved count. The bound binds as text: postgres.js serializes a
 * timestamptz parameter through `new Date()`, which cannot hold `-infinity`. `excludePrivate` leaves out the pages
 * the caller may not read.
 */
export async function countMentionDueSince(exec: LegacyUnscopedRead, sourceId: string, since: string, mentionVersion: number,
  opts: CoverageCountOpts = {}): Promise<number> {
  if (!opts.excludePrivate) {
    const [n] = await exec.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = $1 AND p.updated_at >= $2::text::timestamptz AND p.deleted_at IS NULL
          AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $3)`,
        [sourceId, since, mentionVersion]);
    return Number(n?.n ?? 0);
  }
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = ${sourceId} AND p.updated_at >= ${since}::text::timestamptz AND p.deleted_at IS NULL
          AND (s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM ${mentionVersion}) AND ${trustedSql(privatePagesFilterForCaller('p'))}`);
  const [n] = await exec.executeRaw<{ n: number }>(text, params);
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
  await exec.executeRaw(
        `UPDATE mention_index_status SET pending = $2, counted_at = COALESCE($5::text::timestamptz, now()) - ($6::int * interval '1 second'), policy_fingerprint = $3, updated_at = now(),
                state = CASE WHEN state = 'complete' AND $2::int > 0 THEN 'pending' ELSE state END
          WHERE source_id = $1 AND policy_fingerprint IS NOT DISTINCT FROM $4`,
        [sourceId, r.pending, r.fingerprint, r.expectedFingerprint, r.countedAt ?? null, MENTION_COUNT_MARGIN_SECONDS]);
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
  const due = sqlFragment`(s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM ${q.mentionVersion})`;
  const aliasDue = q.aliases
    ? sqlFragment` OR (p.type = ANY(${[...q.aliases.types]}::text[]) AND (s.alias_revision IS DISTINCT FROM p.knowledge_revision OR s.alias_version IS DISTINCT FROM ${q.aliases.version}))`
    : sqlFragment``;
  const priv = q.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('p'))}` : sqlFragment``;
  return sqlFragment`FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.deleted_at IS NULL AND (${source}::text IS NULL OR p.source_id = ${source}) AND (${due}${aliasDue})${priv}`;
}

/** Live pages due for the mention pass: no mention state, or state behind the page's content or the extractor version. */
export async function countPagesDueForMentions(exec: LegacyUnscopedRead, q: MentionDueQuery): Promise<number> {
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS n ${dueForMentionsFrom(q)}`);
  const rows = await exec.executeRaw<{ n: number }>(text, params);
  return Number(rows[0]?.n ?? 0);
}

/**
 * `countPagesDueForMentions` and the time of its own statement, read in that statement so no write can fall between the
 * count and the time. A status write saves the time (less the margin) as `counted_at`.
 */
export async function countPagesDueForMentionsAt(exec: LegacyUnscopedRead, q: MentionDueQuery): Promise<MentionDueCountAt> {
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS n, ${trustedSql(STATEMENT_TIME_US)} AS counted_at ${dueForMentionsFrom(q)}`);
  const rows = await exec.executeRaw<{ n: number; counted_at: string }>(text, params);
  return { n: Number(rows[0]?.n ?? 0), countedAt: String(rows[0]?.counted_at) };
}
