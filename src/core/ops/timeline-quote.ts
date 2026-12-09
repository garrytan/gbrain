import type { OperationContext } from './contract.ts';
import { remoteReadPolicyPart, remoteTargetHidden } from '../persistence/page-visibility.ts';
import { findTimelineSourceDelimiter } from '../link-extraction.ts';
import { TIMELINE_LINE_RE } from '../timeline-citations.ts';
import { hasUnambiguousTranscriptLine, isOperatorMeetingRef } from '../search/operator-meetings.ts';
import { pageQuoteInfoById, quotePageText, quotesStored } from '../search/transcript-quote.ts';

/**
 * The page-policy part getTimeline's `hideSourceMentions` applies for this caller (the part remoteTargetHidden reads),
 * or none for a trusted local read. A read that passes it hands its rows to quoteTimelineRows with `sourcesFiltered`.
 */
export async function sourceMentionPolicy(ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>): Promise<{ hideSourceMentions?: 'read' | 'access' }> {
  return ctx.remote !== false || ctx.applyRemoteReadPolicy ? { hideSourceMentions: await remoteReadPolicyPart(ctx.engine) } : {};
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
  if ((ctx.remote !== false || ctx.applyRemoteReadPolicy) && rows.length && !opts.sourcesFiltered) {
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
  if (ctx.remote === false || rows.length === 0) return rows;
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
  if (!body.includes('|')) return body;
  const hidden = new Map<string, boolean>();
  const out: string[] = [];
  let dropping = false;
  for (const line of body.split('\n')) {
    const bullet = TIMELINE_LINE_RE.exec(line);
    if (bullet) {
      const at = bullet[2]!.includes('|') ? findTimelineSourceDelimiter(bullet[3]!) : -1;
      const source = at >= 0 ? bullet[3]!.slice(0, at).trim() : '';
      if (source && !hidden.has(source)) {
        hidden.set(source, await remoteTargetHidden(ctx.engine, true, sourceId, await ctx.engine.resolveSlugWithAlias(source, sourceId)));
      }
      dropping = source !== '' && hidden.get(source) === true;
    } else if (dropping && !/^\s+\S/.test(line)) dropping = false;
    if (!dropping) out.push(line);
  }
  return out.join('\n');
}
