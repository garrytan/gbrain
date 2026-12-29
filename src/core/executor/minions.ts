/**
 * The default executor adapter: the Minions queue (src/core/minions). Every
 * method is the queue call its caller made before the ports existed, so
 * choosing `minions` changes nothing.
 */
import type { BrainEngine } from '../engine.ts';
import { MinionQueue, retryMinionJobWithGuard, type TrustedSubmitOpts } from '../minions/queue.ts';
import { waitForCompletion } from '../minions/wait-for-completion.ts';
import { listFinishedSince } from '../minions/terminal-events.ts';
import type {
  ExecutorJob, FinishedSincePage, JobExecutor, ListJobsOptions, RecurringScheduler, SubmitOptions, WaitJobOptions,
  WorkSignal, WorkSignalInput, WorkSignalReceipt,
} from './types.ts';

export class MinionsJobExecutor implements JobExecutor {
  readonly kind = 'minions';
  readonly queue: MinionQueue;
  constructor(private readonly engine: BrainEngine, queue?: MinionQueue) {
    this.queue = queue ?? new MinionQueue(engine);
  }
  add(name: string, data?: Record<string, unknown>, opts?: SubmitOptions, trusted?: TrustedSubmitOpts): Promise<ExecutorJob> {
    return this.queue.add(name, data, opts, trusted);
  }
  submit(name: string, data?: Record<string, unknown>, opts?: SubmitOptions, trusted?: TrustedSubmitOpts): Promise<ExecutorJob> {
    return this.queue.add(name, data, opts, trusted);
  }
  get(id: number): Promise<ExecutorJob | null> { return this.queue.getJob(id); }
  cancel(id: number, opts?: Parameters<MinionQueue['cancelJob']>[1]): Promise<ExecutorJob | null> { return this.queue.cancelJob(id, opts); }
  retry(id: number): Promise<ExecutorJob | null> { return retryMinionJobWithGuard(this.engine, id, undefined, { resetHeldCoverage: true }); }
  list(opts?: ListJobsOptions): Promise<ExecutorJob[]> { return this.queue.getJobs(opts); }
  wait(id: number, opts?: WaitJobOptions): Promise<ExecutorJob> { return waitForCompletion(this.queue, id, opts); }
  finishedSince(cursor: string, opts?: { queue?: string; name?: string; limit?: number }): Promise<FinishedSincePage> {
    return listFinishedSince(this.engine, cursor, opts);
  }
}

/** Minions turns every signal into the job its call site queued. */
export class MinionsWorkSignal implements WorkSignal {
  readonly kind = 'minions';
  constructor(private readonly executor: Pick<JobExecutor, 'submit'>) {}
  async emit(signal: WorkSignalInput): Promise<WorkSignalReceipt> {
    const { name, data, opts, trusted } = signal.job;
    return { kind: 'job', job: await this.executor.submit(name, data, opts, trusted) };
  }
}

/** Minions runs its own worker, supervisor and autopilot; nothing is refused. */
export class MinionsRecurringScheduler implements RecurringScheduler {
  readonly kind = 'minions';
  refuseStart(): null { return null; }
}
