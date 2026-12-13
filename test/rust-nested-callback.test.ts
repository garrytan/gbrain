/**
 * Which nested transaction a call through an enclosing handle belongs to (src/core/rust-engine/nested-callback.ts).
 *
 * 1. Protects (carbon round 7 K4): `innermostNestedChild(parent)` answers the innermost nested transaction opened on
 *    `parent`'s own chain (parent, its nested child, that child's nested child ...), never a nested transaction of
 *    another engine or another transaction whose callback happens to run inside it.
 * 2. Fails on: answering the newest entry of the whole stack (`store[0].child`) whenever any entry names `parent`: a call
 *    through engine B's enclosing handle made from inside engine A's nested callback (itself inside B's nested callback)
 *    was sent to A's nested transaction (served: refused, "not open on this connection"; in process: counted on A's clone).
 * 3. Existing coverage: none; the served and in-process callers are covered through one engine only.
 * 4. Seam: none (opaque parents and children); the served two-engine case is in rust-served-txn-retry.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { innermostNestedChild, insideNestedCallback, refusedNestedCall, runInNestedCallback, type NestedScope } from '../src/core/rust-engine/nested-callback.ts';

const A = { name: 'engine A transaction' };
const B = { name: 'engine B transaction' };

describe('innermostNestedChild', () => {
  test('answers the nested transaction of its own chain when another engine\'s nested callback runs inside it', async () => {
    const seen = await runInNestedCallback(B, () => runInNestedCallback(A, async () =>
      ({ b: innermostNestedChild(B), a: innermostNestedChild(A), insideB: insideNestedCallback(B) }), 'A1'), 'B1');
    expect(seen).toEqual({ b: 'B1', a: 'A1', insideB: true });
  });

  test('follows its own chain two levels deep past another engine\'s entry between them', async () => {
    const seen = await runInNestedCallback(B, () => runInNestedCallback(A, () => runInNestedCallback('B1', async () =>
      ({ b: innermostNestedChild(B), b1: innermostNestedChild('B1'), a: innermostNestedChild(A) }), 'B2'), 'A1'), 'B1');
    expect(seen).toEqual({ b: 'B2', b1: 'B2', a: 'A1' });
  });

  test('answers nothing outside its own nested callbacks, and for a nested entry whose child is not known', async () => {
    const seen = await runInNestedCallback(A, async () => ({ b: innermostNestedChild(B), a: innermostNestedChild(A) }), 'A1');
    const unknown = await runInNestedCallback(B, async () => innermostNestedChild(B));
    expect({ seen, unknown, outside: innermostNestedChild(A) }).toEqual({ seen: { b: undefined, a: 'A1' }, unknown: undefined, outside: undefined });
  });
});

/**
 * Round 24 B2. Protects: a call through an enclosing handle from a continuation of a nested callback that rolled back is
 * refused (page-state/transactions.ts `routeOf`), also when a sibling that ended and was kept sits between them on the
 * call's chain (the rolled-back callback was opened from that sibling's continuation). Fails on: `refusedNestedCall` moving
 * onto the child of an ended, kept scope, so the rolled-back scope's entry (its parent is the enclosing handle) never
 * matches and the late write is let through. Existing coverage: engine-parity/transaction-ended-scope-continuations.test.ts
 * (the same chain through both Rust arms).
 */
describe('refusedNestedCall', () => {
  const P = { name: 'enclosing transaction' };
  const scope = (ended: boolean, rolledBack: boolean): NestedScope => ({ ended, rolledBack });

  test('refuses a late call from a rolled-back callback opened from the continuation of an ended, kept sibling', async () => {
    const first = scope(true, false);
    const second = scope(true, true);
    const refused = await runInNestedCallback(P, () => runInNestedCallback(P, async () => refusedNestedCall(P), 'second', second), 'first', first);
    expect(refused?.message).toBe('The nested transaction this statement was sent from rolled back.');
  });

  test('refuses it also from a callback nested inside the rolled-back one', async () => {
    const first = scope(true, false);
    const second = scope(true, true);
    const refused = await runInNestedCallback(P, () => runInNestedCallback(P, () => runInNestedCallback('second', async () => refusedNestedCall(P), 'inner'), 'second', second), 'first', first);
    expect(refused?.message).toBe('The nested transaction this statement was sent from rolled back.');
  });

  test('lets a call through when every scope between is kept (an ended callback\'s continuation belongs to the enclosing handle)', async () => {
    const first = scope(true, false);
    const second = scope(true, false);
    expect(await runInNestedCallback(P, () => runInNestedCallback(P, async () => refusedNestedCall(P), 'second', second), 'first', first)).toBeUndefined();
  });

  test('still follows a running callback onto its child: a rolled-back callback nested in a running one refuses', async () => {
    const outer = scope(false, false);
    const inner = scope(true, true);
    const refused = await runInNestedCallback(P, () => runInNestedCallback('outer', async () => refusedNestedCall('outer'), 'inner', inner), 'outer', outer);
    expect(refused?.message).toBe('The nested transaction this statement was sent from rolled back.');
  });
});
