/**
 * #13122: tells a brain's facts drain scheduler (drain-scheduler.ts) that a sync or connector run in this process just
 * queued a durable facts-absorb job, so a resident PGLite serve extracts it soon instead of on the next 10-minute tick.
 * The listeners live on the engine, so one brain never wakes another's scheduler; a transaction engine inherits them from
 * its root engine. With no scheduler registered (Postgres, one-shot CLI, GBRAIN_SWEEP=0) the signal does nothing and the
 * job waits for its worker.
 */
import type { BrainEngine } from '../engine.ts';
import { queueWorkerAlive } from '../minions/no-worker.ts';
import type { FactsDrainScheduler } from './drain-scheduler.ts';

const LISTENERS = Symbol('gbrain.factsJobQueued');
const DRAIN_OFF = Symbol('gbrain.factsDrainOff');
type SignalHost = BrainEngine & { [LISTENERS]?: Set<() => void>; [DRAIN_OFF]?: boolean };

/** Records whether this brain's resident owner runs no facts drain (GBRAIN_SWEEP=0, or an engine that has none). */
export function setFactsDrainOff(engine: BrainEngine, off: boolean): void {
  (engine as SignalHost)[DRAIN_OFF] = off;
}

/** The facts drain of a resident `serve --http`. `sweepOff` (GBRAIN_SWEEP=0) starts none and records it, so a sync there extracts in-process. */
export async function startHttpServeFactsDrain(engine: BrainEngine, sweepOff: boolean): Promise<FactsDrainScheduler | null> {
  if (sweepOff) {
    setFactsDrainOff(engine, true);
    return null;
  }
  return (await import('./drain-scheduler.ts')).startFactsDrainScheduler(engine, { owner: 'serve_http', log: (line) => console.error(line) });
}

/**
 * Whether something will run a facts-absorb job a long-lived process queues now: a single-owner brain's own drain, or
 * a job worker registered on this host. Otherwise the caller extracts in-process, so the facts never wait on a worker nobody
 * started. A worker on another host is not seen, and an unreadable worker registry counts as none.
 */
export function factsJobWillRun(engine: BrainEngine): boolean {
  return engine.capabilities.has('single_owner') ? (engine as SignalHost)[DRAIN_OFF] !== true : queueWorkerAlive('default') === true;
}

export function onFactsJobQueued(engine: BrainEngine, listener: () => void): () => void {
  const host: SignalHost = engine;
  const listeners = host[LISTENERS] ??= new Set();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function signalFactsJobQueued(engine: BrainEngine): void {
  for (const listener of (engine as SignalHost)[LISTENERS] ?? []) listener();
}
