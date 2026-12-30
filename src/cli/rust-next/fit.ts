/**
 * What `gbrain serve` on the opt-in Rust engine says at once: as much as an agent's client shows, in the sizes and words of the other engines
 * (`src/core/search/answer-size.ts`, `src/mcp/answer-fit.ts`). What has no room is named, with the call that gives it. A command on the brain's own
 * machine gets everything.
 */
import { DEFAULT_ANSWER_BYTES, MAX_ANSWER_BYTES, namesSize, WHOLE_TEXT_RESULT_CHARS } from '../../core/search/answer-size.ts';
import { fitRows, NEXT_LINE_BYTES, RECALL_BLOCKS_BYTES, RECALL_ENOUGH, recallLine, takeRowsCursor, type RowsCursor } from '../../mcp/answer-fit.ts';
import { budgetMcpRecallResult } from '../../mcp/recall-inline-budget.ts';
import { invalid, noticesOf, partOf, type QueryAnswer } from './query.ts';
import type { RecallAnswer } from './recall.ts';

type Params = Record<string, unknown>;
interface Said { content: Array<{ type: 'text'; text: string }>; _meta?: Record<string, unknown> }

export const bytesOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const textBytes = (texts: string[]) => texts.reduce((n, text) => n + Buffer.byteLength(text), 0);
const mostFor = (params: Params) => (namesSize(params) ? MAX_ANSWER_BYTES : DEFAULT_ANSWER_BYTES);
const said = (body: unknown, texts: string[], retrieval?: object): Said =>
  ({ content: [JSON.stringify(body), ...texts].map(text => ({ type: 'text' as const, text })), ...(retrieval ? { _meta: { retrieval } } : {}) });

/** As many of the first ones as have room, and at least one. */
export function howManyFit(items: readonly unknown[], room = MAX_ANSWER_BYTES, cost: (item: never) => number = bytesOf): number {
  let [n, used] = [0, 2];
  for (; n < items.length; n++) {
    used += cost(items[n] as never) + 1;
    if (used > room && n > 0) break;
  }
  return n;
}

/** The call without the place that a "Next part" line put into it, and that place. */
export function takePlace(tool: string, given: Params): { params: Params; at: RowsCursor | null } {
  const { params: { cursor, ...params }, at } = takeRowsCursor(tool, given);
  if (cursor !== undefined && cursor !== null && cursor !== '') throw invalid(`${tool}: cursor is not one this tool returned.`, 'Pass the cursor of the "Next part" line unchanged, or leave it out.');
  return { params, at };
}

export function fitSearch(tool: string, answer: QueryAnswer, params: Params, at: RowsCursor | null): Said {
  const { rows, line } = fitRows(tool, answer.rows, params, null, at, mostFor(params), textBytes(noticesOf(answer)) + bytesOf(params) + NEXT_LINE_BYTES);
  const part = line === null ? answer : partOf(answer, rows as QueryAnswer['rows']);
  // How many pages there are of the types and dates was in the first part.
  const told = at ? { ...part, meta: { ...part.meta, list: undefined } } : part;
  return said(rows, [...(line === null ? [] : [line]), ...noticesOf(told)], part.meta);
}

export function fitRecall({ answer, pages, notices }: RecallAnswer, params: Params, at: RowsCursor | null): Said {
  const isAsked = namesSize(params);
  let reached: RowsCursor | null = null;
  const body = budgetMcpRecallResult(answer, params, {
    remote: true, maxBytes: mostFor(params) - RECALL_BLOCKS_BYTES - textBytes(notices), wholeRows: isAsked, enough: isAsked ? undefined : RECALL_ENOUGH, after: at ?? undefined, onLeft: r => { reached = r; },
  }) as RecallAnswer['answer'];
  const line = recallLine(body, params, at, reached, answer);
  const part = pages && partOf(pages, (body.results ?? []) as QueryAnswer['rows']);
  return said(body, [...(line === null ? [] : [line]), ...(part ? noticesOf(part) : [])], part?.meta);
}

const TEXTS = ['compiled_truth', 'timeline'];
const without = (answer: Params, names: string[]): Params => Object.fromEntries(Object.entries(answer).filter(([name]) => !names.includes(name)));

interface Conflict { request_id: string; pages: Array<{ slug: string; revision: unknown }> }

/** A page's text goes out once, and one that no client shows in one piece from its first line on. Of saves that wait to be merged, the texts of the first. */
export async function fitCommand(name: string, params: Params, answer: Params, again: (params: Params) => Promise<Params>): Promise<Params> {
  const noted = (more: Params, code: string, why: string): Params => ({ ...answer, ...more, notices: [...(answer.notices as object[] | undefined ?? []), { code, why }] });
  if (name === 'get_page') {
    if (typeof answer.content === 'string') return without(answer, TEXTS);
    if (!('compiled_truth' in answer) || JSON.stringify(answer).length <= WHOLE_TEXT_RESULT_CHARS) return answer;
    const { slug: _, ...rest } = params;
    const whole = await again({ ...params, lines: { from: 1, count: 1_000_000_000 } });
    if (!whole.window) return answer;
    const lines = (whole.window as { text: string }).text.split(/(?<=\n)/);
    const count = howManyFit(lines, MAX_ANSWER_BYTES - bytesOf({ ...whole, window: null }));
    const page = without(noted(whole, 'page_window',
      `This page has ${lines.length} lines, too many for one answer. Lines 1-${count} are here. Next part: get_page ${JSON.stringify({ ...rest, slug: whole.slug, source_id: whole.source_id, lines: { from: count + 1, count } })}`), TEXTS);
    return { ...page, window: { text: lines.slice(0, count).join(''), line_start: 1, line_end: count }, truncated: count < lines.length };
  }
  if (name !== 'list_write_conflicts' || bytesOf(answer) <= MAX_ANSWER_BYTES) return answer;
  const all = answer.conflicts as Conflict[];
  const bare = all.map(c => ({ ...c, pages: c.pages.map(({ slug, revision }) => ({ slug, revision })) }));
  let [whole, room] = [0, MAX_ANSWER_BYTES - bytesOf(bare)];
  while (whole < all.length && (room -= bytesOf(all[whole]) - bytesOf(bare[whole])) >= 0) whole++;
  return noted({ conflicts: [...all.slice(0, whole), ...bare.slice(whole)] }, 'listing_truncated',
    `The texts of ${all.length - whole} of these ${all.length} saves have no room here. For one of them: get_write_request ${JSON.stringify({ request_id: all[whole]!.request_id })}`);
}
