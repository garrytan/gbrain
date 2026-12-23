/**
 * #13989: a dream synthesis child and a checkout refresh. Its answer is paid for before its pages are saved, and a
 * refresh refuses the save, so the child asks before each model call and each save, and leaves with JobDeferredError
 * while a refresh runs. Its tool rows stay pending: the next claim sends the same requests again and calls no model for them. The
 * phase that owns the child waits for the refresh (cycle/synthesize-held.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { checkoutRefreshRefusal, isCheckoutRefreshRefusal } from '../../persistence/refresh-hold.ts';
import { snapshotFromJob } from '../delegated-policy.ts';
import { JobDeferredError } from '../errors.ts';
import { isPendingReceipt } from '../tool-write-identity.ts';
import type { MinionJobContext, SubagentHandlerData } from '../types.ts';

export const REFRESH_DEFERRAL = 'worktree_refreshing';
const DEFER_MS = 1_000;

export interface SubagentRefreshHold {
  /**
   * Leaves the job while a refresh holds the checkout. Asked before a save too: `persistence.refresh_barrier` would accept
   * the write, keep it at most `persistence.refresh_barrier_max_wait_ms` and then refuse it for good.
   */
  deferWhileRefreshing(): Promise<void>;
  deferForRefresh(failure: unknown): Promise<void>;
}

/** The job context of a subagent run; the hold is set for a dream child only. */
export type SubagentJobContext = MinionJobContext & Partial<SubagentRefreshHold>;

/** Undefined for every other job: only a managed brain's own synthesis children carry `dream_output`, a field a delegated job is never trusted with. */
export function subagentRefreshHold(engine: BrainEngine, job: MinionJobContext): SubagentRefreshHold | undefined {
  const data = (job.data ?? {}) as unknown as SubagentHandlerData;
  if (!data.dream_output || snapshotFromJob(job.data) !== null) return undefined;
  const sourceId = data.source_id ?? 'default';
  const defer = (cause: Error): never => { throw new JobDeferredError(REFRESH_DEFERRAL, cause.message, DEFER_MS, { cause }); };
  const deferWhileRefreshing = async () => {
    const refusal = await checkoutRefreshRefusal(engine, sourceId, 'synthesis');
    if (refusal) defer(refusal);
  };
  return { deferWhileRefreshing, deferForRefresh: async failure => {
    if (isCheckoutRefreshRefusal(failure)) defer(failure);
    // Accepted just as the refresh began: it commits afterwards, and no slot waits for that.
    if (isPendingReceipt(failure)) await deferWhileRefreshing();
  } };
}
