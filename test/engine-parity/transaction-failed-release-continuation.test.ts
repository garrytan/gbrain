/**
 * BrainEngine parity — a nested transaction whose savepoint could not be released writes nothing later (round 24, B1).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a nested transaction whose callback caught a refused statement (a bad `plan_cache_mode` value, a bad timeline
 *    date) finds its savepoint aborted: it cannot be released, so it rolled back, and a call a continuation of its callback
 *    makes later through the enclosing handle writes nothing into the open parent.
 *  - Regression: the served client marked a nested scope ended but not rolled back before it sent the release, so a release the
 *    server refused left the scope looking kept and the late write committed into the parent (served and config routes only).
 *  - Why existing coverage misses it: nested-transaction-handles.test.ts runs the continuation of a callback that threw, never
 *    one whose release failed.
 *  - Seam: typed members only (no executeRaw: D18).
 */
import { describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const PLANNER = 'plan_cache_mode';
const SLUG = 'notes/failed-release-continuation';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
const entry = (date: string, summary: string) => ({ date, summary, source: 'test', detail: '' });
const pause = (ms = 25) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** The outcome of one call: 'ok' or 'refused' (the refusal's text differs by engine). */
const outcome = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); return 'ok'; } catch { return 'refused'; } };

/** A promise and the function that settles it. */
function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe('engine parity: a continuation of a nested callback whose savepoint could not be released (B1)', () => {
  /** `fail` makes the refused statement inside the nested callback; the callback then returns, so its savepoint is released. */
  async function lateAfterFailedRelease(engine: BrainEngine, fail: (inner: BrainEngine) => Promise<unknown>) {
    await engine.putPage(SLUG, note('Failed release continuation'));
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      const release = gate();
      let continuation!: Promise<string>;
      seen.child = await outcome(() => tx.transaction(async (inner) => {
        seen.refusal = await outcome(() => fail(inner));
        continuation = release.wait.then(() => outcome(() => tx.setConfig('audit.late-release', 'yes')));
      }));
      await pause();
      release.open();
      seen.late = await continuation;
    }).catch(() => undefined);
    return { seen, late: await engine.getConfig('audit.late-release') };
  }

  parityTest('a refused setting caught inside the nested callback: a late write through the parent writes nothing', {
    methods: ['transaction', 'applyTransactionSettings', 'setConfig', 'getConfig', 'putPage'],
  }, (engine) => lateAfterFailedRelease(engine, (inner) => inner.applyTransactionSettings([PLANNER], ['bogus_mode'])));

  parityTest('a refused timeline date caught inside the nested callback: a late write through the parent writes nothing', {
    methods: ['transaction', 'addTimelineEntry', 'setConfig', 'getConfig', 'putPage'],
  }, (engine) => lateAfterFailedRelease(engine, (inner) => inner.addTimelineEntry(SLUG, entry('2026-13-01', 'bad date'))));
});

