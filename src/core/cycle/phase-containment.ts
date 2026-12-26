/**
 * Cycle phase containment (fix wave 3, CEO E2 / Eng E-D15).
 *
 * A phase whose runner throws (for example a managed-brain refusal) returns a
 * `fail` phase result carrying the typed error, so later phases in the same
 * job still run; the job's status still reports the failure. Containment
 * never swallows cancellation, a lost cycle lease or budget exhaustion: those
 * stop the job exactly as before. A contained failure after paid model calls
 * is recorded for doctor's dream_paid_loop check.
 */
import type { BrainEngine } from '../engine.ts';
import type { CyclePhase, PhaseResult } from '../cycle.ts';
import { LockStolenError } from '../db-lock.ts';
import { BudgetExhausted } from '../budget/budget-tracker.ts';
import { withChatCallMeter } from '../ai/chat-usage.ts';
import { withAIAttribution } from '../ai/invocation-guard.ts';
import { recordContainedPaidFailure } from './dream-breaker.ts';
import { isSpendHookStop } from '../spend-hook/setting.ts';
import { cliRenderContext, toAgentError, type RenderedAction } from '../agent-output.ts';

/** Errors that must stop the whole job instead of failing one phase. */
export function isUncontainedPhaseError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (error instanceof LockStolenError || error instanceof BudgetExhausted) return true;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'AbortError' || name === 'LockStolenError' || name === 'BudgetExhausted';
}

export interface PhaseContainment {
  engine: BrainEngine | null;
  sourceId: string;
  signal?: AbortSignal;
}

/**
 * Time one phase runner and contain its failure. Returns the same
 * `{ result, duration_ms }` shape as the plain timer.
 */
export async function timeContainedPhase<T extends PhaseResult>(containment: PhaseContainment, phase: CyclePhase,
  fn: () => Promise<T>): Promise<{ result: T | PhaseResult; duration_ms: number }> {
  const start = performance.now();
  const meter = { calls: 0 };
  try {
    const result = await withAIAttribution({ phase: `cycle:${phase}` }, () => withChatCallMeter(meter, fn));
    // A phase that ended early because of the hook, before it had an answer, hasn't failed.
    const stopped = result.status === 'fail' && (result.details as { aborted_global_error?: unknown } | undefined)?.aborted_global_error === 'spend_hook';
    return { result: stopped ? { ...result, status: 'warn', error: undefined } : result, duration_ms: Math.round(performance.now() - start) };
  } catch (error) {
    // The user's spending hook paused this phase's paid work; the phases after it still run.
    if (!containment.signal?.aborted && isSpendHookStop(error)) {
      return { result: { phase, status: 'skipped', duration_ms: 0, summary: `skipped: ${error.message.slice(0, 300)}`, details: { reason: 'spend_hook' } },
        duration_ms: Math.round(performance.now() - start) };
    }
    if (isUncontainedPhaseError(error, containment.signal)) throw error;
    const err = error instanceof Error ? error : new Error(String(error));
    const rawCode = (err as { code?: unknown }).code;
    const code = typeof rawCode === 'string' ? rawCode : 'UNKNOWN';
    let paidLoopRecorded = false;
    if (meter.calls > 0 && containment.engine) {
      try { await recordContainedPaidFailure(containment.engine, phase, containment.sourceId); paidLoopRecorded = true; }
      catch (recordError) {
        console.warn(`[cycle] could not record the contained ${phase} failure for dream_paid_loop: ${recordError instanceof Error ? recordError.message : String(recordError)}`);
      }
    }
    console.error(`[cycle] phase '${phase}' failed and was contained; later phases still run: ${err.message}`);
    return {
      result: {
        phase,
        status: 'fail',
        duration_ms: 0,
        summary: `${phase} failed: ${err.message.slice(0, 200)}`,
        details: { contained: true, paid_model_calls: meter.calls, paid_loop_recorded: paidLoopRecorded },
        error: { class: err.name || 'Error', code, message: err.message.slice(0, 200) },
        ...phaseErrorSiblings(err, phase),
      },
      duration_ms: Math.round(performance.now() - start),
    };
  }
}

/** Agent contract v1: the nested legacy `error` keeps its shape and gains sibling `code` / `fix`. */
function phaseErrorSiblings(err: Error, phase: string): { code: string; fix?: RenderedAction } {
  const env = toAgentError(err, { transport: 'cli', command: `dream:${phase}`, render: cliRenderContext() });
  return { code: env.code, ...(env.fix ? { fix: env.fix } : {}) };
}
