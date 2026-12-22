import { classifyGlobalLlmError, wrappedErrorLayers } from './errors.ts';

/** The AI SDK's own default: two attempts after the first. */
export const CHAT_RETRIES = 2;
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
