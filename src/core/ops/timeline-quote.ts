import type { OperationContext } from './contract.ts';
import { remoteTargetHidden } from '../persistence/page-visibility.ts';
import { hasUnambiguousTranscriptLine, isOperatorMeetingRef } from '../search/operator-meetings.ts';
import { pageQuoteInfoById, quotePageText, quotesStored } from '../search/transcript-quote.ts';

/**
 * GST-687: an untrusted reader gets an entry of a chat page, or one below the owner's tier, quoted like get_page's timeline.
 * `slug` names the quoted page: one page's slug, or each row's own (the chronicle reads span pages). The entry's free-text
 * `source` is quoted with it (#8384). GST-4961: a verified operator-authored meeting's entries are quoted by their tier alone.
 */
export async function quoteTimelineRows<T extends { page_id: number; summary: string; detail?: string | null; source?: string | null; trust_tier?: string | null }>(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'applyRemoteReadPolicy'>, slug: string | ((row: T) => string), rows: T[],
): Promise<Array<T | (T & { quoted: 'transcript' })>> {
  // A readable entity does not make the source of its extracted mention readable.
  if ((ctx.remote !== false || ctx.applyRemoteReadPolicy) && rows.length) {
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
