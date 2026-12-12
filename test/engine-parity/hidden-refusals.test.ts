/**
 * BrainEngine parity: two reads a fail-soft caller used to run through `executeRaw` inside a catch, so a Rust brain
 * took the fallback while its answer could still look whole: `readPageReferenceDate` (the entity page's date) and
 * `matchHeadStems` (which query terms each name head matches after stemming).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1)
 *    `readPageReferenceDate` answers a live page's `COALESCE(effective_date, updated_at)` as UTC microsecond text and
 *    null for a missing or soft-deleted page; `matchHeadStems` names the terms each head matches by stem.
 *  - Regression: a caller that swallows a refusal returns null or an empty map while every arm still answers, so the
 *    Rust arm must compare every case here: a refusal is the regression.
 *  - Why existing coverage misses it: the census compares a fixture with no dated mentions and no correction cue.
 *  - Seam: none. Pages are written with `putPage`.
 */
import { describe, expect, test } from 'bun:test';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const ISO_US = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const page = (title: string, effective?: string) => ({
  type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter: {},
  ...(effective ? { effective_date: new Date(effective), effective_date_source: 'date' as const } : {}),
});
describe('engine parity: reads a fail-soft caller used to run as raw SQL', () => {
  parityTest('readPageReferenceDate answers the effective date, else the update time, and null for a gone or missing page', {
    methods: ['putPage', 'getPage', 'softDeletePage', 'readPageReferenceDate'],
  }, async (engine) => {
    await engine.putPage('people/alice-example', page('Alice Example', '2026-01-02T03:04:05.123Z'));
    await engine.putPage('notes/undated', page('Undated'));
    await engine.putPage('notes/gone', page('Gone', '2026-02-01T00:00:00Z'));
    await engine.softDeletePage('notes/gone');
    const undated = await engine.readPageReferenceDate(SRC, 'notes/undated');
    const updated = (await engine.getPage('notes/undated'))!.updated_at;
    const answer = {
      dated: await engine.readPageReferenceDate(SRC, 'people/alice-example'),
      undated: { shape: ISO_US.test(String(undated)), isUpdateTime: String(undated).slice(0, 23) === new Date(updated).toISOString().slice(0, 23) },
      gone: await engine.readPageReferenceDate(SRC, 'notes/gone'),
      missing: await engine.readPageReferenceDate(SRC, 'notes/never-written'),
      otherSource: await engine.readPageReferenceDate('elsewhere', 'people/alice-example'),
    };
    expect(answer).toEqual({ dated: '2026-01-02T03:04:05.123000Z', undated: { shape: true, isUpdateTime: true }, gone: null, missing: null, otherSource: null });
    return answer;
  });

  parityTest('matchHeadStems names the query terms each head matches by stem; a stopword term matches nothing', {
    methods: ['matchHeadStems'],
  }, async (engine) => {
    const rows = await engine.matchHeadStems(['widget', 'running', 'acme', 'widgets'], ['widgets', 'runs', 'zebra', 'the']);
    const none = await engine.matchHeadStems([], ['widgets']);
    expect(rows).toEqual([{ h: 'widget', i: [1] }, { h: 'running', i: [2] }, { h: 'acme', i: [] }, { h: 'widgets', i: [1] }]);
    expect(none).toEqual([]);
    return { rows, none };
  });
});

// A plain parity case passes on a typed refusal, so the Rust arm must compare every case here: a refusal is the regression.
test('the Rust arm compares every hidden-refusals case, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/hidden-refusals.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
