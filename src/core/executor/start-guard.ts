/**
 * The one check every background component makes before it starts: does the
 * configured executor let this process run a worker, supervisor or autopilot
 * daemon? Minions always does. An executor that runs the work elsewhere
 * refuses, so the same work never runs in two places.
 */
import type { BrainEngine } from '../engine.ts';
import { ExecutorConfigError } from './config.ts';
import { recurringSchedulerFor } from './registry.ts';
import type { ExecutorComponent, ExecutorRefusal } from './types.ts';

/** null when the component may start; otherwise the refusal (also for an invalid `jobs.executor`). */
export async function executorStartRefusal(engine: BrainEngine, component: ExecutorComponent): Promise<ExecutorRefusal | null> {
  try {
    return (await recurringSchedulerFor(engine)).refuseStart(component);
  } catch (e) {
    if (!(e instanceof ExecutorConfigError)) throw e;
    return { code: e.code, message: e.message, fix: ['gbrain', 'config', 'set', 'jobs.executor', e.known[0] ?? 'minions'] };
  }
}
