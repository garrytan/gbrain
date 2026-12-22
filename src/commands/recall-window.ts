/**
 * What a `gbrain recall` run may say about its window: the position a narrowed run keeps (`--since-last-run`), the
 * window `--rollup` counts, and the parameters a recall sends a brain host that may be older or serve fewer of them.
 */
import { createHash } from 'node:crypto';
import { MAX_SEARCH_LIMIT, type BrainEngine, type FactRow } from '../core/engine.ts';
import { readRecallCursor, type CursorVariant, type RecallCursor, type RecallResumePoint } from '../core/recall-cursor-state.ts';
import { RemoteMcpError } from '../core/remote-mcp-error.ts';
import { listRowsLocalFederated, readFederatedRecallCursor, recallCursorKey, type RecallLocalHelpers } from './recall-local-federated.ts';
import type { ParsedFlags } from './recall.ts';

/** Pages of MAX_SEARCH_LIMIT facts `--rollup` reads before it counts the printed facts only. */
const ROLLUP_MAX_PAGES = 50;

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
export type NextRecallPage = (after: RecallResumePoint) => Promise<{ rows: FactRow[]; resumeAfter: RecallResumePoint | null }>;

/** The facts after `from` to the end of the cursor window, for the `--rollup` count; null past ROLLUP_MAX_PAGES. */
export async function restOfCursorWindow(from: RecallResumePoint | null, next: NextRecallPage): Promise<FactRow[] | null> {
  const rest: FactRow[] = [];
  for (let pages = 0; from; pages++) {
    if (pages >= ROLLUP_MAX_PAGES) return null;
    const page = await next(from);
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
    const group = ADDED_PARAMS.find(names => names.some(name => params[name] !== undefined && new RegExp(`"${name}"|without ${name}\\b`).test(named)));
    if (!group) throw error;
    return askWithoutRefusedParams(Object.fromEntries(Object.entries(params).filter(([key]) => !(group as readonly string[]).includes(key))), ask);
  }
}
