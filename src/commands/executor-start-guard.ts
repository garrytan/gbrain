/**
 * CLI form of the executor start guard (src/core/executor/start-guard.ts):
 * prints the refusal and exits 2 when the configured executor does not let
 * this process start a worker, supervisor or autopilot daemon.
 */
import type { BrainEngine } from '../core/engine.ts';
import { shellQuote } from '../core/agent-output.ts';
import { executorStartRefusal } from '../core/executor/start-guard.ts';
import type { ExecutorComponent } from '../core/executor/types.ts';

export async function exitIfExecutorRefusesStart(engine: BrainEngine, component: ExecutorComponent, json = false): Promise<void> {
  const refusal = await executorStartRefusal(engine, component);
  if (!refusal) return;
  if (json) console.log(JSON.stringify({ event: 'refused', component, code: refusal.code, message: refusal.message, fix: { argv: refusal.fix } }));
  else console.error(`[${component}] not started: ${refusal.message}\n  fix: ${shellQuote(refusal.fix)}`);
  process.exit(2);
}
