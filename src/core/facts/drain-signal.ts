/**
 * #13122: tells this process's facts drain scheduler (drain-scheduler.ts) that a sync or connector run just queued a
 * durable facts-absorb job, so a resident PGLite serve extracts it soon instead of on the next 10-minute tick. With no
 * scheduler registered (Postgres, one-shot CLI, GBRAIN_SWEEP=0) the signal does nothing and the job waits for its worker.
 */
const listeners = new Set<() => void>();

export function onFactsJobQueued(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function signalFactsJobQueued(): void {
  for (const listener of listeners) listener();
}
