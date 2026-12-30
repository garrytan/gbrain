/**
 * The loud stop for `gbrain embed --stale` at its wall-clock budget
 * (`GBRAIN_EMBED_TIME_BUDGET_MS`, default 30 min). A budget stop that leaves
 * stale chunks behind is a partial run: the result records the reason, the
 * remaining count and the exact command that finishes the backlog, and the
 * CLI prints that verdict on stdout and exits with BUDGET_STOP_EXIT_CODE
 * instead of reading as a clean finish.
 */
import type { BrainEngine } from './engine.ts';

/** The run's time budget in ms (`GBRAIN_EMBED_TIME_BUDGET_MS`, default 30 min), or null for `--catch-up`. */
export const embedTimeBudgetMs = (catchUp?: boolean): number | null =>
  catchUp ? null : parseInt(process.env.GBRAIN_EMBED_TIME_BUDGET_MS || `${30 * 60 * 1000}`, 10);

export function embedCatchUpCommand(opts: { sourceId?: string; includeNullSignature?: boolean }): string {
  return ['gbrain embed --stale --catch-up', opts.sourceId && `--source ${opts.sourceId}`,
    opts.includeNullSignature && '--include-null-signature'].filter(Boolean).join(' ');
}

export interface EmbedBudgetStopFields {
  embedded: number;
  reason?: 'stall_timeout' | 'time_budget' | 'cost_cap' | 'wrong_width' | 'ask_first';
  remaining_stale?: number;
  /** Image pages the run had no time left for (embed-stale-images.ts). */
  remaining_images?: number;
  resume_command?: string;
}

/**
 * Record a budget stop on `result` when stale chunks remain; a drained run
 * records nothing. `skip` covers dry runs, catch-up (no budget) and caller
 * aborts, which are not budget stops.
 */
export async function noteEmbedBudgetStop(
  engine: BrainEngine,
  result: EmbedBudgetStopFields,
  opts: { sourceId?: string; signature?: string; includeNullSignature: boolean; skip: boolean },
): Promise<void> {
  if (opts.skip) return;
  const sourceOpt = opts.sourceId ? { sourceId: opts.sourceId } : undefined;
  const remaining = await engine.countStaleChunks(opts.signature
    ? { signature: opts.signature, ...sourceOpt, ...(opts.includeNullSignature && { includeNullSignature: true }) }
    : sourceOpt);
  if (remaining === 0) return;
  result.reason = 'time_budget';
  result.remaining_stale = remaining;
  result.resume_command = embedCatchUpCommand(opts);
}

/** The stdout verdict line for a budget stop. */
export function embedBudgetStopVerdict(result: EmbedBudgetStopFields): string {
  const images = result.remaining_images ? ` and ${result.remaining_images} image page(s) not rebuilt` : '';
  return `[embed] stopped (reason: time_budget): the --stale run reached its time budget (GBRAIN_EMBED_TIME_BUDGET_MS, default 30 min) ` +
    `with ${result.remaining_stale ?? 0} stale chunk(s) left${images} after embedding ${result.embedded} this run. ` +
    `Finish without a time cap: ${result.resume_command} (paid embedding calls for what remains), ` +
    'or rerun gbrain embed --stale for another budget window; either resumes where this run stopped.';
}
