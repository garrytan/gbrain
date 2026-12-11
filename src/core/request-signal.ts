/**
 * GBRA-156: the abort signal of the request a statement runs for. The warm CLI socket aborts it when its client
 * disconnects before the answer or the request reaches its round-trip cap; the Postgres engine then refuses every
 * later statement of that request and cancels its open read transactions (cancel, then discard the connection), so a
 * request nobody waits for stops holding connections and its serve slot. Work started outside a request (sweeps,
 * writes deferred past the response) runs with no signal.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage<AbortSignal | undefined>();

export function withRequestSignal<T>(signal: AbortSignal, fn: () => T): T {
  return store.run(signal, fn);
}

/** Runs `fn` outside any request's signal (work that must outlive the request). */
export function withoutRequestSignal<T>(fn: () => T): T {
  return store.run(undefined, fn);
}

export function requestSignal(): AbortSignal | undefined {
  return store.getStore();
}

/**
 * The owner-IPC server's dispatch marks the signal it runs a forwarded call under. A socket client's reads run on
 * the serving brain's own store handle — including the shadow child's comparison-stamped store — so the seeded-copy
 * gate treats any request under a marked signal as unstamped (fail closed for every socket client, while the
 * shadow runner's own in-process replays, which carry no request signal, keep the stamp). No new
 * AsyncLocalStorage: the mark rides the signal the dispatch already passes through withRequestSignal.
 */
const OWNER_IPC_SIGNAL = Symbol('gbrain.rust-engine.ownerIpcSignal');
export function markOwnerIpcSignal(signal: AbortSignal): void {
  if ((signal as unknown as { [OWNER_IPC_SIGNAL]?: true })[OWNER_IPC_SIGNAL] === true) return;
  try {
    Object.defineProperty(signal, OWNER_IPC_SIGNAL, { value: true, enumerable: false, configurable: false, writable: false });
  } catch { /* a frozen signal: the mark is absent, and comparisonOnlyStore then stays false for it */ }
}
export function isOwnerIpcSignal(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && (signal as unknown as { [OWNER_IPC_SIGNAL]?: true })[OWNER_IPC_SIGNAL] === true;
}

/** `exec` whose every statement first refuses an aborted request, as `executeRaw` does for each statement of a multi-statement read. */
export function abortGuarded<T extends object>(exec: T): T {
  return new Proxy(exec, { get(target, key) {
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function' || !['executeRaw', 'query', 'run', 'unsafe'].includes(String(key))) return value;
    return (...args: unknown[]) => { throwIfRequestAborted(); return (value as (...a: unknown[]) => unknown).apply(target, args); };
  } });
}

/** Throws the request's AbortError when its signal has fired. */
export function throwIfRequestAborted(): void {
  const signal = store.getStore();
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw new DOMException(reason instanceof Error ? reason.message : 'request aborted', 'AbortError');
}
