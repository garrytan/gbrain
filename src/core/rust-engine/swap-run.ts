/**
 * The engine swap run a call of this process runs as (rust/docs/store/swap-fence.md). While the Rust store is fenced
 * for a swap run, the store refuses every write except the run's own; `withSwapRun(runId, fn)` marks the calls `fn`
 * makes, and the Rust engine sends each marked store call on a handle bound to the run (the napi `Brain#withSwapRun`).
 * Only the swap run's probe token (engine-swap/probe-token.ts `engineSwapProbeToken`) uses it, on the process that owns
 * the store. The mark does not cross the owner socket: a client sends the whole token operation to the owner instead.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const current = new AsyncLocalStorage<string>();

/** Runs `fn` with its Rust store calls made as the swap run `runId`. */
export function withSwapRun<T>(runId: string, fn: () => Promise<T>): Promise<T> {
  return current.run(runId, fn);
}

/** The swap run the code running now acts as, if any. */
export function currentSwapRun(): string | undefined {
  return current.getStore();
}

/** `brain`, or its view bound to the current swap run. An addon without the view leaves the call fenced. */
export function brainForSwapRun<B>(brain: B): B {
  const runId = current.getStore();
  if (runId === undefined) return brain;
  const view = brain as { withSwapRun?(runId: string): B };
  return typeof view.withSwapRun === 'function' ? view.withSwapRun(runId) : brain;
}
