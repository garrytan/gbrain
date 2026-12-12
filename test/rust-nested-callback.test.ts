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
import { innermostNestedChild, insideNestedCallback, runInNestedCallback } from '../src/core/rust-engine/nested-callback.ts';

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
