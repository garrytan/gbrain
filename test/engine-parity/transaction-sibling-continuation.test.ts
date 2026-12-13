/**
 * BrainEngine parity — a nested transaction opened from a continuation of an ended sibling (round 24, B2).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a nested transaction opened from a continuation of a sibling that ended is its own scope: a continuation of its
 *    callback that threw writes nothing through the enclosing handle, whether the sibling it was opened from was kept or
 *    rolled back (a sibling opened from a rolled-back one is refused). The control case keeps its work: a continuation of a
 *    callback that ended normally still writes into the parent.
 *  - Regression: a call through the enclosing handle from a continuation of a callback that threw was let through when an
 *    ended, kept sibling sat between them on the call's chain (embedded and served), where PGLite and Postgres refuse it.
 *  - Why existing coverage misses it: nested-transaction-handles.test.ts runs a single nested callback, never one opened from
 *    a sibling's continuation.
 *  - Seam: typed members only (no executeRaw: D18).
 */
import { describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const pause = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The outcome of one call: 'ok' or 'refused' (the refusal's text differs by engine). */
const outcome = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); return 'ok'; } catch { return 'refused'; } };

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe('engine parity: a nested transaction opened from a continuation of an ended sibling (B2)', () => {
  /**
   * The first nested transaction ends (kept, or rolled back); a continuation of its callback opens a second one, and a
   * continuation of the second one's callback, which threw, writes through the enclosing handle.
   */
  async function lateFromSibling(engine: BrainEngine, firstThrows: boolean, secondThrows: boolean) {
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      const openSecond = gate();
      const late = gate();
      let second!: Promise<string>;
      let continuation!: Promise<string>;
      seen.first = await outcome(() => tx.transaction(async () => {
        second = openSecond.wait.then(() => outcome(() => tx.transaction(async () => {
          continuation = late.wait.then(() => outcome(() => tx.setConfig('audit.late-sibling', 'yes')));
          if (secondThrows) throw new Error('drop the second nested transaction');
        })));
        if (firstThrows) throw new Error('drop the first nested transaction');
      }));
      await pause();
      openSecond.open();
      seen.second = await second;
      await pause();
      late.open();
      seen.late = await continuation;
    });
    return { seen, late: await engine.getConfig('audit.late-sibling') };
  }

  parityTest('first kept, second rolled back: a late write through the parent from the second one\'s continuation writes nothing', {
    methods: ['transaction', 'setConfig', 'getConfig'],
  }, (engine) => lateFromSibling(engine, false, true));

  // A nested transaction opened from a continuation of a callback that threw is refused (the scope it would open in rolled
  // back), so no late write is ever made: the case compares that refusal and that nothing was stored.
  parityTest('first rolled back: a second one opened from its continuation is refused and nothing is written', {
    methods: ['transaction', 'getConfig'],
  }, (engine) => lateFromSibling(engine, true, true));

  parityTest('first kept, second kept: a late write through the parent from the second one\'s continuation still lands', {
    methods: ['transaction', 'setConfig', 'getConfig'],
  }, (engine) => lateFromSibling(engine, false, false));
});
