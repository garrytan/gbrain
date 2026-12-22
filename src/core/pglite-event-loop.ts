/**
 * #12377: PGlite runs each statement on the main thread and settles it in a microtask, so a call that awaits statements
 * one after another never returns to the event loop: in `gbrain serve`, no other client is read, no timer fires and
 * /health waits until it ends. A shared engine gives the loop one turn between statements once it has been held for
 * EVENT_LOOP_HOLD_MS. A single long statement still holds the thread for its own duration.
 */
import { engineKey } from './engine-key.ts';

export const EVENT_LOOP_HOLD_MS = 25;

const SHARED = Symbol('gbrain.eventLoopShared');
type Shareable = { [SHARED]?: true };

/** `gbrain serve` only: a CLI command has no second caller to let in. Only PGLite reads the mark. */
export function shareEventLoop(engine: object): void { (engineKey(engine) as Shareable)[SHARED] = true; }

export function sharesEventLoop(owner: object): boolean { return (owner as Shareable)[SHARED] === true; }

/**
 * The wait before one statement of `owner`, or undefined for none. Call it while holding PGlite's transaction mutex: a
 * wait before the mutex would let a later statement overtake a queued one. None while a transaction is open outside the
 * mutex: a request let in here would run, and roll back, inside it. A shared engine keeps none (one a
 * call leaves open is rolled back under the mutex), so this covers one that was already open when the engine was shared.
 */
export function eventLoopTurns(owner: object, inTransaction: () => boolean): () => Promise<void> | undefined {
  let heldSince: number | undefined;
  return () => {
    if (!sharesEventLoop(owner)) return undefined;
    const now = performance.now();
    if (heldSince === undefined) {
      heldSince = now;
      setTimeout(() => { heldSince = undefined; }, 0).unref(); // the loop turned by itself: nothing is being starved
      return undefined;
    }
    if (now - heldSince < EVENT_LOOP_HOLD_MS || inTransaction()) return undefined;
    return new Promise(resolve => setTimeout(() => { heldSince = undefined; resolve(); }, 0));
  };
}
