import { abortableSleep } from '../retry.ts';
import { failedCallRawUsage } from './budget-record.ts';
import { numericStatusOf, wrappedErrorLayers } from './errors.ts';

/** The AI SDK's own default: two attempts after the first. */
export const CHAT_RETRIES = 2;
/** Rate limited, unavailable, overloaded: the provider turned the request away before running it, so it bills nothing. */
const REFUSED = new Set<unknown>([429, 503, 529]);

/**
 * How long to wait before sending a refused chat request again, as the SDK does: the provider's `retry-after` when it
 * is under a minute, else 2 s, then 4 s. Null for any other failure, which may have billed.
 */
export function refusedChatWaitMs(err: unknown, retry: number): number | null {
  const api = [...wrappedErrorLayers(err)].find(layer => typeof layer.isRetryable === 'boolean');
  if (api?.isRetryable !== true || !REFUSED.has(numericStatusOf(api)) || failedCallRawUsage(err)) return null;
  const { 'retry-after-ms': ms, 'retry-after': after = '' } = (api.responseHeaders ?? {}) as Record<string, string | undefined>;
  const asked = [parseFloat(ms ?? ''), parseFloat(after) * 1000, Date.parse(after) - Date.now()].find(n => !Number.isNaN(n));
  return asked !== undefined && asked >= 0 && asked < 60_000 ? asked : 2_000 * 2 ** retry;
}

/**
 * Send one capped chat request until the provider accepts it (#13159). Under a USD cap the SDK's own retries are off,
 * because they also repeat attempts that may have billed. A refused attempt has not, so the call keeps the one
 * reservation it was admitted with; a call without one (an unpriced model under a default cap) passes 0 retries.
 * The wait ends with the call: a cancel throws the caller's reason, the call's own timeout the provider's error.
 */
export async function sendUntilAccepted<T>(retries: number, wait: { abortSignal: AbortSignal; caller?: AbortSignal }, send: () => Promise<T>): Promise<T> {
  for (let retry = 0; ; retry++) {
    try {
      return await send();
    } catch (err) {
      const waitMs = retry < retries ? refusedChatWaitMs(err, retry) : null;
      if (waitMs === null) throw err;
      await abortableSleep(waitMs, wait.abortSignal).catch(() => { wait.caller?.throwIfAborted(); throw err; });
    }
  }
}
