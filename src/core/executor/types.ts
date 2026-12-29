/**
 * Executor ports: the seam between the brain and whatever runs its background
 * work. The brain asks for work through three ports and never names the queue:
 *
 *   - `JobExecutor`        submit / get / cancel / retry / list / wait / finished-since
 *   - `RecurringScheduler` what the autopilot daemon does each tick, and whether
 *                          this process may start a worker, supervisor or autopilot
 *   - `WorkSignal`         "something changed, work is due" (a push, a capture, a
 *                          webhook, a facts backlog, an embedding backlog)
 *
 * The default adapter (`minions`, src/core/executor/minions.ts) wraps
 * MinionQueue and keeps every behaviour exactly as it was. Another adapter is
 * registered with `registerExecutorAdapter` (registry.ts) and chosen with the
 * `jobs.executor` config key (config.ts). Internal minions modules (worker,
 * supervisor, handlers, the private dream-inline queues) keep talking to the
 * queue directly; the ports cover the calls from outside the queue.
 */
import type { MinionJob, MinionJobInput, MinionJobStatus } from '../minions/types.ts';
import type { TrustedSubmitOpts } from '../minions/queue.ts';

/** Executor kinds. `minions` is the in-process queue; other kinds come from registered adapters. */
export type ExecutorKind = 'minions' | (string & {});

/** The job record every port returns. Today it is the queue row; an adapter maps its own record onto it. */
export type ExecutorJob = MinionJob;

/** Submit options: the queue's job options plus the backpressure caps `MinionQueue.add` understands. */
export type SubmitOptions = Partial<MinionJobInput> & { maxWaiting?: number; maxPending?: number };

/**
 * The one call every producer needs. Shaped like `MinionQueue.add`, so a
 * function that only submits takes a `JobSubmitter` and accepts both the queue
 * and an executor.
 */
export interface JobSubmitter {
  add(name: string, data?: Record<string, unknown>, opts?: SubmitOptions, trusted?: TrustedSubmitOpts): Promise<ExecutorJob>;
}

export interface ListJobsOptions {
  status?: MinionJobStatus;
  queue?: string;
  name?: string;
  limit?: number;
  offset?: number;
  ownerClientId?: string;
}

export interface WaitJobOptions {
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

export interface FinishedSincePage { jobs: ExecutorJob[]; next_cursor: string }

export interface JobExecutor extends JobSubmitter {
  readonly kind: ExecutorKind;
  /** Same as `add`; the name callers outside the queue use. */
  submit(name: string, data?: Record<string, unknown>, opts?: SubmitOptions, trusted?: TrustedSubmitOpts): Promise<ExecutorJob>;
  get(id: number): Promise<ExecutorJob | null>;
  cancel(id: number, opts?: Parameters<import('../minions/queue.ts').MinionQueue['cancelJob']>[1]): Promise<ExecutorJob | null>;
  retry(id: number): Promise<ExecutorJob | null>;
  list(opts?: ListJobsOptions): Promise<ExecutorJob[]>;
  /** Resolves with the job once it is terminal, or with the last snapshot when `signal` aborts; throws on timeout. */
  wait(id: number, opts?: WaitJobOptions): Promise<ExecutorJob>;
  /** Every job that reached a terminal status after `cursor` (an ISO time or a previous `next_cursor`), oldest first. */
  finishedSince(cursor: string, opts?: { queue?: string; name?: string; limit?: number }): Promise<FinishedSincePage>;
}

/** The background components a process can start. */
export type ExecutorComponent = 'worker' | 'supervisor' | 'autopilot';

/** Why this process may not start a component, in the agent-contract shape (code + fix text). */
export interface ExecutorRefusal {
  code: string;
  message: string;
  /** The command that fixes it, as argv (rendered with shellQuote). */
  fix: readonly string[];
}

/**
 * What runs recurring maintenance. `refuseStart` answers whether this process
 * may start a worker, supervisor or autopilot daemon (null = yes); the
 * autopilot daemon asks it once at start.
 */
export interface RecurringScheduler {
  readonly kind: ExecutorKind;
  refuseStart(component: ExecutorComponent): ExecutorRefusal | null;
}

/** The work signals the brain raises. Names match the external event types. */
export const WORK_SIGNAL_TYPES = ['source_changed', 'ingest_received', 'github_webhook', 'facts_pending', 'embed_backlog'] as const;
export type WorkSignalType = typeof WORK_SIGNAL_TYPES[number];

export interface WorkSignalInput {
  type: WorkSignalType;
  sourceId: string | null;
  /** What an external executor is told (no secrets, no page bodies). */
  payload: Record<string, unknown>;
  /** Deduplicates the signal: the same key is one piece of work. */
  idempotencyKey?: string;
  /**
   * The work item must survive even under an executor that runs no in-process
   * worker (a captured body, say): such an executor still stores `job` as a
   * work item and drains it through a maintenance phase, and also records the
   * signal. Without it, an external executor only records the signal.
   */
  durable?: boolean;
  /** The job the in-process executor queues for this signal (minions: exactly what the call site queued before the ports). */
  job: { name: string; data: Record<string, unknown>; opts?: SubmitOptions; trusted?: TrustedSubmitOpts };
}

/** `job`: the in-process executor queued (or coalesced into) this job. `event`: the signal was recorded for an external executor. */
export type WorkSignalReceipt =
  | { kind: 'job'; job: ExecutorJob }
  | { kind: 'event'; eventId: number; cursor: string; idempotencyKey: string; duplicate: boolean };

export interface WorkSignal {
  readonly kind: ExecutorKind;
  emit(signal: WorkSignalInput): Promise<WorkSignalReceipt>;
}
