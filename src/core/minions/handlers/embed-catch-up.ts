/**
 * `embed-catch-up` Minion job handler (built-in; registered by registerBuiltinHandlers in src/commands/jobs.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { rethrowIfAborted } from '../../abort-check.ts';
import { assertEmbedNotStalled } from '../../embed-stall.ts';

/**
 * v0.41.18.0 (A13): embed-catch-up handler for the gbrain onboard
 * remediation pipeline. Wraps runEmbedCore with stale + catchUp + the
 * priority/batchSize the recommendation supplies. NOT in
 * PROTECTED_JOB_NAMES (embedding spend only).
 */
export function makeEmbedCatchUpHandler(engine: BrainEngine): MinionHandler {
  return async (job) => {
    rethrowIfAborted(job.signal, 'embed-catch-up aborted');
    const [{ runEmbedCore }, { embedJobTimeLimit }] = await Promise.all([import('../../../commands/embed.ts'), import('../../embed-cost-cap.ts')]);
    const limit = embedJobTimeLimit(job.deadlineAtMs, job.signal);
    const data = (job.data ?? {}) as {
      sourceId?: string;
      batchSize?: number;
      priority?: 'recent';
      includeNullSignature?: boolean;
    };
    const catchUpResult = await runEmbedCore(engine, {
      stale: true,
      catchUp: true,
      batchSize: data.batchSize,
      priority: data.priority,
      sourceId: data.sourceId,
      // D7/D12: submitters that detected a NULL-signature cohort thread the
      // widening through; absent = grandfather clause stays (unchanged).
      includeNullSignature: !!data.includeNullSignature,
      waiting: 'leave',
      signal: limit.signal,
    }).finally(limit.dispose);
    rethrowIfAborted(job.signal, 'embed-catch-up aborted');
    // #4599 (X6): stall abort → failed job (throw), same as the embed handler.
    assertEmbedNotStalled(catchUpResult);
    if (limit.signal.aborted) throw new Error(`embed-catch-up stopped at its time limit: ${catchUpResult.embedded} passage(s) were embedded and saved, and the next embed run goes on with the rest.`);
    return catchUpResult;
  };
}
