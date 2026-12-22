/**
 * gmail-saved-pages: what the Gmail sweep may do with the pages a thread already has. A page leaves the brain only
 * when the thread shows none of its messages any more; a page that holds a removed message is rendered again from the
 * messages that remain, and one that carries more than the render keeps its slug.
 */
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN } from '../takes-fence.ts';
import type { GoogleSyncDeps } from './sweep-shared.ts';
import { isExcludedGmailMessage, type GmailThreadData } from './types.ts';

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

export function savedTier(page: SourceEmailPage): unknown {
  return frontmatterOf(page).ingest_tier;
}

export function hasVisibleMessage(thread: GmailThreadData): boolean {
  return thread.messages.some((m) => !isExcludedGmailMessage(m.labelIds));
}

/**
 * Whether a saved page holds a message its thread no longer shows: a draft, trashed or spam message, or one gone from
 * Gmail. A page with no recorded message ids counts when the thread has any excluded message. A thread gbrain.io cut
 * to fit (`omitted`) proves nothing about the messages it leaves out.
 */
export function holdsRemovedMessage(page: SourceEmailPage, thread: GmailThreadData): boolean {
  if (thread.messages.some((m) => m.omitted)) return false;
  const visible = new Set(thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds)).map((m) => m.id));
  const fm = frontmatterOf(page);
  if (Array.isArray(fm.message_ids)) return fm.message_ids.some((id) => !visible.has(String(id)));
  return (thread.excludedMessageCount ?? 0) > 0 || visible.size < thread.messages.length
    || (typeof fm.message_id === 'string' && !visible.has(fm.message_id));
}

/** The slugs among these pages that carry more than the provider's render: a facts or takes fence, a fact, a take, a timeline entry, a tag or a link someone added. */
export async function pagesWithAdditions(deps: GoogleSyncDeps, pages: SourceEmailPage[]): Promise<Set<string>> {
  if (pages.length === 0) return new Set();
  const rows = await deps.engine.executeRaw<{ slug: string }>(
    `SELECT p.slug FROM pages p
      WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.deleted_at IS NULL
        AND (strpos(COALESCE(p.compiled_truth, ''), $3) > 0 OR strpos(COALESCE(p.compiled_truth, ''), $4) > 0
          OR COALESCE(p.timeline, '') <> ''
          OR EXISTS (SELECT 1 FROM timeline_entries e WHERE e.page_id = p.id)
          OR EXISTS (SELECT 1 FROM tags t WHERE t.page_id = p.id)
          OR EXISTS (SELECT 1 FROM takes k WHERE k.page_id = p.id)
          OR EXISTS (SELECT 1 FROM links l WHERE (l.from_page_id = p.id OR l.to_page_id = p.id) AND l.link_source = 'manual')
          OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug AND f.expired_at IS NULL))`,
    [deps.sourceId, pages.map((p) => p.slug), FACTS_FENCE_BEGIN, TAKES_FENCE_BEGIN],
  );
  return new Set(rows.map((r) => r.slug));
}
