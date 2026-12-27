/**
 * A job under the user's spending hook (`spend.hook`, ../spend-hook/hook.ts): the hook sees the job as one run, and its
 * "stop" puts the job back for an hour without using up an attempt. A job that had already paid for a call in this
 * attempt waits a day: if its next attempt has to start over, the same work is paid for at most once a day, not hourly.
 */
import type { BrainEngine } from '../engine.ts';
import { currentSpendRun, SPEND_HOOK_RETRY_MS, spendHookStopIn, withSpendRun } from '../spend-hook/setting.ts';
import { JobDeferredError } from './errors.ts';
import { currentSubmissionAuthority } from './submission-authority.ts';
import type { MinionJob, MinionJobContext } from './types.ts';

const paused = (stop: Error) => new JobDeferredError('spend_hook', stop.message, currentSpendRun()?.paid ? 24 * SPEND_HOOK_RETRY_MS : SPEND_HOOK_RETRY_MS, { cause: stop });

/** A handler that ran out of money says so in its result instead of throwing. */
const endedUnpaid = (result: unknown): boolean => {
  const r = result as { status?: unknown; budget_exhausted?: unknown } | null | undefined;
  return r?.status === 'budget_exhausted' || r?.budget_exhausted === true;
};

/** A job as the run the hook sees: who submitted it, and the amount they typed. */
export function jobSpendRun(engine: BrainEngine, job: MinionJob): Parameters<typeof withSpendRun>[0] {
  const authority = currentSubmissionAuthority();
  const principal = authority && authority.kind !== 'application' ? authority.principal : null;
  const source = job.data?.sourceId ?? job.data?.source_id;
  const record = job.spend_authorization;
  return {
    id: `job:${job.id}`, job: job.name, engine, source: typeof source === 'string' ? source : null,
    limitUsd: record?.cap_source === 'user' ? record.cap_usd ?? null : null,
    remote: principal !== null || job.data?.remote_write === true, client: principal?.id ?? null,
  };
}

export function pausedBySpendHook<T>(engine: BrainEngine, job: MinionJob, handler: (ctx: MinionJobContext) => Promise<T>): (ctx: MinionJobContext) => Promise<T> {
  const run = jobSpendRun(engine, job);
  return ctx => withSpendRun(run, async () => {
    try {
      const result = await handler(ctx);
      const [stop] = currentSpendRun()!.stopped.values();
      if (stop && endedUnpaid(result)) throw paused(stop.error);
      return result;
    } catch (error) {
      const stop = spendHookStopIn(error);
      throw stop && !(error instanceof JobDeferredError) ? paused(stop) : error;
    }
  });
}
