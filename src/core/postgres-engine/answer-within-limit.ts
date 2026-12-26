/**
 * How a Postgres search step answers inside its statement timeout on a brain larger than the server's memory.
 *
 * The first search for a common word has to load tens of thousands of blocks, and a cancelled statement used to leave
 * the step with nothing at all. Now the keyword step first runs the leading statement (`buildLeadingKeywordQuery`),
 * whose rows are final when it proves them so; a word too common for that, or a small brain, skips it. Otherwise the full statement gets
 * the rest of the time. A step that runs out of time answers from the leading rows or from the first matches the
 * cancelled statement already loaded, and one that is being skipped after a timeout answers from the leading statement.
 * Both report the answer as incomplete; with no row to show, the caller gets the original timeout or skip. No visibility
 * rule is dropped: every statement carries the caller's own.
 */
import { getCode } from '../retry-matcher.ts';
import { warnOncePerMinute } from '../utils.ts';
import { parseChunkFtsTimeoutMs } from './chunk-fts-readiness.ts';
import { isKeywordSkippedAfterTimeout } from './keyword-timeout-cache.ts';

/** How many matches a step ranks once its statement ran out of time; the cancelled one read these first. */
export const PARTIAL_CANDIDATES = 1_000;
/** The partial statement's own bound: its blocks are mostly loaded, so it needs little of it. */
export const PARTIAL_TIMEOUT_MS = 2_000;
/** Below this many chunks the full statement reads so little that the leading one would only add round trips. */
export const LEADING_MIN_CHUNKS = 20_000;

/** The partial statement's `statement_timeout`: never longer than the one the owner set for the step. */
export function partialTimeout(statementTimeout: string): string {
  return `${Math.min(PARTIAL_TIMEOUT_MS, parseChunkFtsTimeoutMs(statementTimeout) ?? PARTIAL_TIMEOUT_MS)}ms`;
}

/** The step's time ran out (statement timeout or a spent deadline), as opposed to a cancelled request. */
export function ranOutOfTime(error: unknown): boolean {
  return getCode(error) === '57014' && !/due to user request/i.test(error instanceof Error ? error.message : '');
}

/** One log line per step and minute, without query text, page names or values. */
export function warnSearchStepCutShort(step: 'keyword' | 'title' | 'vector'): void {
  warnOncePerMinute(`search-${step}-cut-short`, `[gbrain] search: the ${step} step ran out of time and answered from the part it had loaded`);
}

export interface LeadingAnswer<T> { rows: T[]; settled: boolean }

export async function answerWithinLimit<T>(steps: {
  /** Null when it can't apply, or when its matches reach the cap and `retry` is false. `retry`: after a skip, under the partial statement's bound. */
  leading: (retry: boolean) => Promise<LeadingAnswer<T> | null>;
  full: () => Promise<T[]>;
  partial: () => Promise<T[]>;
  /** The skip-after-timeout cache around the leading and the full statement. */
  guarded: (run: () => Promise<T[]>) => Promise<T[]>;
  onIncomplete: () => void;
  /** Not even the partial statement answered. */
  onUnanswered: () => void;
}): Promise<T[]> {
  let leading: LeadingAnswer<T> | null = null;
  try {
    return await steps.guarded(async () => {
      leading = await steps.leading(false);
      return leading?.settled ? leading.rows : steps.full();
    });
  } catch (cause) {
    const skipped = isKeywordSkippedAfterTimeout(cause);
    if (skipped ? cause.unanswered : !ranOutOfTime(cause)) throw cause;
    const orNothing = () => null;
    leading ??= skipped ? await steps.leading(true).catch(orNothing) : null;
    if (leading?.settled) return leading.rows;
    const rows = leading?.rows.length ? leading.rows : await steps.partial().catch(orNothing);
    if (!rows) steps.onUnanswered();
    if (!rows?.length) throw cause;
    steps.onIncomplete();
    return rows;
  }
}
