/**
 * gmail-saved-pages: what the Gmail sweep may do with the pages a thread already has. A page leaves the brain only
 * when the thread shows none of its messages any more; a page that holds a removed message is rendered again from the
 * messages that remain, and one that carries more than the render keeps its slug.
 */
import { FACTS_FENCE_BEGIN, stripFactsFence } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, stripTakesFence } from '../takes-fence.ts';
import { MANAGED_LINK_SOURCES } from '../links-fence.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { assertInlineBody } from '../page-body/page-shape.ts';
import { wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import { materializeTimeline } from '../persistence/canonical-projections.ts';
import { slugifyPath } from '../sync.ts';
import type { GoogleSyncDeps } from './sweep-shared.ts';
import { isPrivateAddress, isPrivateThread, type PrivateSenders } from './ingest-tiers.ts';
import { pageLabelIds } from './loops-exclusion.ts';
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
 * private yet; `record`, which no model reads, when a page holds a removed message or the thread has more than one page.
 */
export function savedPagesRewriteTier(pages: SourceEmailPage[], thread: GmailThreadData, privateSenders: PrivateSenders | null): 'private' | 'record' | null {
  if (pages.length === 0) return null;
  const listed = privateSenders !== null && (isPrivateThread(thread, privateSenders) || pages.some((p) => {
    const participants = frontmatterOf(p).participants;
    return Array.isArray(participants) && participants.some((a) => isPrivateAddress(String(a), privateSenders));
  }));
  if (listed && pages.some((p) => frontmatterOf(p).ingest_tier !== 'private')) return 'private';
  const duplicates = pages.length > 1 && !thread.messages.some((m) => m.omitted);
  return duplicates || pages.some((p) => holdsRemovedMessage(p, thread)) ? (listed ? 'private' : 'record') : null;
}

/**
 * A rendered message starts at its heading (more than one line on a page saved while a sender could break it) and its
 * citation. A body cannot forge a citation: `neutralizeOutsideText` escapes `[Source:`.
 */
const MESSAGE_START = /^(?=\\?## .*\n(?:.+\n)*\n(?:\[Source: email "|Gmail message link unavailable\.$))/m;

/** The saved section of each message gbrain.io left the body out of (`omitted`), so a re-render keeps text the answer does not carry. */
export async function savedMessageSections(deps: GoogleSyncDeps, pages: SourceEmailPage[], thread: GmailThreadData): Promise<Map<string, string>> {
  const sections = new Map<string, string>();
  const omitted = thread.messages.filter((m) => m.omitted);
  if (omitted.length === 0) return sections;
  for (const { slug } of pages) {
    const saved = await wholeBodySnapshot(deps.engine, await deps.engine.readPageSnapshot(slug, { sourceId: deps.sourceId }), 'Gmail saved message sections');
    const body = stripTakesFence(stripFactsFence(saved?.page.compiled_truth ?? '')).replace(/(?:\n## (?:Facts|Takes)\s*)+$/, '\n');
    for (const section of body.split(MESSAGE_START)) {
      const cite = /^\[Source: email "[^\n]*/m.exec(section)?.[0] ?? '';
      const message = omitted.find((m) => cite.endsWith(`#inbox/${m.id})`));
      // A section that swallowed the message after it is not used: that message may be the removed one.
      const single = section.split('\n[Source: email "').length === 2 && !section.includes(GMAIL_NO_LINK_LINE);
      if (message && single && !section.includes(GMAIL_OMITTED_MARKER)) sections.set(message.id, section.trimEnd());
    }
  }
  return sections;
}

/** The slugs among these pages that carry more than the provider's render: a facts or takes fence, a fact, a take, a timeline entry, a tag, a link that is not gbrain's own, or an access rule that names the page. A page stored in segments records in `body_flags` whether it holds a fence and in `timeline_lead` how its timeline starts. */
export async function pagesWithAdditions(deps: GoogleSyncDeps, pages: SourceEmailPage[]): Promise<Set<string>> {
  if (pages.length === 0) return new Set();
  const rows = await deps.engine.executeRaw<{ slug: string }>(
    `SELECT p.slug FROM pages p
      WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM access_rules r WHERE r.source_id = p.source_id AND r.prefix = p.slug)
          OR (p.body_storage = 'segmented' AND (p.body_flags->>'has_protected' IS DISTINCT FROM 'false' OR p.timeline_lead <> ''))
          OR strpos(p.compiled_truth, $3) > 0 OR strpos(p.compiled_truth, $4) > 0
          OR COALESCE(p.timeline, '') <> ''
          OR EXISTS (SELECT 1 FROM timeline_entries e WHERE e.page_id = p.id)
          OR EXISTS (SELECT 1 FROM tags t WHERE t.page_id = p.id)
          OR EXISTS (SELECT 1 FROM takes k WHERE k.page_id = p.id)
          OR EXISTS (SELECT 1 FROM links l WHERE (l.from_page_id = p.id OR l.to_page_id = p.id)
              AND l.link_source IS NOT NULL AND NOT (l.link_source = ANY($5::text[])))
          OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.expired_at IS NULL))`,
    [deps.sourceId, pages.map((p) => p.slug), FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN, [...MANAGED_LINK_SOURCES]],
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
