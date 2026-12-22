/**
 * gmail-saved-pages: what the Gmail sweep may do with the pages a thread already has. A page leaves the brain only
 * when the thread shows none of its messages any more; a page that holds a removed message is rendered again from the
 * messages that remain, and one that carries more than the render keeps its slug.
 */
import { FACTS_FENCE_BEGIN, stripFactsFence } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, stripTakesFence } from '../takes-fence.ts';
import { LINKS_FENCE_BEGIN, MANAGED_LINK_SOURCES } from '../links-fence.ts';
import { extractAndStripManagedFences } from '../page-state/db-only-fences.ts';
import { ruleCoversSql } from '../access/folder-rules.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import { materializeTimeline } from '../persistence/canonical-projections.ts';
import { slugifyPath } from '../sync.ts';
import type { GoogleSyncDeps } from './sweep-shared.ts';
import { isPrivateAddress, isPrivateThread, type PrivateSenders } from './ingest-tiers.ts';
import { isExcludedByLabels, pageLabelIds } from './loops-exclusion.ts';
import { redactMailSecrets } from './gmail-redact.ts';
import { LINKABLE_MESSAGE_ID, messageHeading } from './google-render.ts';
import { GMAIL_NO_LINK_LINE, GMAIL_OMITTED_MARKER, hasExcludedGmailPageLabel, isExcludedGmailMessage, type GmailThreadData } from './types.ts';

export interface SourceEmailPage {
  slug: string;
  source_path: string | null;
  type: string;
  frontmatter: unknown;
}

export async function querySourceEmailPages(deps: GoogleSyncDeps, threadId: string): Promise<SourceEmailPage[]> {
  return deps.engine.executeRaw<SourceEmailPage>(
    `SELECT slug, source_path, type, frontmatter FROM pages
      WHERE source_id = $1 AND type = 'email' AND deleted_at IS NULL
        AND frontmatter @> jsonb_build_object('thread_id', $2::text)
      ORDER BY slug`,
    [deps.sourceId, threadId],
  );
}

function frontmatterOf(page: SourceEmailPage): Record<string, unknown> {
  return (typeof page.frontmatter === 'string' ? JSON.parse(page.frontmatter) : page.frontmatter ?? {}) as Record<string, unknown>;
}

export function hasVisibleMessage(thread: GmailThreadData): boolean {
  return thread.messages.some((m) => !isExcludedGmailMessage(m.labelIds));
}

/**
 * Whether a saved page holds a message its thread no longer shows: a draft, trashed or spam message, or one gone from
 * Gmail. A page with no recorded message ids counts when the thread has any excluded message, and any page saved with
 * an excluded label counts. In a thread gbrain.io cut to fit (`omitted`), only a
 * message it reports as excluded counts: one it leaves out may still be in Gmail.
 */
function holdsRemovedMessage(page: SourceEmailPage, thread: GmailThreadData): boolean {
  const fm = frontmatterOf(page);
  if (hasExcludedGmailPageLabel(pageLabelIds(fm))) return true;
  if (thread.messages.some((m) => m.omitted)) {
    const saved = Array.isArray(fm.message_ids) ? fm.message_ids : null;
    return (thread.excludedMessageIds ?? []).some((id) => !saved || saved.includes(id));
  }
  const visible = new Set(thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds)).map((m) => m.id));
  if (Array.isArray(fm.message_ids)) return fm.message_ids.some((id) => !visible.has(String(id)));
  return (thread.excludedMessageCount ?? 0) > 0 || visible.size < thread.messages.length
    || (typeof fm.message_id === 'string' && !visible.has(fm.message_id));
}

/**
 * The tier to write a thread's saved pages at when the thread itself renders no page now, or null to leave them as they
 * are. `private` when the thread, or a participant recorded on a page, is on the private-senders list and a page is not
 * private yet; `record`, which no model reads, when a page holds a removed message, is outdated (`savedPagesOutdated`)
 * or the thread has more than one page.
 */
export function savedPagesRewriteTier(pages: SourceEmailPage[], thread: GmailThreadData, privateSenders: PrivateSenders | null, outdated: boolean): 'private' | 'record' | null {
  if (pages.length === 0) return null;
  const listed = privateSenders !== null && (isPrivateThread(thread, privateSenders) || pages.some((p) => {
    const participants = frontmatterOf(p).participants;
    return Array.isArray(participants) && participants.some((a) => isPrivateAddress(String(a), privateSenders));
  }));
  if (listed && pages.some((p) => frontmatterOf(p).ingest_tier !== 'private')) return 'private';
  const duplicates = pages.length > 1 && !thread.messages.some((m) => m.omitted);
  return duplicates || outdated || pages.some((p) => holdsRemovedMessage(p, thread)) ? (listed ? 'private' : 'record') : null;
}

/**
 * A rendered message starts at its heading (more than one line on a page saved while a sender could break it) and its
 * citation. A body cannot forge a citation: `neutralizeOutsideText` escapes `[Source:`.
 */
const MESSAGE_START = /^(?=\\?## .*\n(?:.+\n)*\n(?:\[Source: email "|Gmail message link unavailable\.$))/m;

const CITATION = /^\[Source: email "[^\n]*/gm;
const NO_LINK_LINE = new RegExp(`^${GMAIL_NO_LINK_LINE.replace('.', '\\.')}$`, 'gm');

interface SavedSection {
  text: string;
  /** The ids its citations name: more than one when the section swallowed the message after it. */
  ids: string[];
  /** Its messages, linked or not. */
  messages: number;
}

/** The saved text of each message on a page, without the facts, takes and links gbrain keeps on it. */
async function readSavedSections(deps: GoogleSyncDeps, page: SourceEmailPage): Promise<SavedSection[]> {
  const saved = await wholeBodySnapshot(deps.engine, await deps.engine.readPageSnapshot(page.slug, { sourceId: deps.sourceId }), 'Gmail saved message sections');
  const { stripped } = extractAndStripManagedFences(saved?.page.compiled_truth ?? '');
  const body = stripTakesFence(stripFactsFence(stripped)).replace(/(?:\n## (?:Facts|Takes)\s*)+$/, '\n');
  return body.split(MESSAGE_START).map((text) => {
    const cites = text.match(CITATION) ?? [];
    return { text: text.trimEnd(), ids: cites.flatMap((c) => /#inbox\/([A-Za-z0-9]+)\)$/.exec(c)?.[1] ?? []), messages: cites.length + (text.match(NO_LINK_LINE) ?? []).length };
  }).filter((s) => s.messages > 0);
}

/** A saved section under the redaction setting in force now; the heading and citation above the mail stay. */
function redactSavedSection(text: string, thread: GmailThreadData, id: string | undefined): string {
  const at = Math.max(0, text.search(/^(?:\[Source: email "|Gmail message link unavailable\.$)/m));
  const end = text.indexOf('\n', at);
  if (end < 0) return text;
  const subject = thread.messages.find((m) => m.id === id)?.subject ?? /^\[Source: email "(.*)", /.exec(text.slice(at, end))?.[1] ?? '';
  return text.slice(0, end) + redactMailSecrets(text.slice(end), subject);
}

/**
 * Whether a page the thread would leave as it is must still be written again, for a reason its message ids do not show:
 * it was saved before ids were recorded and names a message gone from Gmail, it holds mail the redaction setting now
 * replaces, or the thread got a label that keeps it from the open-loop model while the page still allows that read.
 */
export async function savedPagesOutdated(deps: GoogleSyncDeps, pages: SourceEmailPage[], thread: GmailThreadData): Promise<boolean> {
  const shown = thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds));
  const visible = new Set(shown.map((m) => m.id));
  const excluded = isExcludedByLabels(deps.exclusion, shown.flatMap((m) => m.labelIds));
  for (const page of pages) {
    const fm = frontmatterOf(page);
    if (excluded && !isExcludedByLabels(deps.exclusion, pageLabelIds(fm)) && fm.ingest_tier !== 'record' && fm.ingest_tier !== 'private') return true;
    const noIds = !Array.isArray(fm.message_ids) && !thread.messages.some((m) => m.omitted);
    if (noIds && Number(fm.message_count) > visible.size) return true;
    if (!noIds && !deps.redactCredentials) continue;
    const sections = await readSavedSections(deps, page);
    if (noIds && sections.some((s) => s.ids.some((id) => !visible.has(id)))) return true;
    if (deps.redactCredentials && sections.some((s) => redactSavedSection(s.text, thread, s.ids[0]) !== s.text)) return true;
  }
  return false;
}

/** The saved section of each message gbrain.io left the body out of (`omitted`), so a re-render keeps text the answer does not carry. */
export async function savedMessageSections(deps: GoogleSyncDeps, pages: SourceEmailPage[], thread: GmailThreadData): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const omitted = thread.messages.filter((m) => m.omitted);
  if (omitted.length === 0) return found;
  for (const page of pages) {
    const saved = await readSavedSections(deps, page);
    const { message_ids: ids } = frontmatterOf(page);
    for (const { text, ids: [id], messages } of saved) {
      // A section that swallowed the message after it is not used: that message may be the removed one.
      if (messages !== 1 || text.includes(GMAIL_OMITTED_MARKER) || text.includes(LINKS_FENCE_BEGIN)) continue;
      const headed = (heading: string) => text.startsWith(`${heading}\n\n`);
      const message = id ? omitted.find((m) => m.id === id)
        : omitted.find((m) => !LINKABLE_MESSAGE_ID.test(m.id) && Array.isArray(ids) && ids.includes(m.id) && headed(messageHeading(m))
          && saved.filter((s) => s.text.startsWith(`${messageHeading(m)}\n\n`)).length === 1);
      if (message) found.set(message.id, deps.redactCredentials ? redactSavedSection(text, thread, message.id) : text);
    }
  }
  return found;
}

/** The slugs among these pages that carry more than the provider's render: a facts or takes fence, a fact, a take, a timeline entry, a tag, a link that is not gbrain's own, or an access rule that covers the page but not `renderedSlug`, the name it would move to. A page stored in segments records in `body_flags` whether it holds a fence and in `timeline_lead` how its timeline starts. */
export async function pagesWithAdditions(deps: GoogleSyncDeps, pages: SourceEmailPage[], renderedSlug = ''): Promise<Set<string>> {
  if (pages.length === 0) return new Set();
  const rows = await deps.engine.executeRaw<{ slug: string }>(
    `SELECT p.slug FROM pages p
      WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM (SELECT prefix FROM access_rules WHERE source_id = $1 UNION ALL SELECT prefix FROM access_pending_coverage WHERE source_id = $1) r
              WHERE ${ruleCoversSql('p.slug', 'r.prefix')} AND NOT ${ruleCoversSql('$6::text', 'r.prefix')})
          OR (p.body_storage = 'segmented' AND (p.body_flags->>'has_protected' IS DISTINCT FROM 'false' OR p.timeline_lead <> ''))
          OR strpos(p.compiled_truth, $3) > 0 OR strpos(p.compiled_truth, $4) > 0
          OR COALESCE(p.timeline, '') <> ''
          OR EXISTS (SELECT 1 FROM timeline_entries e WHERE e.page_id = p.id)
          OR EXISTS (SELECT 1 FROM tags t WHERE t.page_id = p.id)
          OR EXISTS (SELECT 1 FROM takes k WHERE k.page_id = p.id)
          OR EXISTS (SELECT 1 FROM links l WHERE (l.from_page_id = p.id OR l.to_page_id = p.id)
              AND l.link_source IS NOT NULL AND NOT (l.link_source = ANY($5::text[])))
          OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.expired_at IS NULL))`,
    [deps.sourceId, pages.map((p) => p.slug), FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN, [...MANAGED_LINK_SOURCES], renderedSlug],
  );
  return new Set(rows.map((r) => r.slug));
}

/** The render with the saved page's timeline entries and tags, on an unmanaged brain; the managed connector carries them itself (`connector-sync.ts`). */
export async function withStoredAdditions(deps: GoogleSyncDeps, relPath: string, markdown: string): Promise<string> {
  if (deps.managed) return markdown;
  const slug = slugifyPath(relPath);
  const snapshot = await deps.engine.readPageSnapshot(slug, { sourceId: deps.sourceId });
  if (!snapshot) return markdown;
  assertInlineBody(snapshot.page, 'Gmail saved page render');
  const parsed = parseMarkdown(markdown, relPath);
  const carried = await materializeTimeline(deps.engine, parsed, slug, snapshot, 'preserving');
  const tags = [...new Set([...parsed.tags, ...snapshot.tags])];
  if (!carried.materialized && tags.length === parsed.tags.length) return markdown;
  return serializePageToMarkdown({ ...snapshot.page, ...parsed, timeline: carried.timeline, type: parsed.typeExplicit ? parsed.type : snapshot.page.type }, tags);
}
