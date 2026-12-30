/**
 * How much of a `search`, `query` or `recall` answer an agent really sees.
 *
 * MCP clients do not show a tool result of any size. Measured with a stub
 * server (December 2026): Claude Code 2.1.358 shows up to 50,000 characters,
 * counted over all text blocks; past that the agent gets a file path and the
 * first 2 KB. Codex 0.180.0 cuts the middle out past 48,000 UTF-8 bytes. An
 * answer over the line is paid for and not read, so an answer to an agent
 * fits: `DEFAULT_ANSWER_BYTES` when the caller named no size, and
 * `MAX_ANSWER_BYTES` when it asked for more. What did not fit is named, with
 * the call that returns it (`src/mcp/answer-fit.ts`).
 *
 * gbrain's own thin client, hosts with `mcp.result_rows: full` and trusted
 * local callers read whole answers and are never cut.
 */
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';

export const ANSWER_BYTES_KEY = 'mcp.answer_bytes';
/** UTF-8 bytes of a default answer, every text block included. */
export const DEFAULT_ANSWER_BYTES = 24_000;
/** The most any answer holds, whatever sizes the caller passed; the rest up to 48,000 is room for notices. */
export const MAX_ANSWER_BYTES = 45_000;
/** What Claude Code shows of a tool that says so in `tools/list` (`anthropic/maxResultSizeChars`): the most it accepts, for the tools that return the text the caller named, whole. */
export const WHOLE_TEXT_RESULT_CHARS = 500_000;
/** Below this the saved-facts notice (up to 4,000 characters) and the first row would not both fit. */
export const MIN_ANSWER_BYTES = 10_000;

/** The parameters that say how much a caller wants; a call with one of them gets `MAX_ANSWER_BYTES` instead of the default. */
const SIZE_PARAMS = ['limit', 'token_budget', 'budget_tokens', 'max_chars', 'snippet_chars', 'return_unit', 'fields'] as const;

export function namesSize(p: Record<string, unknown> | undefined): boolean {
  return SIZE_PARAMS.some(k => p?.[k] !== undefined && p[k] !== null && p[k] !== '');
}

/** Is this caller an agent whose client shows a limited answer? */
export function answersFit(ctx: Pick<OperationContext, 'remote' | 'thinClient' | 'resultRows'>): boolean {
  return ctx.remote !== false && ctx.thinClient !== true && ctx.resultRows !== 'full';
}

export function answerBytesValueProblem(value: string): string | null {
  const v = value.trim();
  if (v === '0' || (/^[1-9][0-9]{0,8}$/.test(v) && Number(v) >= MIN_ANSWER_BYTES)) return null;
  return `${ANSWER_BYTES_KEY} must be 0 (never cut an answer) or a whole number of bytes from ${MIN_ANSWER_BYTES} (got ${JSON.stringify(value.slice(0, 40))}).`;
}

/** The byte size of one answer, or null when it is never cut: a caller that reads whole answers, or fitting turned off. */
export async function answerBytes(ctx: Pick<OperationContext, 'remote' | 'thinClient' | 'resultRows'> & { engine: Pick<BrainEngine, 'getConfig'> }, p: Record<string, unknown> | undefined): Promise<number | null> {
  if (!answersFit(ctx)) return null;
  // silent-read-ok: a setting that can't be read keeps the default size.
  const raw = (await ctx.engine.getConfig(ANSWER_BYTES_KEY).catch(() => null)) ?? '';
  const set = answerBytesValueProblem(raw) === null ? Number(raw.trim()) : null;
  if (set === 0) return null;
  return namesSize(p) ? Math.max(set ?? 0, MAX_ANSWER_BYTES) : set ?? DEFAULT_ANSWER_BYTES;
}

/**
 * What evidence delivery plans for a fitted answer: about `conversation` tokens of whole chats in a default answer, so
 * the first chat does not take the room of every hit after it, `asked` when the call says `return_unit: auto`, and
 * blocks of at most `blockBytes`, so a long page is cut around its match here and not at its end later. A budget the
 * caller names stays his: what is over the size comes as the next part.
 */
export async function fittedBudget(ctx: Parameters<typeof answerBytes>[0], p: Record<string, unknown>): Promise<{ conversation: number; asked: number; answer: number; blockBytes: number } | undefined> {
  const bytes = await answerBytes(ctx, p);
  return bytes === null ? undefined : { conversation: Math.floor(bytes / 7), asked: Math.floor(bytes / 5), answer: Math.floor(bytes / 4.5), blockBytes: Math.min(60_000, Math.floor(bytes * 0.8)) };
}

/** The byte size of one part of a listing (links, a graph walk, `delta`), which names its own next part: the most any answer holds, or null when it is never cut. */
export async function listingBytes(ctx: Parameters<typeof answerBytes>[0]): Promise<number | null> {
  return answerBytes(ctx, { limit: 1 });
}

/** Room in such a listing for its cursor, and for the headings, times and notices beside the rows. */
export const LISTING_AROUND_BYTES = 3_000;

export const bytesOf = (value: unknown): number => Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');

/** As many of the first ones as have room, and at least one. */
export function howManyFit(items: readonly unknown[], room = MAX_ANSWER_BYTES, cost: (item: never) => number = bytesOf): number {
  let [n, used] = [0, 2];
  for (; n < items.length; n++) {
    used += cost(items[n] as never) + 1;
    if (used > room && n > 0) break;
  }
  return n;
}
