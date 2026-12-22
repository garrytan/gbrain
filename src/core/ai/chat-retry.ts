import { abortableSleep } from '../retry.ts';
import { failedCallRawUsage } from './budget-record.ts';
import { classifyGlobalLlmError, wrappedErrorLayers } from './errors.ts';

/** The AI SDK's own default: two attempts after the first. */
export const CHAT_RETRIES = 2;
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
 * Send one capped chat request until the provider accepts it (#13159). Under a USD cap the SDK's own retries are off,
 * because they also repeat attempts that may have billed. A refused attempt has not, so the call keeps the one
 * reservation it was admitted with and costs the cap what it would have cost answered at once. The wait ends with
 * the call: a cancel throws the caller's reason, the call's own timeout the provider's error.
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
