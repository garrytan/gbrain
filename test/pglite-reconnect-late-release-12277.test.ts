/**
 * #12277: when a PGLite reconnect times out waiting for the old datastore to close, the lock is released later, once
 * the close settles (`state.pendingRelease`). Only `disconnect()` awaited that promise, so a release that rejected
 * with no disconnect after it was an unhandled rejection, which gbrain's process handler turns into exit 1. The
 * timeout is the caller's only error; the late release stays best effort, offered once, and the pending reference
 * clears either way.
 */
import { expect, test } from 'bun:test';
import { PgliteClosingError, pgliteReconnectState, runPgliteReconnectRetainingLock } from '../src/core/pglite-lifecycle.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

for (const release of ['rejects', 'resolves'] as const) {
  test(`a late lock release that ${release} after the caller handled the timeout leaves nothing unhandled`, async () => {
    const engine = {};
    const close = deferred<string>();
    const released: string[] = [];
    let connected = false;
    const run = runPgliteReconnectRetainingLock(engine, {
      closeRetainingLock: () => close.promise,
      connectWithHeldLock: async () => { connected = true; },
      releaseLock: async (lock) => { released.push(lock); if (release === 'rejects') throw new Error('lock file could not be removed'); },
      isPoisoned: () => false,
      timeoutMs: 1,
      onTimeout: () => undefined,
    });
    await expect(run).rejects.toBeInstanceOf(PgliteClosingError);
    const state = pgliteReconnectState(engine);
    const pending = state.pendingRelease;
    expect(pending).not.toBeNull();

    close.resolve('lock-1');
    // On master this rejected with the release error, and with no disconnect after it nothing observed it.
    await expect(pending!).resolves.toBeUndefined();
    expect(released).toEqual(['lock-1']);
    expect(state.pendingRelease).toBeNull();
    expect(connected).toBe(false);
  });
}
