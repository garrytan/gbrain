/**
 * Paid work and checkout refreshes: a `gbrain sources refresh` holds its checkout until it ends, and admission refuses
 * every write to it meanwhile, so work that pays a model first and saves afterwards asks here before it pays (GST-6991,
 * #13967, #13989).
 */
import type { BrainEngine } from '../engine.ts';
import { readRefreshHoldingSource } from '../engine-sql/persistence-admission.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { abortableSleep, RetryAbortError } from '../retry.ts';
import { paidWorkRefreshWaitMs } from './admission-retry.ts';

const POLL_MS = [250, 500, 1000, 2000, 5000] as const;

async function readRefusal(engine: BrainEngine, sourceId: string, work: string): Promise<{ state: string; error: OperationError } | null> {
  if (/^(false|0|off|no)$/i.test(await engine.getConfig('sync.write_through') ?? 'true')) return null;
  const refresh = await readRefreshHoldingSource(engine, sourceId);
  return refresh && { state: refresh.state, error: opError('worktree_refreshing', `Refresh ${refresh.id} holds source ${sourceId}'s checkout (${refresh.state}); ${work} has not started.`,
    refresh.state === 'recovery_required'
      ? `Nothing was admitted. This refresh does not end on its own: gbrain sources writer status ${sourceId} shows why, then gbrain sources refresh ${sourceId} --resume.`
      : `Nothing was admitted. The ${work} runs once the refresh ends; if it does not end, gbrain sources writer status ${sourceId} shows why.`,
    { fix: readFix(`Shows source ${sourceId}'s canonical owner, its state and any write in flight, read-only.`,
      { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] }) }) };
}

/**
 * The refusal a managed write to this source would get now because a refresh holds its checkout, or null. Asked before
 * the model call: admission refuses only afterwards, when the answer is already paid for. `work` names what waits.
 */
export async function checkoutRefreshRefusal(engine: BrainEngine, sourceId: string, work: string): Promise<OperationError | null> {
  return (await readRefusal(engine, sourceId, work))?.error ?? null;
}

export type RefreshWait = () => Promise<OperationError | null>;

/**
 * One run's `checkoutRefreshRefusal` that first waits for the refresh to end. The run has one budget for all its waits
 * (REPAIR_REFRESH_WAIT_MS, less when its deadline is closer), so a refresh that never ends delays it once; a refresh in
 * `recovery_required` needs a person and is never waited for. `onWait` runs before every pause (lock and lease renewal).
 */
export function checkoutRefreshWait(engine: BrainEngine, sourceId: string, work: string,
  opts: { deadlineAtMs?: number | null; signal?: AbortSignal; onWait?: () => Promise<void> } = {}): RefreshWait {
  let until: number | undefined;
  return async () => {
    for (let attempt = 0; ; attempt++) {
      const refusal = await readRefusal(engine, sourceId, work);
      if (!refusal) return null;
      until ??= Math.min(Date.now() + paidWorkRefreshWaitMs(), opts.deadlineAtMs ?? Infinity);
      const pause = POLL_MS[Math.min(attempt, POLL_MS.length - 1)]!;
      if (refusal.state === 'recovery_required' || opts.signal?.aborted || Date.now() + pause > until) return refusal.error;
      await opts.onWait?.();
      try { await abortableSleep(pause, opts.signal); } catch (error) {
        if (error instanceof RetryAbortError) return refusal.error;
        throw error;
      }
    }
  };
}

/** A write admission refused because a refresh holds the checkout: nothing was recorded, so the same request can be sent again. */
export function isCheckoutRefreshRefusal(error: unknown): error is OperationError {
  return error instanceof OperationError && error.writeRequest == null
    && (error.code === 'worktree_refreshing' || error.code === 'refresh_recovery_required');
}

/** Save an answer that is already paid for: a save a refresh refuses is sent once more after the refresh ends. */
export async function saveAfterRefresh<T>(wait: RefreshWait, save: () => Promise<T>): Promise<T> {
  try { return await save(); } catch (error) {
    if (!isCheckoutRefreshRefusal(error) || await wait()) throw error;
  }
  return save();
}
