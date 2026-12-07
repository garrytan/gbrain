/**
 * A rerun of an optimistic transaction queues for the keys its earlier runs lost on. The store's write-conflict keys
 * (hex) were already kept; a single-flight wait-die refusal names a page key instead
 * (`write conflict on single-flight key <source>/<slug>: an older transaction holds it ...`), and a rerun that did not
 * keep it was refused again at once, every time, until its retries ran out (`transaction_contention`).
 * These pin that the page key is kept, from the error or a cause under it, and that nothing else is.
 */
import { describe, expect, test } from 'bun:test';
import { newTransactionRerun, noteLostConflict } from '../src/core/rust-engine/optimistic-transaction.ts';

const conflict = (message: string, cause?: unknown) => Object.assign(new Error(message, cause === undefined ? {} : { cause }), { code: 'write_conflict' });
const FLIGHT = 'write conflict on single-flight key default/notes/operating-models: an older transaction holds it and this one '
  + 'already holds other keys, so it runs again instead of waiting';

describe('a lost run keeps the page key a single-flight refusal names', () => {
  test('the page key of a wait-die refusal is kept for the rerun', () => {
    const rerun = newTransactionRerun();
    expect(noteLostConflict(rerun, conflict(FLIGHT))).toBe(true);
    expect([...rerun.pages.values()]).toEqual([{ source_id: 'default', slug: 'notes/operating-models' }]);
    expect(rerun.keys.size).toBe(0);
  });

  test('a refusal a member wrapped is read from its cause', () => {
    const rerun = newTransactionRerun();
    noteLostConflict(rerun, conflict('putPage failed', new Error(FLIGHT)));
    expect([...rerun.pages.keys()]).toEqual(['default/notes/operating-models']);
  });

  test('a slug with a colon keeps its whole slug, and the same key twice is kept once', () => {
    const rerun = newTransactionRerun();
    const message = 'write conflict on single-flight key src-a/people/alice-example:v2: an older transaction holds it and this one already holds other keys';
    noteLostConflict(rerun, conflict(message));
    noteLostConflict(rerun, conflict(message));
    expect([...rerun.pages.values()]).toEqual([{ source_id: 'src-a', slug: 'people/alice-example:v2' }]);
  });

  test('a store write-conflict key is kept as before, with no page key', () => {
    const rerun = newTransactionRerun();
    noteLostConflict(rerun, conflict('write conflict on key 00ab12'));
    expect([...rerun.keys]).toEqual(['00ab12']);
    expect(rerun.pages.size).toBe(0);
  });

  test('an error that is not a conflict keeps nothing', () => {
    const rerun = newTransactionRerun();
    expect(noteLostConflict(rerun, new Error(FLIGHT))).toBe(false);
    expect(rerun.pages.size).toBe(0);
  });
});
