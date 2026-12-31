/**
 * #7236: the brain-health read one autopilot tick routes on.
 *
 * `engine.getHealth()` aggregates every content_chunks row (its `chunk_pages`
 * CTE has no row filter), so on a large brain each call is a full scan. A
 * Minions-dispatch tick reads it once, in `computeAutopilotPlan`, and hands the
 * same snapshot to the daemon's adaptive interval instead of reading it again;
 * the dispatch tick only enqueues jobs, so the brain the interval would have
 * graded is the one the plan just graded. The inline path still reads it after
 * its cycle, once.
 *
 * On Postgres the read runs in one transaction with a transaction-local
 * `statement_timeout` (it holds through a transaction-mode pooler, the same
 * bound `persistence/bounded-reads.ts` relies on), so every statement in it
 * ends on the server at AUTOPILOT_HEALTH_TIMEOUT_MS. A read the server ends
 * there (57014, or 55P03 from a shorter session lock_timeout) is reported as
 * degraded and returns null: the tick then knows no score, so it neither
 * sleeps as healthy nor doubles its interval, and the timeout is not counted
 * as a failed cycle. Any other error still throws. PGLite has one in-process
 * connection and no other session to wait on, so its read is unbounded.
 *
 * `pacedTickHealth` keeps that read from taking the disk from searches: after
 * a read, the next one waits HEALTH_READ_REST times as long as it took, at
 * most an hour. A small brain is read on every tick; one whose read takes 25
 * seconds about every 40 minutes. The ticks between route on the last read.
 * After a start the first tick that is not due for a full cycle reads: the second one.
 */
import type { BrainEngine } from '../core/engine.ts';
import type { BrainHealth } from '../core/types.ts';
import { isStatementTimeout } from '../core/persistence/bounded-reads.ts';

export const AUTOPILOT_HEALTH_TIMEOUT_MS = 120_000;
export const HEALTH_READ_REST = 100;
export const HEALTH_READ_MAX_WAIT_MS = 60 * 60_000;

/** The last health read, and the plan made from it, until `nextAt`. */
export interface TickHealthRead { health: BrainHealth | null; nextAt: number; planLength: number; estTotal: number }

/** The tick's health snapshot, or null when the bounded read timed out (degraded; logged here). */
export async function readTickHealth(engine: BrainEngine, jsonMode: boolean, timeoutMs = AUTOPILOT_HEALTH_TIMEOUT_MS): Promise<BrainHealth | null> {
  try {
    if (engine.kind !== 'postgres') return await engine.getHealth();
    return await engine.transaction(async (tx) => {
      await tx.executeRaw(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(timeoutMs))}`);
      return tx.getHealth();
    });
  } catch (error) {
    if (!isStatementTimeout(error)) throw error;
    const reason = `the brain health aggregate did not finish within ${timeoutMs} ms (SQLSTATE ${error.code})`;
    process.stderr.write((jsonMode
      ? JSON.stringify({ event: 'health_degraded', reason, sqlstate: error.code, timeout_ms: timeoutMs })
      : `[health] degraded: ${reason}; brain score unknown this tick`) + '\n');
    return null;
  }
}

/** The last read while it still counts, otherwise a new one (kept on `state`); `fresh` says which. */
export async function pacedTickHealth(
  engine: BrainEngine, state: { healthRead?: TickHealthRead }, jsonMode: boolean, now: () => number = Date.now,
): Promise<{ read: TickHealthRead; fresh: boolean }> {
  if (state.healthRead && now() < state.healthRead.nextAt) return { read: state.healthRead, fresh: false };
  const startedAt = performance.now();
  const health = await readTickHealth(engine, jsonMode);
  const tookMs = Math.round(performance.now() - startedAt);
  const waitMs = Math.min(tookMs * HEALTH_READ_REST, HEALTH_READ_MAX_WAIT_MS);
  state.healthRead = { health, nextAt: now() + waitMs, planLength: 0, estTotal: 0 };
  if (jsonMode) process.stderr.write(JSON.stringify({ event: 'health_read', took_ms: tookMs, next_read_s: Math.round(waitMs / 1000) }) + '\n');
  else if (waitMs >= 60_000) console.log(`[health] read in ${Math.round(tookMs / 1000)}s; next read in ${Math.round(waitMs / 60_000)} min`);
  return { read: state.healthRead, fresh: true };
}
