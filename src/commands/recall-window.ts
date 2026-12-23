/**
 * What a `gbrain recall` run may say about its window: the position a narrowed run keeps (`--since-last-run`), the
 * window `--rollup` counts, how far a run moves its position, and the parameters a recall sends a brain host that may be
 * older or serve fewer of them.
 */
import { createHash } from 'node:crypto';
import { MAX_SEARCH_LIMIT, type BrainEngine, type FactRow } from '../core/engine.ts';
import { MAX_HOST_CLOCK_LEAD_MS, readRecallCursor, writeCursor, writePagedCursor, type CursorVariant, type RecallCursor, type RecallResumePoint } from '../core/recall-cursor-state.ts';
import { RemoteMcpError } from '../core/remote-mcp-error.ts';
import type { EntityCandidate } from '../core/facts/question-recall.ts';
import { listRowsLocalFederated, readFederatedRecallCursor, recallCursorKey, type RecallLocalHelpers } from './recall-local-federated.ts';
import type { ParsedFlags } from './recall.ts';

/** Pages of MAX_SEARCH_LIMIT facts `--rollup` reads before it counts the printed facts only. */
const ROLLUP_MAX_PAGES = 50;
const DEFAULT_FALLBACK_HOURS = 24;

/**
 * The cursor-key suffix of a run that prints only part of the new facts, '' for one that prints them all. Such a run
 * keeps a position of its own: moving the shared one would pass the facts it left out.
 */
function recallView(flags: ParsedFlags): string {
  const narrowed = flags.entity || flags.grep || flags.sessionId;
  return (narrowed ? `.only-${createHash('sha256').update(JSON.stringify([flags.entity, flags.grep, flags.sessionId])).digest('hex').slice(0, 12)}` : '')
    + (flags.supersessions ? '.supersessions' : '');
}

export function recallViewKey(flags: ParsedFlags, sourceId: string, sourceIds: readonly string[]): string {
  return recallCursorKey(sourceId, sourceIds) + recallView(flags);
}

/** The position this run starts from. A narrowed run's first one is the shared position, where it started before it had its own. */
export function readViewCursor(flags: ParsedFlags, sourceId: string, sourceIds: readonly string[], variant: CursorVariant): RecallCursor | null {
  return (recallView(flags) ? readRecallCursor(recallViewKey(flags, sourceId, sourceIds), variant) : null)
    ?? readFederatedRecallCursor(sourceId, sourceIds, variant);
}

/** Reads the cursor window's page after a point. */
export type NextRecallPage = (after: RecallResumePoint) => Promise<{ rows: FactRow[]; resumeAfter: RecallResumePoint | null; withheld?: boolean }>;

/** The facts after `from` to the end of the cursor window, for the `--rollup` count; null past ROLLUP_MAX_PAGES or when the host withheld a page. */
export async function restOfCursorWindow(from: RecallResumePoint | null, next: NextRecallPage): Promise<FactRow[] | null> {
  const rest: FactRow[] = [];
  for (let pages = 0; from; pages++) {
    if (pages >= ROLLUP_MAX_PAGES) return null;
    const page = await next(from);
    if (page.withheld) return null;
    rest.push(...page.rows);
    from = page.resumeAfter;
  }
  return rest;
}

/** Every stored fact of a local window with no cursor, for the `--rollup` count; null past ROLLUP_MAX_PAGES. */
export async function wholeLocalWindow(engine: BrainEngine, flags: ParsedFlags, sourceIds: string[], since: Date | null, helpers: RecallLocalHelpers): Promise<FactRow[] | null> {
  const found: FactRow[] = [];
  let pages = 0;
  for (const src of sourceIds) {
    for (let offset = 0; ; offset += MAX_SEARCH_LIMIT) {
      if (++pages > ROLLUP_MAX_PAGES) return null;
      const page = await listRowsLocalFederated(engine, { ...flags, limit: MAX_SEARCH_LIMIT }, [src], since, helpers, offset);
      found.push(...page);
      if (page.length < MAX_SEARCH_LIMIT) break;
    }
  }
  return found;
}

/** The recall parameters the CLI adds by itself. A host that does not know one, or whose tool surface leaves it out, is asked again without it. */
const ADDED_PARAMS = [['since_by', 'after_fact_id'], ['include_undated']] as const;

export async function askWithoutRefusedParams<T>(params: Record<string, unknown>, ask: (p: Record<string, unknown>) => Promise<T>): Promise<T> {
  try {
    return await ask(params);
  } catch (error) {
    if (!(error instanceof RemoteMcpError)) throw error;
    const { code, suggestion } = error.detail ?? {};
    if (code !== 'invalid_params' && code !== 'param_not_on_surface') throw error;
    const named = String(suggestion ?? '');
    const group = ADDED_PARAMS.find(names => names.some(name => params[name] !== undefined && (named.includes(`"${name}"`) || named.includes(`without ${name}`))));
    if (!group) throw error;
    return askWithoutRefusedParams(Object.fromEntries(Object.entries(params).filter(([key]) => !(group as readonly string[]).includes(key))), ask);
  }
}

export interface RemoteRecallReply {
  facts: Array<Record<string, unknown>>;
  total: number;
  pending_consolidation_count?: number;
  since_by?: string;
  read_at?: string;
  resume_after?: { since: string; after_fact_id: number };
  ambiguous_entity?: { candidates: EntityCandidate[] };
  facts_degraded?: { reason?: string };
}

/** Where a cursor read ended: the row the next page starts after (a full page), or why the position may not move to now. */
export interface RecallPageEnd {
  resumeAfter: RecallResumePoint | null;
  /** The host's clock when it read; a client clock ahead of it must not pass what the host saves meanwhile. */
  readAt?: Date;
  /** The host found facts and withheld them (their source lookup failed). */
  withheld?: boolean;
}

export function remotePageEnd(reply: RemoteRecallReply): RecallPageEnd {
  const at = reply.resume_after;
  const readAt = reply.read_at ? new Date(reply.read_at) : undefined;
  return {
    resumeAfter: at ? { createdAt: at.since, id: at.after_fact_id } : null,
    ...(readAt && Number.isFinite(readAt.getTime()) ? { readAt } : {}),
    ...(reply.facts_degraded?.reason === 'saved_facts_withheld' ? { withheld: true } : {}),
  };
}

/** The host's save-time window from a cursor: the local keyset read's start. */
export function savedParams(cursor: RecallCursor): Record<string, unknown> {
  return { since_by: 'saved', since: cursor.resumeAfter?.createdAt ?? cursor.since.toISOString(), ...(cursor.resumeAfter ? { after_fact_id: cursor.resumeAfter.id } : {}) };
}

export const LEGACY_HOST_WINDOW = '[recall] this brain host reads --since-last-run by the day a fact is about, so a fact saved since the last run about an earlier day is not shown. '
  + 'To see those too, upgrade the brain host (gbrain upgrade, on the host).\n';

export function wallClockCursor(since: Date): RecallCursor {
  return { since, resumeAfter: null };
}

export function defaultCursorStart(): Date {
  return new Date(Date.now() - DEFAULT_FALLBACK_HOURS * 60 * 60 * 1000);
}

/**
 * Record a position that does not move. A narrowed run without one of its own would next start from the shared
 * position, which the other runs move past what this one still has to show.
 */
export function keepCursor(key: string, variant: 'briefing' | 'watch', cursor: RecallCursor, write: { pinned: boolean; startedAt: Date }): RecallCursor {
  if (cursor.resumeAfter) writePagedCursor(key, variant, cursor.resumeAfter, write);
  else writeCursor(key, cursor.since, variant, write);
  return cursor;
}

/**
 * Move the --since-last-run cursor past what this run showed, and no further. A full page resumes strictly after the
 * newest fact it delivered. A full newest-N window (--supersessions, an older host) has unseen rows behind it: the
 * cursor stays where a larger --limit can still show them, and moves, with a warning, only at the cap, where none can.
 * A run with room to spare is caught up and records tStart.
 */
export function advanceCursor(
  key: string,
  variant: 'briefing' | 'watch',
  cursor: RecallCursor,
  end: RecallPageEnd & { shown: number; full: boolean },
  limit: number,
  write: { pinned: boolean; startedAt: Date },
): RecallCursor {
  const tStart = write.startedAt;
  if (end.withheld) {
    process.stderr.write('[recall] the brain host found new facts but could not check where they came from, so it withheld them; the next run asks for them again.\n');
    return keepCursor(key, variant, cursor, write);
  }
  if (end.resumeAfter) {
    writePagedCursor(key, variant, end.resumeAfter, write);
    process.stderr.write(`[recall] ${end.shown} facts filled the --limit window; the next run continues after them.\n`);
    return { since: new Date(Date.parse(end.resumeAfter.createdAt)), resumeAfter: end.resumeAfter };
  }
  if (end.full && limit < MAX_SEARCH_LIMIT) {
    process.stderr.write(`[recall] ${end.shown} facts filled the --limit window and older ones since the last run may not be shown, so the next run starts from the same point. `
      + `Re-run with a larger --limit (at most ${MAX_SEARCH_LIMIT}).\n`);
    return keepCursor(key, variant, cursor, write);
  }
  if (end.full) {
    process.stderr.write(`[recall] ${end.shown} facts filled the largest window recall can show; older facts since the last run (${cursor.since.toISOString()}) may not be shown, and the next run starts after this one.\n`);
  }
  const caughtUp = end.readAt && end.readAt < tStart ? end.readAt : tStart;
  // A paged position is on the host's clock; one ahead of this machine's stays, so its page is not printed again.
  if (cursor.resumeAfter && cursor.since > caughtUp && cursor.since.getTime() <= Date.now() + MAX_HOST_CLOCK_LEAD_MS) return keepCursor(key, variant, cursor, write);
  writeCursor(key, caughtUp, variant, write);
  return wallClockCursor(caughtUp);
}
