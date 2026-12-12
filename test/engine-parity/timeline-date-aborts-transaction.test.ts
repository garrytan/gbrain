/**
 * BrainEngine parity — a timeline date the database cannot cast fails the transaction like any failed statement (round 23,
 * mu-127).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm through harness.ts, embedded and
 *    served), a timeline write (`addTimelineEntry`, `addTimelineEntriesBatch`) refused for a date that is not a date (`2026-13-01`, `not-a-date`) is a failed statement. A
 *    caller that catches the error finds the transaction aborted: it ends without keeping the entries made before the
 *    refusal, and a later statement of it refuses. A savepoint that threw the refusal rolls back and its parent carries on.
 *    The read members that cast a date (getTimeline, readNewestTimelineEntryId) are left out: Postgres sends them on its read
 *    pool, outside the transaction, so they do not abort it there (PGLite's one connection does).
 *  - Regression: the Rust store checked the date before it opened the statement, so the refusal never aborted the
 *    transaction and a caller that caught it committed rows a SQL engine rolls back.
 *  - Why existing coverage misses it: timeline-add.test.ts asserts the refusal itself
 *    and never the transaction it was made in.
 *  - Seam: typed members only (no executeRaw: D18).
 *
 * Each case reports how each step ended and what is stored afterwards; how the callback's own promise ends is not compared
 * (PGLite resolves an aborted transaction and rolls it back, Postgres rejects it with the first error).
 */
import { describe } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SLUG = 'notes/timeline-date-abort';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
const entry = (date: string, summary: string) => ({ date, summary, source: 'test', detail: '' });
const outcome = async (run: () => Promise<unknown>): Promise<string> => { try { await run(); return 'ok'; } catch { return 'refused'; } };
const stored = async (engine: BrainEngine) => (await engine.getTimeline(SLUG)).map((row) => `${String(row.date).slice(0, 10)} ${row.summary}`).sort();

/** Runs `refused` between two valid entries in one transaction that returns normally. */
async function aroundRefusal(engine: BrainEngine, refused: (tx: BrainEngine) => Promise<unknown>) {
  await engine.putPage(SLUG, note('Timeline date abort'));
  const seen: Record<string, string> = {};
  await engine.transaction(async (tx) => {
    seen.before = await outcome(() => tx.addTimelineEntry(SLUG, entry('2026-01-01', 'before the refusal')));
    seen.refusal = await outcome(() => refused(tx));
    seen.after = await outcome(() => tx.addTimelineEntry(SLUG, entry('2026-01-02', 'after the refusal')));
  }).catch(() => undefined);
  return { seen, stored: await stored(engine) };
}

describe('engine parity: a refused timeline date aborts its transaction', () => {
  for (const date of ['2026-13-01', 'not-a-date']) {
    parityTest(`addTimelineEntry with ${date}`, { methods: ['transaction', 'putPage', 'addTimelineEntry', 'getTimeline'] },
      (engine) => aroundRefusal(engine, (tx) => tx.addTimelineEntry(SLUG, entry(date, 'bad date'))));
  }

  parityTest('addTimelineEntriesBatch with a bad date', { methods: ['transaction', 'putPage', 'addTimelineEntry', 'addTimelineEntriesBatch', 'getTimeline'] },
    (engine) => aroundRefusal(engine, (tx) => tx.addTimelineEntriesBatch([{ slug: SLUG, ...entry('2026-13-01', 'bad batch date') }])));

  parityTest('a refusal thrown out of a savepoint rolls only the savepoint back', { methods: ['transaction', 'putPage', 'addTimelineEntry', 'getTimeline'] }, async (engine) => {
    await engine.putPage(SLUG, note('Timeline date abort'));
    const seen: Record<string, string> = {};
    await engine.transaction(async (tx) => {
      seen.outer = await outcome(() => tx.addTimelineEntry(SLUG, entry('2026-01-01', 'outer before')));
      seen.child = await outcome(() => tx.transaction(async (inner) => {
        await inner.addTimelineEntry(SLUG, entry('2026-01-02', 'inside the savepoint'));
        await inner.addTimelineEntry(SLUG, entry('2026-13-01', 'bad date'));
      }));
      seen.after = await outcome(() => tx.addTimelineEntry(SLUG, entry('2026-01-03', 'outer after')));
    });
    return { seen, stored: await stored(engine) };
  });
});
