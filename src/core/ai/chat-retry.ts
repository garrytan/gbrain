import type { BudgetEstimate, BudgetReservation, BudgetTracker } from '../budget/budget-tracker.ts';
import { abortableSleep } from '../retry.ts';
import { failedCallRawUsage } from './budget-record.ts';
import { classifyGlobalLlmError, wrappedErrorLayers } from './errors.ts';
import { hasAIInvocationGuard } from './invocation-guard.ts';

/** The AI SDK's own default: two attempts after the first. */
const CHAT_RETRIES = 2;
const FIRST_BACKOFF_MS = 2_000;
const LONGEST_WAIT_MS = 60_000;
/** Rate limited, unavailable, overloaded: the provider turned the request away before running it, so it bills nothing. */
const REFUSED = new Set<unknown>([429, 503, 529]);

function requestedWaitMs(headers: unknown): number | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const { 'retry-after-ms': ms, 'retry-after': after } = headers as Record<string, string | undefined>;
  const wait = ms ? Number(ms) : after ? (Number.isNaN(Number(after)) ? Date.parse(after) - Date.now() : Number(after) * 1000) : NaN;
  return Number.isNaN(wait) ? undefined : Math.max(0, wait);
}

/**
 * How long to wait before sending a refused chat request again: the provider's `retry-after`, else 2 s, then 4 s. Null
 * when it must not be sent again: any failure that may have billed (another 5xx, a timeout, a lost connection, an
 * error that reports usage), a spent provider balance, or a wait of more than a minute.
 */
export function refusedChatWaitMs(err: unknown, retry: number): number | null {
  const api = [...wrappedErrorLayers(err)].find(layer => typeof layer.isRetryable === 'boolean');
  if (api?.isRetryable !== true || !REFUSED.has(api.statusCode) || failedCallRawUsage(err) || classifyGlobalLlmError(err) === 'billing') return null;
  const wait = requestedWaitMs(api.responseHeaders) ?? FIRST_BACKOFF_MS * 2 ** retry;
  return wait <= LONGEST_WAIT_MS ? wait : null;
}

/**
 * Run one chat call with its projection reserved, freeing a reservation the call never billed. Under a USD cap the SDK's
 * own retries are off: they repeat attempts that may have billed, all inside one reservation. A request the provider
 * refused is sent again here (#13159), so the call bills no more than if it had been answered at once. Each attempt still
 * has a reservation of its own, and a refused one stays booked at it. When the cap or the call's `timeoutMs` has no room
 * for another attempt, the provider's error surfaces. A caller's `maxRetries`, the tracker's `providerRetries` and an
 * active invocation guard keep their attempt count.
 */
export async function withChatReservation<T>(tracker: BudgetTracker | null, estimate: () => BudgetEstimate,
  opts: { abortSignal?: AbortSignal; maxRetries?: number; timeoutMs: number },
  attempt: (abortSignal: AbortSignal | undefined, reservation: BudgetReservation | undefined, estimatedInputTokens: number) => Promise<T>): Promise<T> {
  const caller = opts.abortSignal;
  const retries = tracker?.cap !== undefined && !hasAIInvocationGuard() ? opts.maxRetries ?? tracker.providerRetries ?? CHAT_RETRIES : 0;
  const deadline = Date.now() + opts.timeoutMs;
  const signal = retries > 0 ? AbortSignal.any([AbortSignal.timeout(opts.timeoutMs), ...(caller ? [caller] : [])]) : caller;
  const hasRoomAfter = (waitMs: number) => Date.now() + waitMs < deadline && tracker!.hasRoomFor(estimate());
  for (let retry = 0; ; retry++) {
    const held = estimate();
    const reservation = tracker?.reserve(held);
    try {
      return await attempt(signal, reservation, held.estimatedInputTokens);
    } catch (err) {
      const waitMs = retry < retries && !caller?.aborted ? refusedChatWaitMs(err, retry) : null;
      if (waitMs === null || !hasRoomAfter(waitMs)) throw err;
      await abortableSleep(waitMs, caller).catch(() => caller!.throwIfAborted());
      if (!hasRoomAfter(0)) throw err;
    } finally {
      tracker?.release(reservation);
    }
  }
}
