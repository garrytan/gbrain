/**
 * C1 carry parity: the page trust reads that `gbrain extract` timeline projection and get_page reach, on every arm
 * (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts): the stored tier of each
 * named page, the live check timeline projection holds through its insert, and whether a purge hid a page until it
 * is derived again.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: timeline projection stamps rows with their page's tier and refuses a missing page with
 *    PageMissingError; `pageAwaitsRederive` (get_page's needs_rederive check) is false for a live page and for a missing
 *    id; test/known-as-of-rederive-hiding-11212.test.ts drives the hidden case through get_page. Each answer is the same on every arm, with a positive case and a control.
 *  - Regression: timeline-projection.ts and get-page-projection.ts read these through `executeRaw`, which the Rust
 *    engine refuses, so a timeline extract and every get_page on a Rust brain stopped with a typed
 *    `engine_capability_missing`.
 *  - Why existing coverage misses it: the trust-tier parity files call the members directly on PGLite and Postgres;
 *    no test drove the two callers through a Rust arm.
 *  - Seam: none. Real engines, typed members. get_page itself is not driven here: on Rust its trust load still
 *    catches the `readPageTrustRows` refusal, which the harness counts as a failure until that read is served.
 *
 * Strict: a typed `engine_capability_missing` anywhere in a case is a failure, and the completion check below proves
 * every selected arm reached every member (transactions included).
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { addProjectedPageTimeline, addProjectedTimelineBatch } from '../../src/core/trust/timeline-projection.ts';
import { rustArmRequested } from './rust-arm.ts';
import { PageMissingError } from '../../src/core/engine-errors.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listPageTrustTiersByKey', 'lockLivePagesByKey', 'pageAwaitsRederive'] as const;

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure (transactions included). */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${prop}: typed refusal is a parity failure`);
          throw error;
        });
      };
    },
  });
  return wrap(engine);
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const note = (title: string, body: string) => ({ type: 'note' as const, title, compiled_truth: body, timeline: '' });
const rowsOf = async (e: BrainEngine, slug: string) =>
  (await e.getTimeline(slug)).map(r => ({ date: ((r.date as unknown) instanceof Date ? (r.date as unknown as Date).toISOString() : String(r.date)).slice(0, 10), summary: r.summary, source: r.source })).sort((a, b) => a.summary.localeCompare(b.summary));

describe('C1 carry: page trust reads', () => {
  parityTest('timeline projection stores a live page\'s rows and refuses a missing page', {
    methods: ['listPageTrustTiersByKey', 'lockLivePagesByKey', 'addTimelineEntriesBatch', 'putPage', 'getTimeline', 'softDeletePage'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await e.putPage('notes/harbor', note('Harbor', 'The harbor page.'));
    await e.putPage('notes/gone', note('Gone', 'A page deleted below.'));
    await e.softDeletePage('notes/gone');
    const page = await addProjectedPageTimeline(e, 'default', [
      { slug: 'notes/harbor', date: '2026-03-01', source: 'cal', summary: 'Harbor survey', detail: '' },
      { slug: 'notes/harbor', date: '2026-04-01', source: 'note', summary: 'Harbor reopens', detail: 'spring' },
    ]);
    const plain = await addProjectedTimelineBatch(e, [{ slug: 'notes/harbor', source_id: 'default', date: '2026-05-01', source: 'cal', summary: 'Harbor fair', detail: '' }]);
    const refusal = async (slug: string) => {
      try {
        await addProjectedTimelineBatch(e, [{ slug, source_id: 'default', date: '2026-06-01', source: 'cal', summary: 'Never stored', detail: '' }], { requirePages: true });
        return 'stored';
      } catch (error) {
        if (!(error instanceof PageMissingError)) throw error;
        return { operation: error.operation, slug: error.slug, sourceId: error.sourceId };
      }
    };
    const answers = {
      page,
      plain,
      rows: await rowsOf(e, 'notes/harbor'),
      deleted: await refusal('notes/gone'),
      missing: await refusal('notes/no-such-page'),
    };
    expect(answers).toEqual({
      page: { created: 2 },
      plain: 1,
      rows: [
        { date: '2026-05-01', summary: 'Harbor fair', source: 'cal' },
        { date: '2026-04-01', summary: 'Harbor reopens', source: 'note' },
        { date: '2026-03-01', summary: 'Harbor survey', source: 'cal' },
      ],
      deleted: { operation: 'addTimelineEntry', slug: 'notes/gone', sourceId: 'default' },
      missing: { operation: 'addTimelineEntry', slug: 'notes/no-such-page', sourceId: 'default' },
    });
    return answers;
  });

  parityTest('pageAwaitsRederive is false for a live page and for a missing id', {
    methods: ['pageAwaitsRederive', 'putPage', 'getPage'],
  }, async (raw, backend) => {
    const e = strict(raw, backend);
    await e.putPage('notes/harbor', note('Harbor', 'The harbor page.'));
    const page = (await e.getPage('notes/harbor'))!;
    const answers = {
      live: await e.pageAwaitsRederive(Number(page.id)),
      missing: await e.pageAwaitsRederive(Number(page.id) + 1_000_000),
    };
    expect(answers).toEqual({ live: false, missing: false });
    return answers;
  });
});

// Both cases are served by the Rust store: a typed refusal fails here, not only a missing member.
test('the Rust arm compares every case of this file, refusing none', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-trust-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
