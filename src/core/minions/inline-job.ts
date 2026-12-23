/**
 * Runs one queued job in the process that owns a single-writer brain, for the owners that stand in for a job worker:
 * the facts drain (src/core/facts/drain.ts), its open-loop pass (src/core/google/loops-drain.ts) and the capture
 * drain (./capture-drain.ts). Claiming, lock renewal, submission authority, shutdown and the retry rules are the
 * worker's; what to run, and what stops a run, is the caller's.
 */
import { randomUUID } from 'node:crypto';
import { OwnerShutdown } from '../abort-signals.ts';
import type { BrainEngine } from '../engine.ts';
import type { MinionJob, MinionJobContext } from './types.ts';
import type { MinionQueue } from './queue.ts';
import { withChatPhase } from '../ai/chat-usage.ts';
import { calculateBackoff } from './backoff.ts';
import { JobDeferredError, UnrecoverableError } from './errors.ts';
import { defaultLockDurationMsFor } from './handler-timeouts.ts';
import { buildJobContext } from './job-context.ts';
import { RateLeaseUnavailableError, leaseFullBackoffMs } from './rate-leases.ts';
import { jobRefusal, refusedJobResult } from './refusal.ts';
import { authorizeJobExecution, withSubmissionAuthority } from './submission-authority.ts';

/** Whether the brain's owner runs the queued jobs itself: a single-writer brain has no job worker. */
export function runsOwnJobs(engine: Pick<BrainEngine, 'kind'>): boolean {
  switch (engine.kind) {
    case 'pglite': return true;
    case 'postgres':
    case 'rust': return false;
    default: {
      const unreachable: never = engine.kind;
      return unreachable;
    }
  }
}

export type InlineJobOutcome =
  /** No job of this name was waiting. */
  | { kind: 'empty' }
  | { kind: 'completed'; job: MinionJob; value: unknown }
  /** The owner is shutting down: back in the queue, no attempt counted. */
  | { kind: 'aborted'; job: MinionJob }
  /** Back in the queue, no attempt counted: the handler deferred it, the provider is refusing calls, or `deferOn` said so. */
  | { kind: 'deferred'; job: MinionJob; error: unknown }
  | { kind: 'lock_lost'; job: MinionJob }
  | { kind: 'failed'; job: MinionJob; dead: boolean; message: string };

export interface InlineJobOpts {
  name: string;
  queueName: string;
  handler: (ctx: MinionJobContext, job: MinionJob) => Promise<unknown>;
  /** The owner's shutdown. */
  signal?: AbortSignal;
  /** A caller-specific deferral, or null when `error` is not one. */
  deferOn?: (error: unknown) => { note: string; delayMs?: number } | null;
}

export async function runInlineJob(engine: BrainEngine, queue: MinionQueue, opts: InlineJobOpts): Promise<InlineJobOutcome> {
  const lockMs = defaultLockDurationMsFor(opts.name) ?? 120_000;
  const lockToken = randomUUID();
  const job = await queue.claim(lockToken, lockMs, opts.queueName, [opts.name]);
  if (!job) return { kind: 'empty' };
  if (opts.signal?.aborted) {
    await queue.deferJob(job.id, lockToken, 'deferred (shutdown): the owning process stopped before the job started', 0);
    return { kind: 'aborted', job };
  }

  const abort = new AbortController();
  const onShutdown = () => { if (!abort.signal.aborted) abort.abort(new Error('shutdown')); };
  opts.signal?.addEventListener('abort', onShutdown, { once: true });
  let renewing = false;
  const renew = setInterval(() => {
    if (renewing) return;
    renewing = true;
    queue.renewLock(job.id, lockToken, lockMs)
      .then(ok => { if (!ok && !abort.signal.aborted) abort.abort(new Error('lock-lost')); }, () => undefined)
      .finally(() => { renewing = false; });
  }, Math.max(1000, Math.floor(lockMs / 3)));
  let value: unknown;
  let thrown: unknown = null;
  try {
    const authority = await authorizeJobExecution(engine, job);
    const ctx = buildJobContext(engine, queue, job, lockToken, abort.signal, opts.signal ?? new AbortController().signal);
    ctx.workerStopping = () => opts.signal?.reason instanceof OwnerShutdown;
    value = await withSubmissionAuthority(authority, () => withChatPhase(`job:${job.name}`, () => opts.handler(ctx, job)), abort.signal);
  } catch (e) {
    thrown = e ?? new Error(`${opts.name} failed`);
  } finally {
    clearInterval(renew);
    opts.signal?.removeEventListener('abort', onShutdown);
  }

  if (!thrown) {
    await queue.completeJob(job.id, lockToken, value != null && typeof value === 'object' ? value as Record<string, unknown> : undefined);
    return { kind: 'completed', job, value };
  }
  if (opts.signal?.aborted) {
    await queue.deferJob(job.id, lockToken, 'deferred (shutdown): the owning process stopped mid-job', 0);
    return { kind: 'aborted', job };
  }
  if (thrown instanceof JobDeferredError) {
    await queue.deferJob(job.id, lockToken, `deferred (${thrown.reason}): ${thrown.message}`, thrown.retryInMs);
    return { kind: 'deferred', job, error: thrown };
  }
  if (thrown instanceof RateLeaseUnavailableError) {
    await queue.deferJob(job.id, lockToken, `deferred (provider_halted): ${thrown.message}`, thrown.retryInMs ?? leaseFullBackoffMs());
    return { kind: 'deferred', job, error: thrown };
  }
  const deferral = opts.deferOn?.(thrown) ?? null;
  if (deferral !== null) {
    await queue.deferJob(job.id, lockToken, deferral.note, deferral.delayMs ?? 0);
    return { kind: 'deferred', job, error: thrown };
  }
  if (abort.signal.aborted && String((abort.signal.reason as Error)?.message) === 'lock-lost') return { kind: 'lock_lost', job };
  const message = thrown instanceof Error ? thrown.message : String(thrown);
  const refusal = jobRefusal(thrown);
  const dead = refusal !== null || thrown instanceof UnrecoverableError || job.attempts_made + 1 >= job.max_attempts;
  await queue.failJob(job.id, lockToken, message, dead ? 'dead' : 'delayed',
    dead ? 0 : calculateBackoff({ ...job, attempts_made: job.attempts_made + 1 }), refusal ? refusedJobResult(refusal) : undefined);
  return { kind: 'failed', job, dead, message };
}
