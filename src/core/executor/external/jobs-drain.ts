/**
 * Queued jobs for an external executor. Under `jobs.executor = external` no
 * worker runs, but some writes still leave a job row: a facts-absorb hand-off,
 * a queued sync, and the link sweep a large sync defers. `run_maintenance` runs them here, claim by claim
 * (phases `jobs_drain`, and `facts_drain` on Postgres).
 *
 * - Only the names below run. Agent, shell and cycle jobs never do.
 * - Each job runs under its own stored submission authority, not the caller's.
 * - It takes no cycle lease, like a worker: the claim is atomic, so a worker
 *   that still runs and this drain never run the same job.
 * - It also does the queue upkeep a worker would do: due `delayed` jobs are
 *   promoted and a job whose runner died is requeued.
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler, MinionJob } from '../../minions/types.ts';
import type { MinionQueue } from '../../minions/queue.ts';

export const FACTS_ABSORB_JOBS = ['facts-absorb'] as const;
export const DRAINED_JOBS = ['facts-absorb', 'sync', 'extract'] as const;
export type DrainedJob = typeof DRAINED_JOBS[number];
export type DrainHandlers = Partial<Record<DrainedJob, MinionHandler>>;

const QUEUE = 'default';
const LOCK_MS = 120_000;
const RENEW_MS = 30_000;
/** A deferred link sweep stops itself after this and queues its continuation. */
const EXTRACT_BUDGET_MS = 40_000;

export interface JobsDrainSlice {
  done: boolean;
  stats: { processed: number; written: number; skipped: number; errors: number };
  spent_usd: number;
  status: string;
  summary: string;
}

async function builtinHandlers(engine: BrainEngine): Promise<DrainHandlers> {
  const { withFactsAbsorbHaltCooldown } = await import('../../minions/llm-halt-cooldown.ts');
  const { makeFactsAbsorbHandler } = await import('../../minions/handlers/facts-absorb.ts');
  const { makeSyncHandler } = await import('../../minions/handlers/sync.ts');
  const { makeExtractHandler } = await import('../../minions/handlers/extract.ts');
  return {
    'facts-absorb': withFactsAbsorbHaltCooldown(makeFactsAbsorbHandler(engine)),
    sync: makeSyncHandler(engine),
    extract: makeExtractHandler(engine, { timeBudgetMs: EXTRACT_BUDGET_MS }),
  };
}

type Ended = 'completed' | 'postponed' | 'failed';

/** Runs one claimed job and records its end by the worker's rules (MinionWorker.executeJobBody). */
async function runClaimedJob(engine: BrainEngine, queue: MinionQueue, job: MinionJob, token: string, handler: MinionHandler, signal: AbortSignal): Promise<Ended> {
  const { buildJobContext } = await import('../../minions/job-context.ts');
  const { authorizeJobExecution, withSubmissionAuthority } = await import('../../minions/submission-authority.ts');
  const { runWithJobSpend } = await import('../../minions/spend-authorization.ts');
  const { jobOutcomeResult, jobResultOutcome } = await import('../../minions/job-outcome.ts');
  const { jobRefusal, refusedJobResult } = await import('../../minions/refusal.ts');
  const { JobDeferredError, UnrecoverableError } = await import('../../minions/errors.ts');
  const { RateLeaseUnavailableError, leaseFullBackoffMs } = await import('../../minions/rate-leases.ts');
  const { calculateBackoff } = await import('../../minions/backoff.ts');
  const { withEngineScope } = await import('../../engine-scope.ts');
  const { withAIAttribution } = await import('../../ai/invocation-guard.ts');
  const { withChatPhase } = await import('../../ai/chat-usage.ts');

  const lost = new AbortController();
  const jobSignal = AbortSignal.any([signal, lost.signal]);
  const renew = setInterval(() => {
    queue.renewLock(job.id, token, LOCK_MS)
      .then(held => { if (!held) lost.abort(new Error('job lock lost')); })
      .catch(() => {}); // the next tick retries; an expired lock is requeued by handleStalled
  }, RENEW_MS);
  try {
    const authority = await authorizeJobExecution(engine, job);
    const context = buildJobContext(engine, queue, job, token, jobSignal, signal);
    const value = await withEngineScope(engine, () => withSubmissionAuthority(authority, () =>
      withAIAttribution({ job_id: job.id, job_name: job.name }, () =>
        withChatPhase(`job:${job.name}`, () => runWithJobSpend(engine, job, context, handler))), jobSignal));
    const stored = value != null ? (typeof value === 'object' ? value as Record<string, unknown> : { value }) : undefined;
    const verdict = jobResultOutcome(stored);
    if (verdict.outcome === 'failed') {
      await queue.failJob(job.id, token, verdict.reason!, 'failed', 0, jobOutcomeResult(stored, verdict));
      return 'failed';
    }
    await queue.completeJob(job.id, token, jobOutcomeResult(stored, verdict));
    return 'completed';
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof JobDeferredError) {
      await queue.deferJob(job.id, token, `deferred (${e.reason}): ${message}`, e.retryInMs);
      return 'postponed';
    }
    if (e instanceof RateLeaseUnavailableError) {
      await queue.releaseLeaseFullJob(job.id, token, message, e.retryInMs ?? leaseFullBackoffMs());
      return 'postponed';
    }
    const refusal = jobRefusal(e);
    const dead = refusal !== null || e instanceof UnrecoverableError || job.attempts_made + 1 >= job.max_attempts;
    await queue.failJob(job.id, token, message, dead ? 'dead' : 'delayed',
      dead ? 0 : calculateBackoff({ ...job, attempts_made: job.attempts_made + 1 }), refusal ? refusedJobResult(refusal) : undefined);
    return 'failed';
  } finally {
    clearInterval(renew);
  }
}

/** Runs queued jobs of `names` until the deadline, max_items, or nothing is due. */
export async function runQueuedJobsSlice(engine: BrainEngine, names: readonly DrainedJob[],
  ctx: { deadlineAtMs: number; signal: AbortSignal; maxItems?: number; dryRun: boolean; handlers?: DrainHandlers }): Promise<JobsDrainSlice> {
  const stats = { processed: 0, written: 0, skipped: 0, errors: 0 };
  const { MinionQueue } = await import('../../minions/queue.ts');
  const queue = new MinionQueue(engine);
  if (ctx.dryRun) {
    const lists = await Promise.all(names.flatMap(name => (['waiting', 'delayed'] as const).map(status => queue.getJobs({ queue: QUEUE, name, status, limit: 500 }))));
    const n = lists.reduce((sum, list) => sum + list.length, 0);
    return { done: true, stats: { ...stats, skipped: n }, spent_usd: 0, status: 'skipped', summary: `${n} queued job(s)` };
  }
  await queue.handleStalled();
  await queue.promoteDelayed();
  const handlers = ctx.handlers ?? await builtinHandlers(engine);
  const maxItems = Math.max(1, Math.min(500, Math.floor(ctx.maxItems ?? 50)));
  const ran = new Map<string, number>();
  let drained = false;
  while (stats.processed < maxItems && Date.now() < ctx.deadlineAtMs && !ctx.signal.aborted) {
    const token = randomUUID();
    const job = await queue.claim(token, LOCK_MS, QUEUE, names.filter(n => handlers[n]));
    if (!job) { drained = true; break; }
    stats.processed++;
    ran.set(job.name, (ran.get(job.name) ?? 0) + 1);
    const ended = await runClaimedJob(engine, queue, job, token, handlers[job.name as DrainedJob]!, ctx.signal);
    if (ended === 'completed') stats.written++;
    else if (ended === 'postponed') stats.skipped++;
    else stats.errors++;
  }
  const what = [...ran].map(([name, n]) => `${n} ${name}`).join(', ');
  return { done: drained, stats, spent_usd: 0, status: stats.errors ? 'warn' : 'ok',
    summary: what ? `ran ${what}; ${stats.errors} failed, ${stats.skipped} postponed` : 'no queued job is due' };
}
