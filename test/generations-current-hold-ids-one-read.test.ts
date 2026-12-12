/**
 * P8-G2-4: `currentHoldIds` (the hold ids of `kind` that `heldForInput` still matches, which the atom backlog leaves
 * out) answers from ONE statement over the held rows, as master does. Part 8 had split it into a source list, a held
 * list and one held-row read per row, so a hold released or recorded between those reads dropped out of the answer or
 * never showed, and the held list lacked the item-set hash the match needs.
 *
 * 1. Protects: the hold ids the atom backlog skips come from one consistent read of the held rows.
 * 2. Fails when: `currentHoldIds` reads the sources, the held rows and each input's rows in separate engine calls, so
 *    a hold released between them (a concurrent activation) is missing from the answer.
 * 3. Existing coverage: test/engine-parity/generation-ledger-members.test.ts covers the per-input read, not this
 *    caller; nothing ran the split reads against a concurrent change.
 * 4. Real seam: a Proxy over a PGLite brain runs the concurrent activation right after the first of the split reads
 *    (a member the one-statement read never calls), so the one-statement read cannot be hit by it.
 * PGLite (the Proxy hook is the point; the member's own PGLite, Postgres and Rust answers are in
 * test/engine-parity/generation-ledger-members.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { readGenerationsConfig } from '../src/core/generations/config.ts';
import { currentHoldIds, heldForInput, recordHeld } from '../src/core/generations/publish.ts';

const KIND = 'hold_one_read';
const keyOf = (ownerKey: string) => ({ kind: KIND, sourceId: 'default', ownerKey });

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
});

afterAll(async () => { await engine.disconnect(); });

async function hold(ownerKey: string, pin: string, reason: 'no_proof' | 'tie' = 'no_proof'): Promise<string> {
  const key = keyOf(ownerKey);
  const config = await readGenerationsConfig(engine);
  const outcome = await engine.transaction(tx => recordHeld(tx, key, config,
    { key, items: [{ key: `${ownerKey}-item`, content: 'c', identityHash: `id-${ownerKey}` }], input: { pin, size: 1 } } as never, `set-${ownerKey}`, reason, {}));
  return (outcome as { holdId: string }).holdId;
}

/** The brain with `onRead` run once, right after the first call of any member in `after` returns. */
function withConcurrentChange(base: BrainEngine, after: ReadonlySet<string>, onRead: () => Promise<void>): { engine: BrainEngine; reads: string[] } {
  const reads: string[] = [];
  let done = false;
  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return async (...args: unknown[]) => {
        reads.push(prop);
        const result = await (value as (...a: unknown[]) => unknown).apply(target, args);
        if (after.has(prop) && !done) { done = true; await onRead(); }
        return result;
      };
    },
  });
  return { engine: proxy, reads };
}

describe('P8-G2-4 currentHoldIds reads the held rows in one statement', () => {
  test('a hold released after the held rows were listed is still answered by the read that saw it', async () => {
    const stays = await hold('input:stays', 'pin-stays');
    const released = await hold('input:released', 'pin-released');
    expect(await heldForInput(engine, keyOf('input:released'), 'pin-released')).toBe(true);
    // A concurrent activation deletes the held row of `input:released` right after the first split read returns.
    const { engine: racing } = withConcurrentChange(engine, new Set(['listSourceIds', 'listHeldGenerationRows']), async () => {
      await engine.executeRaw(`DELETE FROM derived_generations WHERE kind=$1 AND owner_key='input:released'`, [KIND]);
    });
    const ids = await currentHoldIds(racing, KIND);
    // One statement sees both rows as of the same instant; a read split over several calls loses `released`.
    expect([...ids].sort()).toEqual([released, stays].sort());
  });

  test('the answer is one engine read of the held rows, not the source list plus a read per input', async () => {
    await hold('input:one', 'pin-one');
    const { engine: spy, reads } = withConcurrentChange(engine, new Set(), async () => {});
    await currentHoldIds(spy, KIND);
    const splitReads = reads.filter(name => ['listSourceIds', 'listHeldGenerationRows', 'heldGenerationRowsForInput'].includes(name));
    expect(splitReads).toEqual([]);
  });
});
