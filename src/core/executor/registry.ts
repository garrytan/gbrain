/**
 * Executor adapter registry. `minions` is always registered; a build that
 * ships another executor registers it once at startup (see
 * `registerExecutorAdapter`). The resolvers read `jobs.executor` on every call
 * (one config read) so a `gbrain config set jobs.executor` takes effect
 * without a restart of request-serving processes.
 */
import type { BrainEngine } from '../engine.ts';
import { ExecutorConfigError, readConfiguredExecutorKind } from './config.ts';
import { MinionsJobExecutor, MinionsRecurringScheduler, MinionsWorkSignal } from './minions.ts';
import { EXTERNAL_ADAPTER } from './external/adapter.ts';
import type { MinionQueue } from '../minions/queue.ts';
import type { ExecutorKind, JobExecutor, RecurringScheduler, WorkSignal } from './types.ts';

export interface ExecutorAdapter {
  kind: ExecutorKind;
  /** `queue`: an existing MinionQueue the caller already holds (minions reuses it; other adapters ignore it). */
  jobExecutor(engine: BrainEngine, queue?: MinionQueue): JobExecutor;
  workSignal(engine: BrainEngine): WorkSignal;
  recurringScheduler(engine: BrainEngine): RecurringScheduler;
}

const MINIONS_ADAPTER: ExecutorAdapter = {
  kind: 'minions',
  jobExecutor: (engine, queue) => new MinionsJobExecutor(engine, queue),
  workSignal: (engine) => new MinionsWorkSignal(new MinionsJobExecutor(engine)),
  recurringScheduler: () => new MinionsRecurringScheduler(),
};

// `external` (src/core/executor/external/) is built in next to minions.
const BUILT_IN = new Set(['minions', 'external']);
const adapters = new Map<string, ExecutorAdapter>([['minions', MINIONS_ADAPTER], ['external', EXTERNAL_ADAPTER]]);

/** Registers (or replaces) an adapter. `minions` cannot be replaced. */
export function registerExecutorAdapter(adapter: ExecutorAdapter): void {
  if (BUILT_IN.has(adapter.kind)) throw new Error(`the ${adapter.kind} executor adapter is built in and cannot be replaced`);
  adapters.set(adapter.kind, adapter);
}

/** Test seam: drops every adapter except minions. */
export function _resetExecutorAdaptersForTests(): void {
  for (const kind of [...adapters.keys()]) if (!BUILT_IN.has(kind)) adapters.delete(kind);
}

export function registeredExecutorKinds(): string[] { return [...adapters.keys()]; }

/** The configured adapter; throws ExecutorConfigError when `jobs.executor` names none. */
export async function resolveExecutorAdapter(engine: BrainEngine | null): Promise<ExecutorAdapter> {
  const kind = await readConfiguredExecutorKind(engine);
  const adapter = adapters.get(kind);
  if (!adapter) throw new ExecutorConfigError(kind, registeredExecutorKinds());
  return adapter;
}

export async function jobExecutorFor(engine: BrainEngine, queue?: MinionQueue): Promise<JobExecutor> {
  return (await resolveExecutorAdapter(engine)).jobExecutor(engine, queue);
}

export async function workSignalFor(engine: BrainEngine): Promise<WorkSignal> {
  return (await resolveExecutorAdapter(engine)).workSignal(engine);
}

export async function recurringSchedulerFor(engine: BrainEngine): Promise<RecurringScheduler> {
  return (await resolveExecutorAdapter(engine)).recurringScheduler(engine);
}
