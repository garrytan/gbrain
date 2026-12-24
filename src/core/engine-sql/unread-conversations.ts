/**
 * The reads and writes behind `unread_conversations` (src/core/ops/unread-conversations.ts).
 *
 * "Read" is the row gbrain's own conversation step already had a place for: `page_extraction_state`, pipeline
 * `conversation_facts`, covered at the page's current revision. A page also counts as read when that step finished it
 * for the text it has now (its terminal row in `facts`). `outcome = 'pending'` puts a page back on the list whatever
 * else says it was read. No table or queue of its own, so a rebuild of the database from files forgets the marks.
 */
import type { BrainEngine } from '../engine.ts';
import { TERMINAL_AUDIT_SOURCE } from '../facts/audit-sources.ts';
import { ALLOWED_TYPE_ALIASES, conversationFactsEligibleSql, pageTypesForAllowed } from '../facts/conversation-types.ts';
import { cronExcludedPageSql } from '../facts/noise-scrubber-config.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import type { PageReadScope } from '../types.ts';
import { DERIVED_COVERAGE_PIPELINE_VERSION } from './derived-coverage-state.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { readFilter } from './search-reads.ts';

export interface UnreadScope {
  policy: PageReadScope;
  /** `conversationFactsEligibleSql`'s strict mode. */
  strict: boolean;
  /** Scheduled OpenClaw jobs whose chats are kept; null keeps every job's. */
  cronJobs: readonly string[] | null;
  /** A chat of the last days that was written to more recently is still going on. */
  quietMinutes: number;
}

export interface ConversationRow {
  id: number;
  slug: string;
  source_id: string;
  title: string | null;
  type: string;
  date: string | null;
  revision: string;
  /** null: the body is stored in segments, and `body_generation` names it. */
  body: string | null;
  body_generation: string | null;
  read_text: string | null;
  reopened: boolean;
}

const MAIL_TYPES = [...ALLOWED_TYPE_ALIASES.email];

const MEETING_TYPES = pageTypesForAllowed(['meeting']);

const CONVERSATION_TYPES = pageTypesForAllowed(['conversation', 'meeting', 'slack', 'email', 'imessage', 'imessage-daily']);

/** The body is here only to be hashed without its managed blocks and counted; a segmented page is named by its generation. */
const CONVERSATION_COLUMNS_SQL = `p.id, p.slug, p.source_id, p.title, p.type, TO_CHAR(p.effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
       p.knowledge_revision::text AS revision, CASE WHEN p.body_storage = 'inline' THEN p.compiled_truth END AS body,
       p.body_generation::text AS body_generation, s.covered_extractable_hash AS read_text, COALESCE(s.outcome = 'pending', false) AS reopened`;

const UNREAD = `(s.outcome IS NOT DISTINCT FROM 'pending' OR (
     (s.outcome IS DISTINCT FROM 'covered_populated' OR s.covered_revision IS DISTINCT FROM p.knowledge_revision::text)
     AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug
       AND f.source = k.terminal AND f.expired_at IS NULL AND p.content_hash IS NOT NULL
       AND f.source_session LIKE f.source || ':%:page-' || p.content_hash || '-' || COALESCE(TO_CHAR(p.effective_date AT TIME ZONE 'UTC', 'YYYY-MM-DD'), 'none'))))`;

const MAIL = 'p.type = ANY(k.mail_types)';

/** Not a chat that is still going on: only one that is itself recent can be, so what was just imported is listed at once, and so is a meeting. */
const QUIET = `(p.updated_at <= now() - make_interval(mins => k.quiet_minutes)
     OR p.effective_date < now() - INTERVAL '36 hours' OR p.type = ANY(k.meeting_types))`;

/** Conversation pages the caller may read, without the archive's day indexes and scheduled jobs' chats. `k` holds the bound values. */
function conversations(scope: UnreadScope): SqlFragment {
  return sqlFragment`FROM pages p LEFT JOIN page_extraction_state s ON s.page_id = p.id AND s.pipeline = 'conversation_facts'
  CROSS JOIN (SELECT ${CONVERSATION_TYPES}::text[] AS types, ${MEETING_TYPES}::text[] AS meeting_types, ${MAIL_TYPES}::text[] AS mail_types, ${scope.quietMinutes}::int AS quiet_minutes,
    ${scope.cronJobs !== null}::boolean AS without_jobs, ${[...(scope.cronJobs ?? [])]}::text[] AS kept_jobs, ${TERMINAL_AUDIT_SOURCE}::text AS terminal) k
 WHERE ${readFilter('p', scope.policy, true)} AND ${trustedSql(conversationFactsEligibleSql('p', 'k.types', scope.strict))}
   AND ${trustedSql(cronExcludedPageSql('p', 'k.without_jobs', 'k.kept_jobs'))}
   AND NOT (p.frontmatter ? 'transcript_archive_index') AND BTRIM(COALESCE(${trustedSql(boundedBodyPrefixSql('p'))}, '')) <> ''`;
}

async function rows<T>(engine: Pick<BrainEngine, 'executeRaw'>, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return engine.executeRaw<T>(text, params);
}

/** Unread conversations, newest first, without the pages in `skip`. */
export async function listUnreadConversationsSql(engine: Pick<BrainEngine, 'executeRaw'>, scope: UnreadScope,
  opts: { mail: boolean; limit: number; skip: readonly number[] }): Promise<ConversationRow[]> {
  return rows(engine, sqlFragment`SELECT ${trustedSql(CONVERSATION_COLUMNS_SQL)} ${conversations(scope)}
   AND ${trustedSql(QUIET)} AND ${trustedSql(UNREAD)} AND (${opts.mail}::boolean OR NOT ${trustedSql(MAIL)}) AND p.id <> ALL(${[...opts.skip]}::int[])
 ORDER BY COALESCE(p.effective_date, p.updated_at) DESC, p.id DESC LIMIT ${opts.limit}`);
}

export async function countUnreadConversationsSql(engine: Pick<BrainEngine, 'executeRaw'>, scope: UnreadScope): Promise<{ unread: number; mail: number; active: number }> {
  const quiet = trustedSql(QUIET), mail = trustedSql(MAIL);
  const [row] = await rows<Record<'unread' | 'mail' | 'active', number | string>>(engine, sqlFragment`SELECT
       COUNT(*) FILTER (WHERE ${quiet} AND NOT ${mail}) AS unread,
       COUNT(*) FILTER (WHERE ${quiet} AND ${mail}) AS mail,
       COUNT(*) FILTER (WHERE NOT ${quiet} AND NOT ${mail}) AS active
  ${conversations(scope)} AND ${trustedSql(UNREAD)}`);
  return { unread: Number(row?.unread ?? 0), mail: Number(row?.mail ?? 0), active: Number(row?.active ?? 0) };
}

/** The conversations among `ids` or `slugs` the caller may read, read or not. */
export async function findConversationsSql(engine: Pick<BrainEngine, 'executeRaw'>, scope: UnreadScope, want: { ids: readonly number[] } | { slugs: readonly string[] }): Promise<ConversationRow[]> {
  const match = 'ids' in want ? sqlFragment`p.id = ANY(${[...want.ids]}::int[])` : sqlFragment`p.slug = ANY(${[...want.slugs]}::text[])`;
  return rows(engine, sqlFragment`SELECT ${trustedSql(CONVERSATION_COLUMNS_SQL)} ${conversations(scope)} AND ${match}`);
}

/** Record that the text `text` names was read at `revision`. False when the page changed or went away since. */
export async function markConversationReadSql(engine: Pick<BrainEngine, 'executeRaw'>, page: { id: number; revision: string }, text: string): Promise<boolean> {
  const marked = await engine.executeRaw(`INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, covered_revision, covered_extractable_hash, outcome, updated_at)
     SELECT p.id, 'conversation_facts', $3::int, p.knowledge_revision::text, $4::text, 'covered_populated', now()
       FROM pages p WHERE p.id = $1::int AND p.deleted_at IS NULL AND p.knowledge_revision::text = $2::text
     ON CONFLICT (page_id, pipeline) DO UPDATE SET covered_revision = EXCLUDED.covered_revision, covered_extractable_hash = EXCLUDED.covered_extractable_hash,
       outcome = EXCLUDED.outcome, updated_at = now()
     RETURNING page_id`, [page.id, page.revision, DERIVED_COVERAGE_PIPELINE_VERSION.conversation_facts, text]);
  return marked.length > 0;
}

/** Put conversations back on the list, whoever read them. */
export async function reopenConversationsSql(engine: Pick<BrainEngine, 'executeRaw'>, ids: readonly number[]): Promise<void> {
  await engine.executeRaw(`INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, outcome, updated_at)
     SELECT p.id, 'conversation_facts', $2::int, 'pending', now() FROM pages p WHERE p.id = ANY($1::int[]) AND p.deleted_at IS NULL
     ON CONFLICT (page_id, pipeline) DO UPDATE SET outcome = 'pending', covered_revision = NULL, covered_extractable_hash = NULL, updated_at = now()`,
    [ids, DERIVED_COVERAGE_PIPELINE_VERSION.conversation_facts]);
}
