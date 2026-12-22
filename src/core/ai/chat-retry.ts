import type { BudgetEstimate, BudgetReservation, BudgetTracker } from '../budget/budget-tracker.ts';
import { abortableSleep } from '../retry.ts';
import { classifyGlobalLlmError, wrappedErrorLayers } from './errors.ts';
import { hasAIInvocationGuard } from './invocation-guard.ts';

/** The AI SDK's own default: two attempts after the first. */
const CHAT_RETRIES = 2;
const FIRST_BACKOFF_MS = 2_000;
const LONGEST_WAIT_MS = 60_000;

function requestedWaitMs(headers: unknown): number | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const { 'retry-after-ms': ms, 'retry-after': after } = headers as Record<string, string | undefined>;
  const wait = ms ? Number(ms) : after ? (Number.isNaN(Number(after)) ? Date.parse(after) - Date.now() : Number(after) * 1000) : NaN;
  return Number.isNaN(wait) ? undefined : Math.max(0, wait);
}

/**
 * How long to wait before attempt `retry + 1` of a chat call whose SDK retries are off because each attempt under a
 * spend cap needs its own reservation (#13159). Follows the SDK: only failures it marks retryable (429, 5xx, a lost
 * connection), after the provider's `retry-after`, else 2 s, then 4 s. Null when another attempt cannot help: any
 * other failure, a spent provider balance, or a wait of more than a minute.
 */
export function chatRetryWaitMs(err: unknown, retry: number): number | null {
  const api = [...wrappedErrorLayers(err)].find(layer => typeof layer.isRetryable === 'boolean');
  if (api?.isRetryable !== true || classifyGlobalLlmError(err) === 'billing') return null;
  const wait = requestedWaitMs(api.responseHeaders) ?? FIRST_BACKOFF_MS * 2 ** retry;
  return wait <= LONGEST_WAIT_MS ? wait : null;
}

/**
 * Run one chat call with its projection reserved, freeing a reservation the call never billed. Under a USD cap the SDK
 * makes a single attempt per reservation, so its retries are made here: each with a reservation of its own, all within
 * the call's `timeoutMs`, and only while the cap has room for the most input it can bill (`inputTokenCeiling`), so a
 * dense prompt does not take the cap over. Otherwise the provider's error surfaces. `attempt` gets the input tokens its
 * reservation holds, which a failure that reports no usage stays booked at. A caller's `maxRetries`, the tracker's
 * `providerRetries` and an active invocation guard keep their attempt count.
 */
export async function withChatReservation<T>(tracker: BudgetTracker | null, estimate: BudgetEstimate,
  opts: { abortSignal?: AbortSignal; maxRetries?: number; timeoutMs: number; inputTokenCeiling: () => number },
  attempt: (abortSignal: AbortSignal | undefined, reservation: BudgetReservation | undefined, estimatedInputTokens: number) => Promise<T>): Promise<T> {
  const caller = opts.abortSignal;
  const retries = tracker?.cap !== undefined && !hasAIInvocationGuard() ? opts.maxRetries ?? tracker.providerRetries ?? CHAT_RETRIES : 0;
  const deadline = Date.now() + opts.timeoutMs;
  const signal = retries > 0 ? AbortSignal.any([AbortSignal.timeout(opts.timeoutMs), ...(caller ? [caller] : [])]) : caller;
  const atCeiling = () => ({ ...estimate, estimatedInputTokens: opts.inputTokenCeiling() });
  let held = estimate;
  for (let retry = 0; ; retry++) {
    const reservation = tracker?.reserve(held);
    try {
      return await attempt(signal, reservation, held.estimatedInputTokens);
    } catch (err) {
      const waitMs = retry < retries && !caller?.aborted ? chatRetryWaitMs(err, retry) : null;
      if (waitMs === null || Date.now() + waitMs >= deadline || !tracker!.hasRoomFor(atCeiling())) throw err;
      await abortableSleep(waitMs, caller).catch(() => caller!.throwIfAborted());
      held = atCeiling();
      if (Date.now() >= deadline || !tracker!.hasRoomFor(held)) throw err;
    } finally {
      tracker?.release(reservation);
    }
  }
}
