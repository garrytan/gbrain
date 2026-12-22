/** One wall-clock limit shared by every provider call of an operation a person is waiting on. */
export interface CallDeadline {
  /** Aborts the provider request when the time is up, so its socket closes. */
  signal: AbortSignal;
  /** `work`, or a rejection at the deadline even when the provider client ignores the abort. */
  within<T>(work: Promise<T>): Promise<T>;
}

/**
 * Query expansion, all of its provider calls together (`GBRAIN_AI_EXPANSION_TIMEOUT_MS` overrides it). Search waits for
 * expansion before any arm runs, so past this limit it searches the original query only (#12603).
 */
export const EXPANSION_TIMEOUT_MS = 10_000;

export function callDeadline(ms: number): CallDeadline {
  const signal = AbortSignal.timeout(ms);
  const expired = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  expired.catch(() => { /* handled by whichever call is waiting */ });
  return {
    signal,
    within: work => {
      work.catch(() => { /* the late rejection of a call the deadline already ended */ });
      return Promise.race([work, expired]);
    },
  };
}
