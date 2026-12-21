import type { OperationContext } from './contract.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import { EMPTY_OPERATOR_MEETINGS, hasUnambiguousTranscriptLine, isOperatorMeetingRef, loadOperatorMeetings, type OperatorMeetingSet } from '../search/operator-meetings.ts';
import { quotePageText, quotesStored } from '../search/transcript-quote.ts';
import { withScopedEngineRead } from './scoped-raw-read.ts';

/**
 * GST-687: an untrusted reader gets an entry of a chat page, or one below the owner's tier, quoted like get_page's timeline.
 * `slug` names the quoted page: one page's slug, or each row's own (the chronicle reads span pages). The entry's free-text
 * `source` is quoted with it (#8384). GST-4961: a verified operator-authored meeting's entries are quoted by their tier alone.
 */
export async function quoteTimelineRows<T extends { page_id: number; summary: string; detail?: string | null; source?: string | null; trust_tier: string | null }>(
  ctx: Pick<OperationContext, 'engine' | 'remote'>,
  slug: string | ((row: T) => string),
  rows: T[],
  scope?: { sourceId?: string; sourceIds?: string[] },
): Promise<Array<T | (T & { quoted: 'transcript' })>> {
  if (!appliesRemoteReadPolicy(ctx.remote) || rows.length === 0) return rows;
  const pageIds = rows.map(e => e.page_id);
  const refs = await withScopedEngineRead(ctx.engine, scope ?? {}, tx => tx.listPageRefsByIds(pageIds));
  const types = new Map(refs.map(r => [r.id, r.type]));
  const meetingRefs = refs
    .filter(r => r.type === 'meeting')
    .map(r => ({ type: r.type, page_id: r.id, source_id: r.source_id, slug: r.slug }));
  let operatorMeetings: OperatorMeetingSet = EMPTY_OPERATOR_MEETINGS;
  if (meetingRefs.length > 0) {
    try {
      operatorMeetings = await withScopedEngineRead(ctx.engine, scope ?? {}, tx => loadOperatorMeetings(tx, meetingRefs));
    } catch { // silent-read-ok: closed answer leaves meetings quoted when an auxiliary trust lookup fails inside a scoped transaction
      operatorMeetings = EMPTY_OPERATOR_MEETINGS;
    }
  }
  return rows.map(e => {
    const hasMeta = types.has(e.page_id);
    const type = hasMeta ? types.get(e.page_id) : 'conversation';
    const own = hasMeta && type === 'meeting' && isOperatorMeetingRef(operatorMeetings, e) && !hasUnambiguousTranscriptLine(`${e.summary}\n${e.detail ?? ''}`);
    if (hasMeta && !quotesStored(type, e.trust_tier, own)) return e;
    const quote = (text: string) => quotePageText(text, typeof slug === 'string' ? slug : slug(e), type, own);
    return { ...e, summary: quote(e.summary), ...(e.detail ? { detail: quote(e.detail) } : {}), ...(e.source ? { source: quote(e.source) } : {}), quoted: 'transcript' as const };
  });
}
