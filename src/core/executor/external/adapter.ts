/**
 * `jobs.executor = external`: an executor outside this process owns
 * every workflow, schedule and trigger. gbrain runs no worker, supervisor or
 * autopilot; it records work signals in the outbox (`gbrain_events`) and
 * serves the maintenance operations (ops/executor.ts) the executor calls.
 *
 * - Job submission refuses with `executor_external` (fix: use the external
 *   executor). Reading, waiting on and cancelling existing job rows still works,
 *   so history and leftovers stay inspectable.
 * - A work signal becomes an outbox row. A `durable` signal (a captured body,
 *   a facts-absorb hand-off) also keeps its job row as a work item; the
 *   executor drains those through `run_maintenance` (phases `ingest`,
 *   `facts_drain`, `jobs_drain`).
 * - A new event may send a signed wake push (wake.ts).
 */
import type { BrainEngine } from '../../engine.ts';
import { opError } from '../../ops/contract.ts';
import { MinionQueue, type TrustedSubmitOpts } from '../../minions/queue.ts';
import { MinionsJobExecutor } from '../minions.ts';
import type {
  ExecutorComponent, ExecutorJob, ExecutorRefusal, JobExecutor, RecurringScheduler, SubmitOptions, WorkSignal, WorkSignalInput, WorkSignalReceipt,
} from '../types.ts';
import { recordOutboxEvent } from './outbox.ts';
import { maybeSendWake } from './wake.ts';

export const EXTERNAL_EXECUTOR_KIND = 'external';
export const EXTERNAL_FIX_TEXT = 'use the external executor';

export function executorExternalError(what: string) {
  return opError('executor_external', `${what}: this brain's background work is run by an external executor (jobs.executor = external), so gbrain queues no job.`,
    `Nothing was queued. Ask the external executor to run the matching workflow; maintenance runs through run_maintenance. ${EXTERNAL_FIX_TEXT}.`,
    { fix: { argv: ['gbrain', 'config', 'get', 'jobs.executor'], consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Shows which executor runs background work on this brain, read-only.' } });
}

export class ExternalJobExecutor implements JobExecutor {
  readonly kind = EXTERNAL_EXECUTOR_KIND;
  private readonly reader: MinionsJobExecutor;
  constructor(engine: BrainEngine, queue?: MinionQueue) { this.reader = new MinionsJobExecutor(engine, queue); }
  async add(name: string): Promise<ExecutorJob> { throw executorExternalError(`submit ${name}`); }
  async submit(name: string, _data?: Record<string, unknown>, _opts?: SubmitOptions, _trusted?: TrustedSubmitOpts): Promise<ExecutorJob> {
    throw executorExternalError(`submit ${name}`);
  }
  async retry(id: number): Promise<ExecutorJob | null> { throw executorExternalError(`retry job ${id}`); }
  get(id: number) { return this.reader.get(id); }
  cancel(id: number, opts?: Parameters<JobExecutor['cancel']>[1]) { return this.reader.cancel(id, opts); }
  list(opts?: Parameters<JobExecutor['list']>[0]) { return this.reader.list(opts); }
  wait(id: number, opts?: Parameters<JobExecutor['wait']>[1]) { return this.reader.wait(id, opts); }
  finishedSince(cursor: string, opts?: Parameters<JobExecutor['finishedSince']>[1]) { return this.reader.finishedSince(cursor, opts); }
}

export class ExternalWorkSignal implements WorkSignal {
  readonly kind = EXTERNAL_EXECUTOR_KIND;
  constructor(private readonly engine: BrainEngine, private readonly wake: typeof maybeSendWake = maybeSendWake) {}
  async emit(signal: WorkSignalInput): Promise<WorkSignalReceipt> {
    const idempotencyKey = signal.idempotencyKey ?? signal.job.opts?.idempotency_key ?? `${signal.type}:${signal.sourceId ?? ''}:${Date.now()}`;
    let job: ExecutorJob | null = null;
    if (signal.durable) {
      const { name, data, opts, trusted } = signal.job;
      job = await new MinionQueue(this.engine).add(name, data, opts, trusted);
    }
    const payload = job && signal.type === 'ingest_received' ? { ...signal.payload, capture_id: String(job.id) } : signal.payload;
    const event = await recordOutboxEvent(this.engine, { type: signal.type, sourceId: signal.sourceId, payload, idempotencyKey });
    if (!event.duplicate) void this.wake(this.engine, String(event.id)).catch(() => {});
    if (job) return { kind: 'job', job };
    return { kind: 'event', eventId: event.id, cursor: String(event.id), idempotencyKey, duplicate: event.duplicate };
  }
}

export class ExternalRecurringScheduler implements RecurringScheduler {
  readonly kind = EXTERNAL_EXECUTOR_KIND;
  refuseStart(component: ExecutorComponent): ExecutorRefusal {
    return {
      code: 'executor_external',
      message: `jobs.executor is external: the external executor runs this brain's ${component === 'autopilot' ? 'schedules' : 'jobs'}, so no ${component} starts here (${EXTERNAL_FIX_TEXT}). The fix switches this brain back to Minions.`,
      fix: ['gbrain', 'config', 'set', 'jobs.executor', 'minions'],
    };
  }
}

export const EXTERNAL_ADAPTER = {
  kind: EXTERNAL_EXECUTOR_KIND,
  jobExecutor: (engine: BrainEngine, queue?: MinionQueue) => new ExternalJobExecutor(engine, queue),
  workSignal: (engine: BrainEngine) => new ExternalWorkSignal(engine),
  recurringScheduler: () => new ExternalRecurringScheduler(),
};

/** Job-submission ops call this first: under the external executor they refuse with `executor_external`. */
export async function assertJobsNotExternal(engine: BrainEngine, what: string): Promise<void> {
  const { readConfiguredExecutorKind } = await import('../config.ts');
  if (await readConfiguredExecutorKind(engine).catch(() => 'minions') === EXTERNAL_EXECUTOR_KIND) throw executorExternalError(what);
}
