/**
 * #13122: tells a brain's facts drain scheduler (drain-scheduler.ts) that a sync or connector run in this process just
 * queued a durable facts-absorb job, so a resident PGLite serve extracts it soon instead of on the next 10-minute tick.
 * The listeners live on the engine, so one brain never wakes another's scheduler; a transaction engine inherits them from
 * its root engine. With no scheduler registered (Postgres, one-shot CLI, GBRAIN_SWEEP=0) the signal does nothing and the
 * job waits for its worker.
 */
import type { BrainEngine } from '../engine.ts';

const LISTENERS = Symbol('gbrain.factsJobQueued');
type SignalHost = BrainEngine & { [LISTENERS]?: Set<() => void> };

export function onFactsJobQueued(engine: BrainEngine, listener: () => void): () => void {
  const host: SignalHost = engine;
  const listeners = host[LISTENERS] ??= new Set();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function signalFactsJobQueued(engine: BrainEngine): void {
  for (const listener of (engine as SignalHost)[LISTENERS] ?? []) listener();
}
