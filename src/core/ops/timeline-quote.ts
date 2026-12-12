import type { Page } from '../types.ts';
import { opError, type OperationContext } from './contract.ts';
import { remoteReadPolicyPart, remoteTargetHidden } from '../persistence/page-visibility.ts';
import { filterSourceBlocks, hiddenSourceSlugs } from '../timeline-source-blocks.ts';
import { appliesHiddenCitationPolicy } from '../search/private-visibility.ts';
import { hasUnambiguousTranscriptLine, isOperatorMeetingRef } from '../search/operator-meetings.ts';
import { pageQuoteInfoById, quotePageText, quotesStored } from '../search/transcript-quote.ts';

/**
 * The page-policy part getTimeline's `hideSourceMentions` applies for this caller (the part remoteTargetHidden reads),
 * or none for a trusted local read. A read that passes it hands its rows to quoteTimelineRows with `sourcesFiltered`.
 */
export async function sourceMentionPolicy(ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>): Promise<{ hideSourceMentions?: 'read' | 'access' }> {
  return appliesHiddenCitationPolicy(ctx) ? { hideSourceMentions: await remoteReadPolicyPart(ctx.engine) } : {};
}

/**
 * GST-687: an untrusted reader gets an entry of a chat page, or one below the owner's tier, quoted like get_page's timeline.
 * `slug` names the quoted page: one page's slug, or each row's own (the chronicle reads span pages). The entry's free-text
 * `source` is quoted with it (#8384). GST-4961: a verified operator-authored meeting's entries are quoted by their tier alone.
 */
export async function quoteTimelineRows<T extends { page_id: number; summary: string; detail?: string | null; source?: string | null; trust_tier?: string | null }>(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>, slug: string | ((row: T) => string), rows: T[],
  opts: { sourcesFiltered?: boolean } = {},
): Promise<Array<T | (T & { quoted: 'transcript' })>> {
  // A readable entity does not make the source of its extracted mention readable. A getTimeline read filters this
  // before its backend limit (sourceMentionPolicy); this check also protects callers without that option.
  if (appliesHiddenCitationPolicy(ctx) && rows.length && !opts.sourcesFiltered) {
    const pages = await ctx.engine.listPageRefsByIds([...new Set(rows.map(e => e.page_id))]);
    const sourceByPage = new Map(pages.map(page => [Number(page.id), page.source_id]));
    const hidden = new Map<string, boolean>();
    const visible: T[] = [];
    for (const row of rows) {
      if (!row.source) { visible.push(row); continue; }
      const sourceId = sourceByPage.get(row.page_id);
      if (sourceId === undefined) continue;
      const source = await ctx.engine.resolveSlugWithAlias(row.source, sourceId);
      const key = `${sourceId}\u0000${source}`;
      if (!hidden.has(key)) hidden.set(key, await remoteTargetHidden(ctx.engine, true, sourceId, source));
      if (!hidden.get(key)) visible.push(row);
    }
    rows = visible;
  }
  if (!appliesHiddenCitationPolicy(ctx) || rows.length === 0) return rows; // a --as preview gets them quoted as its member does
  const { types, operatorMeetings } = await pageQuoteInfoById(ctx.engine, rows.map(e => e.page_id));
  return rows.map(e => {
    const type = types.get(e.page_id);
    const own = type === 'meeting' && isOperatorMeetingRef(operatorMeetings, e) && !hasUnambiguousTranscriptLine(`${e.summary}\n${e.detail ?? ''}`);
    if (!quotesStored(type, e.trust_tier, own)) return e;
    const quote = (text: string) => quotePageText(text, typeof slug === 'string' ? slug : slug(e), type, own);
    return { ...e, summary: quote(e.summary), ...(e.detail ? { detail: quote(e.detail) } : {}), ...(e.source ? { source: quote(e.source) } : {}), quoted: 'transcript' as const };
  });
}

/**
 * A remote reader's page body as getTimeline gives its rows: each pipe bullet `- **DATE** | source — summary` (with its
 * indented detail lines) whose source names a page row hidden from the caller drops (remoteTargetHidden after one
 * alias hop, once per distinct source). Managed extraction writes these bullets into the entity's Markdown.
 */
export async function withoutHiddenSourceBullets(ctx: Pick<OperationContext, 'engine'>, sourceId: string, body: string): Promise<string> {
  return filterSourceBlocks(ctx.engine, sourceId, body, source => remoteTargetHidden(ctx.engine, true, sourceId, source));
}

/**
 * D3: a segmented page's remote window, grep and fetch reads cannot splice around a hidden citation
 * block without leaking its bytes, so they refuse instead, with a named reason, whenever one exists for this caller.
 */
export async function assertNoHiddenSourceBlocks(ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>, sourceId: string,
  bodies: readonly string[], what: string): Promise<void> {
  if (!appliesHiddenCitationPolicy(ctx)) return;
  const hidden = await hiddenSourceSlugs(ctx.engine, sourceId, bodies, at => remoteTargetHidden(ctx.engine, true, sourceId, at));
  if (hidden.size > 0) {
    throw opError('permission_denied', `${what} cites a page this reader cannot read, so no window read ran.`,
      'Read the page whole (get_page include_content), or ask a reader of the cited page for the text you need.',
      { reason: 'hidden_source_blocks', retryable: false });
  }
}

/**
 * A local `--as <member>` preview of a page: the body without the citation bullets whose cited page the member cannot
 * read, as get_page gives that member. The preview keeps every other part of the operator's read (the fences stay).
 */
export async function withoutHiddenCitationBullets(ctx: Pick<OperationContext, 'engine'>, page: Page): Promise<Page> {
  return { ...page, compiled_truth: await withoutHiddenSourceBullets(ctx, page.source_id, page.compiled_truth), timeline: await withoutHiddenSourceBullets(ctx, page.source_id, page.timeline ?? '') };
}
