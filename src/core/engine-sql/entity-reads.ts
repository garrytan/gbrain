/**
 * Entity and mention reads the CLI made through `engine.executeRaw` (internal/docs/research/rust-cli-executeraw-map.md): one SQL
 * implementation for both engines, so the call sites can name a typed engine member and a Rust brain can answer them.
 * Each statement is the one its call site ran, with the same parameters; the call site keeps its own fallbacks.
 */
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import type { SqlExecutor } from './executor.ts';
import { extractionLagStatement } from './pages.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { MENTION_COUNT_MARGIN_SECONDS } from './mention-pass.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { callerAccessAllowedSql, privatePagesFilterForCaller, remoteReadFloorSql } from '../search/private-visibility.ts';
import { QUARANTINE_KEY, quarantineFilterFragment } from '../quarantine.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { rankingLinkSql } from '../link-ranking-policy.ts';
import { ignoredPrivacyLabelSql, NOTICE_READ_TIMEOUT_MS, privacyLabelKeySql, SCAN_CAP } from '../search/ignored-privacy-labels.ts';

/**
 * An engine's own `executeRaw`, for the reads whose call sites bound them with `timeoutMs` (a transaction-local
 * `statement_timeout` on Postgres; PGLite ignores it). The engine passes itself so the bound holds as before.
 */
export interface TimedRawRead {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean }): Promise<R[]>;
}

/** The newest mention pass time (ISO, UTC, whole seconds) over every source or one source; null when no pass ran. */
export async function readMentionLastPass(exec: LegacyUnscopedRead, sourceId?: string | null): Promise<string | null> {
  const source = sourceId ?? null;
  const { text, params } = renderFragment(sqlFragment`SELECT to_char(max(last_pass_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS last FROM mention_index_status
      WHERE (${source}::text IS NULL OR source_id = ${source})`);
  const [row] = await exec.executeRaw<{ last: string | null }>(text, params);
  return row?.last ?? null;
}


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

/** Live pages of one source whose titles may name `subject`, by slug, with frontmatter `identity` as text. */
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

/**
 * The live pages of one source at `slugs`, in no set order, with frontmatter `identity` as text (mentions/siblings.ts
 * `siblingCanonical`: whether two or three pages one name resolved to form one identity-sibling group).
 */
export async function readSiblingGroupRows(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: { excludePrivate?: boolean } = {}): Promise<SiblingCandidateRow[]> {
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
        WHERE source_id = ${sourceId} AND deleted_at IS NULL AND slug = ANY(${[...slugs]}::text[])${priv}`);
  return exec.executeRaw<SiblingCandidateRow>(text, params);
}

/**
 * The first of `slugs` at which a live page sits in the source and is (`retired: true`) or is not (`retired: false`) a
 * retired page (entities/resolve.ts `retiredPageSql`), or is either when `retired` is omitted; null otherwise.
 */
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

export interface FuzzyEntityCandidateRow { slug: string; title: string; type: string | null; score: number }

/**
 * The fuzzy entity lookup's statement (entities/resolve.ts `tryFuzzyMatch`), spelled out because `$2` and `$3` each
 * bind twice: a fragment would number every use. The retirement test is `retiredPageSql('pages')` as text; the pin
 * test (test/entity-fuzzy-candidates-sql.test.ts) holds it to that builder.
 */
const FUZZY_ENTITY_CANDIDATES_SQL = `SELECT slug, title, type,
         GREATEST(
           similarity(lower(title), $2),
           similarity(slug, $3)
         ) AS score
       FROM pages
       WHERE source_id = $1
         AND deleted_at IS NULL
         AND NOT (lower(COALESCE(pages.frontmatter->>'canonical', '')) IN ('false', 'no')
    OR btrim(COALESCE(pages.frontmatter->>'superseded_by', '')) <> ''
    OR btrim(COALESCE(pages.frontmatter->>'merged_into', '')) <> ''
    OR lower(COALESCE(pages.frontmatter->>'status', '')) ~ '(^|[^a-z])(alias|redirect|redirected)([^a-z]|$)')
         AND (
           lower(title) % $2
           OR slug ILIKE '%' || $3 || '%'
         )
       ORDER BY score DESC, slug ASC
       LIMIT 5`;

/**
 * Up to five live, unretired pages of one source whose lowercased title is trigram-similar to `title` (pg_trgm `%`)
 * or whose slug contains `fragment` (ILIKE), scored by the greater of the two pg_trgm similarities, best first and
 * then by slug. A brain without pg_trgm throws its own error (42883); the caller decides what that means.
 */
export async function findFuzzyEntityCandidates(exec: LegacyUnscopedRead, sourceId: string, title: string, fragment: string): Promise<FuzzyEntityCandidateRow[]> {
  return exec.executeRaw<FuzzyEntityCandidateRow>(FUZZY_ENTITY_CANDIDATES_SQL, [sourceId, title, fragment]);
}

/**
 * At most two of `slugs` that hold a live page of the source, in no stated order (entities/resolve.ts
 * `findExactBasenameCandidates`: the `<dir>/<basename>` slugs of a reference).
 */
export async function findExactBasenameCandidates(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[]): Promise<string[]> {
  const rows = await exec.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])
        LIMIT 2`,
    [sourceId, [...slugs]],
  );
  return rows.map(r => r.slug);
}

/**
 * The page policy a retirement hop applies to the page it reads (alias `p`), rendered in the caller's access record:
 * none, the caller's page policy (`privatePagesFilterForCaller`), the remote read floor (`remoteReadFloorSql`), or
 * member access alone (`callerAccessAllowedSql`).
 */
export type RetirementPrivacy = 'none' | 'caller' | 'floor' | 'member_access';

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
export type EntityCardMatch = { titleLc: string; slugs: readonly string[]; slugLike: string } | { slugs: readonly string[] };

/** The largest exact-slug set one entity card candidate read may expand into a database array. */
export const ENTITY_CARD_MATCH_SLUG_LIMIT = 65_535;

function invalidEntityCardMatch(why: string): never {
  throw Object.assign(new Error(`readEntityCardRows: ${why}`), { code: 'invalid_argument' });
}

/**
 * Copy and validate the match before forming a database array. Callers normally provide this typed shape, but store
 * bridges can receive decoded values: a scalar string used to spread into one lookup per character and `null` threw a
 * host TypeError before the member could return its normal invalid-input error.
 */
export function normalizedEntityCardMatch(match: unknown): EntityCardMatch {
  if (typeof match !== 'object' || match === null || Array.isArray(match)) invalidEntityCardMatch('match must be an object');
  const record = match as Record<string, unknown>;
  if (!Array.isArray(record.slugs)) invalidEntityCardMatch('slugs must be an array');
  if (record.slugs.length > ENTITY_CARD_MATCH_SLUG_LIMIT) invalidEntityCardMatch(`slugs may contain at most ${ENTITY_CARD_MATCH_SLUG_LIMIT} entries`);
  if (!record.slugs.every((slug): slug is string => typeof slug === 'string')) invalidEntityCardMatch('slugs must contain only text');
  const slugs = record.slugs.slice();
  if (!Object.hasOwn(record, 'titleLc')) return { slugs };
  if (typeof record.titleLc !== 'string' || typeof record.slugLike !== 'string') invalidEntityCardMatch('titleLc and slugLike must be text');
  return { titleLc: record.titleLc, slugs, slugLike: record.slugLike };
}

export const ENTITY_CARD_COLUMNS_SQL = `slug, source_id, title, type, frontmatter, ${boundedBodyPrefixSql('pages')} AS compiled_truth, updated_at,
              GREATEST(last_retrieved_at, (SELECT r.last_retrieved_at FROM page_retrievals r WHERE r.page_id = pages.id)) AS last_retrieved_at`;

/** The entity card's candidate rows for `match`; `excludePrivate` applies the caller's page policy over `pages`. */
export async function readEntityCardRows(exec: LegacyUnscopedRead, sourceId: string, match: EntityCardMatch,
  opts: { excludePrivate?: boolean } = {}): Promise<EntityCardRow[]> {
  const normalized = normalizedEntityCardMatch(match);
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const cols = trustedSql(ENTITY_CARD_COLUMNS_SQL);
  const { text, params } = 'titleLc' in normalized
    ? renderFragment(sqlFragment`SELECT ${cols}
         FROM pages
        WHERE deleted_at IS NULL
          AND source_id = ${sourceId}
          AND ( lower(title) = ${normalized.titleLc}
             OR slug = ANY(${normalized.slugs}::text[])
             OR slug LIKE ${normalized.slugLike} )${priv}`)
    : renderFragment(sqlFragment`SELECT ${cols}
           FROM pages
          WHERE deleted_at IS NULL AND source_id = ${sourceId} AND slug = ANY(${normalized.slugs}::text[])${priv}`);
  return exec.executeRaw<EntityCardRow>(text, params);
}

/** One retirement hop: the page, whether it is retired (`retiredPageSql`), and its trimmed redirect target. */
export interface RetirementHopRow { slug: string; type: string | null; retired: boolean; target: string | null }

/** The `AND <page policy>` clause of `privacy` on the pages row `alias` names (nothing for `none`). */
export function retirementPrivacySql(privacy: RetirementPrivacy, alias = 'p'): SqlFragment {
  switch (privacy) {
    case 'none': return sqlFragment``;
    case 'caller': return sqlFragment`AND ${trustedSql(privatePagesFilterForCaller(alias))}`;
    case 'floor': return sqlFragment`AND ${trustedSql(remoteReadFloorSql(alias))}`;
    case 'member_access': return sqlFragment`AND ${trustedSql(callerAccessAllowedSql(alias))}`;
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

export interface SlugPatternPageRow { slug: string; title: string | null }

/**
 * Live pages of one source that are not retired (`retiredPageSql`) and whose slug matches one of the LIKE `patterns`,
 * by slug, at most `limit` (doctor's person_title_duplicates stubs).
 */
export async function listUnretiredPagesBySlugPattern(exec: LegacyUnscopedRead, sourceId: string, patterns: readonly string[], limit: number): Promise<SlugPatternPageRow[]> {
  const cap = Math.max(0, Math.floor(limit));
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title FROM pages
          WHERE source_id = ${sourceId} AND deleted_at IS NULL AND slug LIKE ANY(${[...patterns]}::text[]) AND NOT ${trustedSql(retiredPageSql('pages'))}
          ORDER BY slug COLLATE "C" LIMIT ${cap}`);
  return exec.executeRaw<SlugPatternPageRow>(text, params);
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
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter,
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
export async function listVisibleNameVariantCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery,
  opts: { excludePrivate?: boolean } = {}): Promise<NameVariantCandidateRow[]> {
  const limit = Math.max(0, Math.floor(q.limit));
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT slug, title, type, frontmatter,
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
export interface NameVariantCardCandidateRow extends EntityCardRow { probe_hits: number }

/**
 * listVisibleNameVariantCandidates as entity-card rows (the entity card's name-variant arm, verbs/entity-variants.ts):
 * the same candidates under the same page policy, with the card columns, most probe hits first, then the shortest
 * title, then by slug, at most `limit`.
 */
export async function listNameVariantCardCandidates(exec: LegacyUnscopedRead, sourceId: string, q: NameVariantCandidateQuery,
  opts: { excludePrivate?: boolean } = {}): Promise<NameVariantCardCandidateRow[]> {
  const limit = Math.max(0, Math.floor(q.limit));
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(ENTITY_CARD_COLUMNS_SQL)},
                (SELECT count(*)::int FROM unnest(${[...q.probes]}::text[]) w WHERE pages.title ILIKE w OR pages.slug ILIKE w) AS probe_hits
           FROM pages
          WHERE deleted_at IS NULL AND source_id = ${sourceId}
            AND (type = ANY(${[...q.types]}::text[]) OR slug LIKE ANY(${[...q.slugPatterns]}::text[]))
            AND (title ILIKE ANY(${[...q.probes]}::text[]) OR slug ILIKE ANY(${[...q.probes]}::text[]))${priv}
          ORDER BY probe_hits DESC, length(title), slug COLLATE "C"
          LIMIT ${limit}`);
  return exec.executeRaw<NameVariantCardCandidateRow>(text, params);
}

export interface VariantPageRow { slug: string; title: string | null; type: string | null; frontmatter: Record<string, unknown> | null }

/**
 * The live pages of the source at `slugs`, in `slugs` order (a repeated slug reads once per mention), as the
 * name-variant rows (slug, title, type, frontmatter); with `excludePrivate`, only pages the caller may read
 * (`privatePagesFilterForCaller`).
 */
export async function readVisibleVariantPages(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[],
  opts: { excludePrivate?: boolean } = {}): Promise<VariantPageRow[]> {
  if (slugs.length === 0) return [];
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`SELECT pages.slug, pages.title, pages.type, pages.frontmatter
         FROM unnest(${[...slugs]}::text[]) WITH ORDINALITY AS wanted(slug, n)
         JOIN pages ON pages.source_id = ${sourceId} AND pages.slug = wanted.slug AND pages.deleted_at IS NULL${priv}
        ORDER BY wanted.n`);
  return exec.executeRaw<VariantPageRow>(text, params);
}

export interface InboundLinkerCountRow { source_id: string; slug: string; n: number }

/**
 * For each page at (`sourceIds[i]`, `slugs[i]`) with inbound links, the number of distinct pages linking to it, any
 * link kind, deleted or not; pages with none are absent (doctor's person_title_duplicates link counts).
 */
export async function countDistinctInboundLinkers(exec: LegacyUnscopedRead, sourceIds: readonly string[], slugs: readonly string[]): Promise<InboundLinkerCountRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.source_id, p.slug, count(DISTINCT l.from_page_id)::int AS n
           FROM pages p JOIN links l ON l.to_page_id = p.id
          WHERE (p.source_id, p.slug) IN (SELECT * FROM unnest(${[...sourceIds]}::text[], ${[...slugs]}::text[]))
          GROUP BY p.source_id, p.slug`);
  const rows = await exec.executeRaw<InboundLinkerCountRow>(text, params);
  return rows.map(row => ({ source_id: row.source_id, slug: row.slug, n: Number(row.n) }));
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

export interface IgnoredLabelPageRow { type: string | null; frontmatter: Record<string, unknown> | null }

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

/** The pages `entityAnchoredPages` reads per entity, besides the entity page (MAX_ANCHORED, search/entity-anchor.ts). */
export const ENTITY_ANCHORED_LIMIT = 10;

export interface EntityAnchoredPages { entity: { id: number; title: string | null } | null; pages: Array<{ id: number; slug: string }> }

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The same escape for a title inside a statement (`regexp_replace`): the characters, the replacement (a backslash, then the match) and the
// word-boundary ends of the pattern. The set puts `]` first and `[` last so neither opens a collating element.
const REGEX_SPECIALS = '[]\\\\.*+?^${}()|[]';
const REGEX_ESCAPED = '\\\\\\&';
const WORD_OPEN = '\\m(';
const WORD_CLOSE = ')\\M';

/**
 * The live entity page at `entitySlug` in the source, then up to ENTITY_ANCHORED_LIMIT other live pages (no question,
 * synthesis or pinned-question page) whose compiled truth names it as a word (its last slug segment or its title, each
 * of three characters or more, case-insensitively) or that link to it by a ranking link, newest first, then by id.
 * The pinned-question marker and the ranking link types are written out: the dynamic-SQL guard allows `$4` twice
 * only in a static statement, and the caller raw-SQL pins rebuild both texts from their constants. Under a page policy
 * (`privacy` other than `none`) the entity must be a page the policy admits, else the answer is no entity and no pages
 * (as for a missing one), and the policy applies to the anchored pages before the order and the limit of ten. A ranking link
 * anchors a page under a policy only when the page that authored it (its origin), if it has one, is live, admitted by the policy
 * and, when `grantedSources` is given, in one of those sources: the link is evidence the caller may not see otherwise.
 */
export async function readEntityAnchoredPages(exec: TimedRawRead, sourceId: string, entitySlug: string, privacy: ResolverPrivacy = 'none',
  grantedSources?: readonly string[]): Promise<EntityAnchoredPages> {
  if (privacy !== 'none') {
    // Under a page policy (see the doc above) the entity page and every anchored page must be one `privacy` admits, and the policy
    // applies before the order and the limit, so a hidden page never takes one of the places. It is one statement: the entity check
    // (a CTE) and the anchored read share one snapshot, so a page whose readers change cannot pass the check and then be read. An
    // entity the policy hides (or that is missing) is no entity and names no page. The word pattern is built in the statement from
    // the entity's own title (the last slug segment is escaped here); an entity with no name of three characters matches no text.
    const tail = entitySlug.split('/').pop()!;
    const originSources = grantedSources === undefined ? sqlFragment`` : sqlFragment`AND og.source_id = ANY(${[...grantedSources]}::text[])`;
    const { text, params } = renderFragment(sqlFragment`WITH e AS (
         SELECT p.id, p.title FROM pages p WHERE p.source_id = ${sourceId} AND p.slug = ${entitySlug} AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} ${retirementPrivacySql(privacy)}
       ), a AS (
         SELECT q.id, q.slug, COALESCE(q.effective_date, q.updated_at) AS anchored_at FROM pages q, e
          WHERE q.source_id = ${sourceId} AND q.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'q'))} AND q.slug <> ${entitySlug}
            AND q.type NOT IN ('question', 'synthesis') AND NOT (q.frontmatter ? 'pinned_question') ${retirementPrivacySql(privacy, 'q')}
            AND (q.compiled_truth ~* (${WORD_OPEN}::text || concat_ws('|', ${tail.length >= 3 ? escapeRegex(tail) : null}::text, CASE WHEN char_length(e.title) >= 3 THEN regexp_replace(e.title, ${REGEX_SPECIALS}::text, ${REGEX_ESCAPED}::text, 'g') END) || ${WORD_CLOSE}::text)
                 OR EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = q.id AND l.to_page_id = e.id AND l.link_type <> ALL(ARRAY['amends']::text[])
                   AND (l.origin_page_id IS NULL OR EXISTS (SELECT 1 FROM pages og WHERE og.id = l.origin_page_id AND og.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'og'))} ${originSources} ${retirementPrivacySql(privacy, 'og')}))))
          ORDER BY anchored_at DESC, q.id DESC LIMIT 10)
       SELECT e.id AS entity_id, e.title AS entity_title, a.id AS page_id, a.slug AS page_slug
         FROM e LEFT JOIN a ON true ORDER BY a.anchored_at DESC NULLS LAST, a.id DESC`);
    const rows = await exec.executeRaw<{ entity_id: number; entity_title: string | null; page_id: number | null; page_slug: string | null }>(text, params);
    if (rows.length === 0) return { entity: null, pages: [] };
    return {
      entity: { id: Number(rows[0]!.entity_id), title: rows[0]!.entity_title },
      pages: rows.flatMap(r => (r.page_id === null ? [] : [{ id: Number(r.page_id), slug: r.page_slug! }])),
    };
  }
  const entityRead = renderFragment(sqlFragment`SELECT id, title FROM pages WHERE source_id = ${sourceId} AND slug = ${entitySlug} AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))}`);
  const [entity] = await exec.executeRaw<{ id: number; title: string | null }>(entityRead.text, entityRead.params);
  const names = [...new Set([entitySlug.split('/').pop()!, ...(entity?.title ? [entity.title] : [])].filter(n => n.length >= 3))];
  const pattern = `\\m(${names.map(escapeRegex).join('|')})\\M`;
  const entityId = entity?.id ?? null;
  const anchored = renderFragment(sqlFragment`SELECT p.id, p.slug FROM pages p WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))} AND p.slug <> ${entitySlug}
       AND p.type NOT IN ('question', 'synthesis') AND NOT (p.frontmatter ? 'pinned_question')
       AND (p.compiled_truth ~* ${pattern} OR (${entityId}::integer IS NOT NULL AND EXISTS (SELECT 1 FROM links l WHERE l.from_page_id = p.id AND l.to_page_id = ${entityId}::integer AND l.link_type <> ALL(ARRAY['amends']::text[]))))
     ORDER BY COALESCE(p.effective_date, p.updated_at) DESC, p.id DESC LIMIT 10`);
  const rows = await exec.executeRaw<{ id: number; slug: string }>(anchored.text, anchored.params);
  return { entity: entity ? { id: Number(entity.id), title: entity.title } : null, pages: rows.map(r => ({ id: Number(r.id), slug: r.slug })) };
}

/** The title of each page id, deleted or not, in no set order; the anchored rows were authorized by getChunkWindows first. */
export async function readPageTitlesById(exec: TimedRawRead, ids: readonly number[]): Promise<Array<{ id: number; title: string }>> {
  const rows = await exec.executeRaw<{ id: number; title: string }>('SELECT id, title FROM pages WHERE id = ANY($1::int[])', [[...ids]]);
  return rows.map(r => ({ id: Number(r.id), title: r.title }));
}

/**
 * The stored `chunker_version` of the page row with id `pageId`, live, soft-deleted or segmented, as
 * `{ chunker_version }`; null when no row has the id (search/safe-chunks.ts provenanceDistrusted: a negative version
 * is a body write that removed a protected fence).
 */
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

/**
 * Up to ENTITY_ANCHORED_LIMIT live pages of the source whose slug starts with `prefix` (taken literally: `\`, `%` and
 * `_` are escaped for LIKE), no question, synthesis or pinned-question page, newest first by
 * `COALESCE(effective_date, updated_at)`, then by id (search/entity-anchor.ts prefixAnchoredPages). The pinned-question
 * marker and the limit are written out, as in readEntityAnchoredPages; the caller raw-SQL pins rebuild both.
 */
export async function readPrefixAnchoredPages(exec: TimedRawRead, sourceId: string, prefix: string): Promise<Array<{ id: number; slug: string }>> {
  const likePattern = `${prefix.replace(/[\\%_]/g, '\\$&')}%`;
  const prefixed = renderFragment(sqlFragment`SELECT id, slug FROM pages WHERE source_id = ${sourceId} AND deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'pages'))} AND slug LIKE ${likePattern}
       AND type NOT IN ('question', 'synthesis') AND NOT (frontmatter ? 'pinned_question')
     ORDER BY COALESCE(effective_date, updated_at) DESC, id DESC LIMIT 10`);
  const rows = await exec.executeRaw<{ id: number; slug: string }>(prefixed.text, prefixed.params);
  return rows.map(r => ({ id: Number(r.id), slug: r.slug }));
}

/**
 * One page a text-mention probe lists; `date` is `COALESCE(effective_date, updated_at)`. `frontmatter` holds only the keys the callers
 * read (`account`, `quarantine`), and none of the rest of the page's frontmatter.
 */
export interface TextMentionPageRow { slug: string; source_id: string; title: string | null; type: string | null; frontmatter: Record<string, unknown> | null; date: Date | string | null }

/** The frontmatter keys a text-mention caller reads: `account` (the loops) and `quarantine` (the entity text-mention verb). */
const TEXT_MENTION_FRONTMATTER_KEYS: readonly string[] = ['account', QUARANTINE_KEY];

/** The most bytes the rows of one text-mention read may add up to (the 16 MiB of MAX_LISTED_SLUG_BYTES in served/remote-arg-scope.ts). */
const TEXT_MENTION_MAX_BYTES = 16 << 20;

/**
 * The live pages at `slugs` in `sourceIds`, in no set order (the entity card's text-mention probe; the caller keeps the keyword hits only).
 * Each row keeps the frontmatter keys the callers read and no other, and the rows are bounded: when their slugs, titles, types and
 * projected frontmatter add up to more than TEXT_MENTION_MAX_BYTES the read answers no row and fails with `probe_too_large` (the Rust
 * store's answer; the byte count is the text form of each value, so the two engines count within a few bytes of each other).
 * `excludePrivate` leaves out the pages the caller's page policy hides before any byte is counted (remote callers).
 */
export async function readTextMentionPages(exec: TimedRawRead, sourceIds: readonly string[], slugs: readonly string[], opts: { excludePrivate?: boolean } = {}): Promise<TextMentionPageRow[]> {
  // The caller's page privacy is part of `kept`, ahead of the byte total: a page the caller may not read adds no byte to the bound, so
  // the bound and the refusal cannot tell it from an absent page.
  const priv = opts.excludePrivate ? sqlFragment` AND ${trustedSql(privatePagesFilterForCaller('pages'))}` : sqlFragment``;
  const { text, params } = renderFragment(sqlFragment`WITH kept AS (
       SELECT slug, source_id, title, type, COALESCE(effective_date, updated_at) AS date,
              (SELECT COALESCE(jsonb_object_agg(f.key, f.value), '{}'::jsonb) FROM jsonb_each(CASE WHEN jsonb_typeof(frontmatter) = 'object' THEN frontmatter ELSE '{}'::jsonb END) AS f WHERE f.key = ANY(${[...TEXT_MENTION_FRONTMATTER_KEYS]}::text[])) AS frontmatter
         FROM pages WHERE deleted_at IS NULL AND source_id = ANY(${[...sourceIds]}::text[]) AND slug = ANY(${[...slugs]}::text[])${priv}
     ), total AS (
       SELECT COALESCE(SUM(octet_length(slug) + octet_length(source_id) + COALESCE(octet_length(title), 0) + COALESCE(octet_length(type), 0)
                           + octet_length(frontmatter::text)), 0)::bigint AS bytes FROM kept
     )
     SELECT total.bytes, kept.slug, kept.source_id, kept.title, kept.type, kept.frontmatter, kept.date
       FROM total LEFT JOIN kept ON total.bytes <= ${TEXT_MENTION_MAX_BYTES}::bigint`);
  const rows = await exec.executeRaw<TextMentionPageRow & { bytes: number | string }>(text, params);
  if (rows.length > 0 && Number(rows[0]!.bytes) > TEXT_MENTION_MAX_BYTES) {
    throw Object.assign(new Error(`the pages the probe lists hold more than ${TEXT_MENTION_MAX_BYTES} bytes of slugs, titles and frontmatter: list fewer pages`), { code: 'probe_too_large' });
  }
  return rows.filter(r => r.slug !== null).map(({ bytes: _bytes, ...row }) => row);
}

/**
 * The slugs among `slugs` at which a live page sits in the source, retired or not, each once, in no set order
 * (entities/resolve.ts `tryOrgDirVariant`); `limit: 2` stops at two (`findExactBasenameCandidates`).
 */
export async function readLiveSlugs(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], opts: { limit?: 2 } = {}): Promise<string[]> {
  const rows = opts.limit === 2
    ? await exec.executeRaw<{ slug: string }>(
      `SELECT slug FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])
        LIMIT 2`, [sourceId, [...slugs]])
    : await exec.executeRaw<{ slug: string }>(
      'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])', [sourceId, [...slugs]]);
  return rows.map(row => row.slug);
}

/** The entity resolver's privacy on a page read: none, the caller page policy, or the remote read floor. */
export type ResolverPrivacy = Exclude<RetirementPrivacy, 'member_access'>;

/** A live page the entity resolver weighs: its slug and type. */
export interface LivePageTypeRow { slug: string; type: string | null }

/**
 * The live pages of the source among `slugs`, retired or not, with their types, that `privacy` admits, each once, in
 * no set order (entities/resolve.ts `resolveStrictEntityReference`).
 */
export async function readLivePageTypes(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], privacy: ResolverPrivacy): Promise<LivePageTypeRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug, p.type FROM pages p
      WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND p.slug = ANY(${[...slugs]}::text[]) ${retirementPrivacySql(privacy)}`);
  return exec.executeRaw<LivePageTypeRow>(text, params);
}

/**
 * Which title-similarity read of the entity resolver: `same_name` (the strict resolver's same-name arm, five pages),
 * `near` (the refusal's nearest entity pages, twenty) or `fuzzy` (`tryFuzzyMatch`, five, with the score, no privacy).
 */
export type TrigramCandidateQuery =
  | { arm: 'same_name' | 'near'; titleLc: string; slugFragment: string; privacy: ResolverPrivacy }
  | { arm: 'fuzzy'; titleLc: string; slugFragment: string };

/** A title-similarity candidate; `score` (the larger of the title and slug trigram similarity) only on the `fuzzy` arm. */
export interface TrigramCandidateRow { slug: string; title: string; type: string | null; score?: number }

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
    ? sqlFragment`${trustedSql(`SELECT slug, title, type,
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
      ? sqlFragment`${trustedSql(`SELECT p.slug, p.title, p.type FROM pages p
          WHERE p.source_id = $1 AND p.deleted_at IS NULL `)}${retirementPrivacySql(q.privacy)} AND NOT ${retired}${trustedSql(`
            AND (lower(p.title) % $2 OR p.slug ILIKE '%' || $3 || '%')
          ORDER BY GREATEST(similarity(lower(p.title), $2), similarity(p.slug, $3)) DESC, p.slug COLLATE "C" ASC
          LIMIT 5`)}`
      : sqlFragment`${trustedSql(`SELECT p.slug, p.title, p.type FROM pages p
      WHERE p.source_id = $1 AND p.deleted_at IS NULL AND NOT `)}${retired} ${retirementPrivacySql(q.privacy)}${trustedSql(`
        AND (lower(p.title) % $2 OR p.slug ILIKE '%' || $3 || '%')
      ORDER BY GREATEST(similarity(lower(p.title), $2), similarity(p.slug, $3)) DESC, p.slug COLLATE "C" ASC
      LIMIT 20`)}`;
  const { text, params } = renderFragment(fragment);
  if (params.length !== 0) throw new Error('readTrigramCandidates: a fragment bound a value ahead of the hand-numbered parameters');
  return exec.executeRaw<TrigramCandidateRow>(text, [sourceId, q.titleLc, q.slugFragment]);
}

/** Which prefix read of the entity resolver: `patterns` (findPrefixCandidates, `LIKE ANY`, ten) or `pattern` (tryPrefixExpansion, one `LIKE`, five). */
export type PrefixCandidateQuery = ({ patterns: readonly string[] } | { pattern: string }) & {
  /** The page policy of the candidates and of the other page of each counted link (default `none`: every page). */
  privacy?: ResolverPrivacy;
  /** When set, a counted link's other page must sit in one of these sources (a remote caller's granted sources). */
  countSources?: readonly string[];
};

/** A prefix candidate with its connection count: inbound plus outbound ranking links plus content chunks. */
export interface PrefixCandidateRow { slug: string; connection_count: number }

/**
 * The live, non-retired pages of the source whose slug matches the LIKE pattern (or any of the patterns) and that
 * `q.privacy` admits, most connected first (inbound and outbound ranking links, `rankingLinkSql`, plus every content
 * chunk), then by slug. Under `q.privacy` or `q.countSources`, a link counts only when its other page, and the page that authored it (its origin,
 * when it has one), are live, sit in `q.countSources` (when set) and are admitted by `q.privacy`: a page the caller may not read, or outside its sources,
 * moves no count, no order and no place under the limit (the page policy runs before the ranking and the limit).
 */
export async function readPrefixCandidates(exec: LegacyUnscopedRead, sourceId: string, q: PrefixCandidateQuery): Promise<PrefixCandidateRow[]> {
  const inbound = trustedSql(rankingLinkSql('l'));
  const retired = trustedSql(retiredPageSql('p'));
  const privacy = q.privacy ?? 'none';
  const scoped = privacy !== 'none' || q.countSources !== undefined;
  // The other page of a counted link: live, in the counted sources and admitted by the policy.
  const fromPage = sqlFragment`l.from_page_id`;
  const toPage = sqlFragment`l.to_page_id`;
  const live = (alias: 'o' | 'og', id: SqlFragment): SqlFragment => {
    const a = alias === 'o' ? trustedSql('o') : trustedSql('og');
    const inSources = q.countSources === undefined ? sqlFragment`` : sqlFragment`AND ${a}.source_id = ANY(${[...q.countSources]}::text[])`;
    return sqlFragment`EXISTS (SELECT 1 FROM pages ${a} WHERE ${a}.id = ${id} AND ${a}.deleted_at IS NULL ${inSources} ${retirementPrivacySql(privacy, alias)})`;
  };
  // The far page and, when the link has one, its origin page must both pass.
  const other = (end: SqlFragment): SqlFragment => scoped
    ? sqlFragment` AND ${live('o', end)} AND (l.origin_page_id IS NULL OR ${live('og', sqlFragment`l.origin_page_id`)})`
    : sqlFragment``;
  const fragment = 'patterns' in q
    ? sqlFragment`SELECT p.slug,
              ((SELECT COUNT(*)::int FROM links l WHERE l.to_page_id = p.id AND ${inbound}${other(fromPage)})
               + (SELECT COUNT(*)::int FROM links l WHERE l.from_page_id = p.id AND ${inbound}${other(toPage)})
               + (SELECT COUNT(*)::int FROM content_chunks WHERE page_id = p.id))
                AS connection_count
       FROM pages p
       WHERE p.source_id = ${sourceId}
         AND p.deleted_at IS NULL
         AND NOT ${retired}
         AND p.slug LIKE ANY(${[...q.patterns]}::text[]) ${retirementPrivacySql(privacy)}
       ORDER BY connection_count DESC, p.slug COLLATE "C" ASC
       LIMIT 10`
    : sqlFragment`SELECT p.slug,
                ((SELECT COUNT(*)::int FROM links l WHERE l.to_page_id = p.id AND ${inbound}${other(fromPage)})
                 + (SELECT COUNT(*)::int FROM links l WHERE l.from_page_id = p.id AND ${inbound}${other(toPage)})
                 + (SELECT COUNT(*)::int FROM content_chunks WHERE page_id = p.id))
                  AS connection_count
         FROM pages p
         WHERE p.source_id = ${sourceId}
           AND p.deleted_at IS NULL
           AND NOT ${retired}
           AND p.slug LIKE ${q.pattern} ${retirementPrivacySql(privacy)}
         ORDER BY connection_count DESC, p.slug COLLATE "C" ASC
         LIMIT 5`;
  const { text, params } = renderFragment(fragment);
  return exec.executeRaw<PrefixCandidateRow>(text, params);
}

/**
 * The distinct entity directories (`split_part(slug, '/', 1)`) of the live, non-retired pages of the source whose slug
 * matches any LIKE pattern and that `privacy` admits (default `none`: every page), at most two and in no set order:
 * tryUnambiguousPrefixExpansion asks only whether there is one. A page `privacy` hides names no directory, and the cap
 * counts only directories of pages it admits.
 */
export async function readPrefixDirs(exec: LegacyUnscopedRead, sourceId: string, patterns: readonly string[], privacy: ResolverPrivacy = 'none'): Promise<string[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT DISTINCT split_part(p.slug, '/', 1) AS dir FROM pages p
        WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND NOT ${trustedSql(retiredPageSql('p'))} AND p.slug LIKE ANY(${[...patterns]}::text[]) ${retirementPrivacySql(privacy)}
        LIMIT 2`);
  return (await exec.executeRaw<{ dir: string }>(text, params)).map(r => r.dir);
}

/** A prefix page whose title is the bare name. */
export interface PrefixTitleRow { slug: string; title: string | null }

/**
 * The live, non-retired pages of the source whose slug matches any LIKE pattern, whose lowered title equals the
 * lowered `title` and that `privacy` admits (default `none`), at most three and in no set order (tryUnambiguousPrefixExpansion
 * keeps only an exact single match). A page `privacy` hides never takes one of the three places.
 */
export async function readPrefixTitleMatches(exec: LegacyUnscopedRead, sourceId: string, patterns: readonly string[], title: string, privacy: ResolverPrivacy = 'none'): Promise<PrefixTitleRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug, p.title FROM pages p
        WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND NOT ${trustedSql(retiredPageSql('p'))}
          AND p.slug LIKE ANY(${[...patterns]}::text[]) AND lower(p.title) = lower(${title}) ${retirementPrivacySql(privacy)}
        LIMIT 3`);
  return exec.executeRaw<PrefixTitleRow>(text, params);
}

/**
 * The live, non-retired pages among `slugs` in the source that `privacy` admits, by slug, at most five: the named
 * pages (basename directories, org-directory variants, aliases, prefix candidates) entityReferenceCandidates offers.
 */
export async function readNamedEntitySlugs(exec: LegacyUnscopedRead, sourceId: string, slugs: readonly string[], privacy: ResolverPrivacy): Promise<string[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug FROM pages p
      WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND NOT ${trustedSql(retiredPageSql('p'))} AND p.slug = ANY(${[...slugs]}::text[]) ${retirementPrivacySql(privacy)}
      ORDER BY p.slug COLLATE "C" LIMIT 5`);
  return (await exec.executeRaw<{ slug: string }>(text, params)).map(r => r.slug);
}
