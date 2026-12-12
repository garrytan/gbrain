/**
 * BrainEngine parity — a page lock belongs to the transaction level that took it.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts), a page
 *    lock taken through an enclosing transaction's handle while a nested transaction is open is refused
 *    (`NestedTransactionUnsafeError`), because it would run inside the nested transaction and count for the enclosing one;
 *    a lock taken through a handle's own level is held for that level, and the level that took it can ask for it again.
 *  - Regression: the Rust engine accepted the enclosing handle's lock from inside the nested callback, and its store
 *    attached the lock to the nested savepoint, so the nested rollback released a lock the enclosing transaction's
 *    held-key set still claimed.
 *  - Why existing coverage misses it: every lockPageKeys caller takes its locks through the handle of the level it runs in.
 *  - Seam: typed members only (no executeRaw: D18).
 */
import { describe } from 'bun:test';
import { assertHeldPageKeys } from '../../src/core/page-state/guards.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const key = (slug: string) => ({ sourceId: 'default', slug });
const pause = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function outcome(run: () => Promise<unknown>): Promise<string> {
  try { await run(); return 'ok'; } catch (error) { return error instanceof Error ? error.name : String(error); }
}
const held = (engine: object, slug: string): boolean => { try { assertHeldPageKeys(engine, [key(slug)]); return true; } catch { return false; } };

describe('engine parity: page locks and nested transactions', () => {
  parityTest('a lock taken through the enclosing handle from inside a nested callback is refused', {
    methods: ['transaction', 'lockPageKeys'],
  }, async (engine) => engine.transaction(async (tx) => {
    const seen: Record<string, unknown> = {};
    seen.child = await outcome(() => tx.transaction(async () => {
      seen.through = await outcome(() => tx.lockPageKeys([key('notes/lock-through')]));
    }));
    seen.heldAfter = held(tx, 'notes/lock-through');
    return seen;
  }));

  parityTest('a lock the enclosing flow asks for while a nested transaction is open', {
    methods: ['transaction', 'lockPageKeys'],
  }, async (engine) => engine.transaction(async (tx) => {
    const seen: Record<string, unknown> = {};
    const child = outcome(() => tx.transaction(async () => { await pause(60); throw new Error('drop the savepoint'); }));
    await pause(20);
    seen.flow = await outcome(() => tx.lockPageKeys([key('notes/lock-flow')]));
    seen.child = await child;
    seen.heldAfter = held(tx, 'notes/lock-flow');
    // The Rust arm's store keeps its own list of the locks the open transaction holds: it must say the same.
    const brain = (tx as { _txScope?: { brain: { holdPageKeys(keys: unknown[], hinted: boolean): Promise<unknown> } } })._txScope?.brain;
    const native = brain ? await brain.holdPageKeys([], false) as string[][] : null;
    seen.storeHolds = native ? native.some(([source, slug]) => source === 'default' && slug === 'notes/lock-flow') : held(tx, 'notes/lock-flow');
    return seen;
  }));

  parityTest('a lock taken through the nested handle ends with the nested rollback and is held by the enclosing level once asked for again', {
    methods: ['transaction', 'lockPageKeys'],
  }, async (engine) => engine.transaction(async (tx) => {
    const seen: Record<string, unknown> = {};
    seen.child = await outcome(() => tx.transaction(async (inner) => {
      await inner.lockPageKeys([key('notes/lock-own')]);
      seen.innerHeld = held(inner, 'notes/lock-own');
      throw new Error('drop the savepoint');
    }));
    seen.parentHeldAfter = held(tx, 'notes/lock-own');
    seen.again = await outcome(() => tx.lockPageKeys([key('notes/lock-own')]));
    seen.parentHeldAgain = held(tx, 'notes/lock-own');
    return seen;
  }));
});
