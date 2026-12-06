/**
 * BrainEngine parity: the contradiction-probe run history as a remote caller's operations reach it, over the served wire
 * (loadContradictionsTrend).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) loadContradictionsTrend,
 *    called by a remote caller with no identity and by the remote member alice-example, answers what PGLite answers in
 *    process for the same caller: the runs of the last 1, 7, 30 and 365 days newest first with their parsed JSON, an empty
 *    window (days 0) and a brain with no run at all. The doctor and the insights operation pass 7 and 30; the trend
 *    command passes the days its user names.
 *  - Regression: a served answer that differs from the in-process one (a run dropped or reordered, a JSON column returned as
 *    text, a number changed) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: takes.test.ts calls loadContradictionsTrend on the arm's own engine, and no served case
 *    calls it with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Runs are written with writeContradictionsRun; the reads run inside withRemoteCaller. The run history belongs to
 *    the brain, not to a page, so the open / private / readers split does not apply: both remote callers read the same rows.
 *    Run times (ran_at) are the database's clock and differ per arm, so answers leave them out and check only that they are
 *    ISO strings; the case waits until the clock is past the newest run so newest-first order and the empty window never
 *    depend on how fast the calls ran.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const runRow = (id: string, over: Record<string, unknown> = {}) => ({
  run_id: id, judge_model: 'judge-m1', prompt_version: 'v1', queries_evaluated: 20, queries_with_contradiction: 4,
  total_contradictions_flagged: 6, wilson_ci_lower: 0.08, wilson_ci_upper: 0.42, judge_errors_total: 1, cost_usd_total: 0.37,
  duration_ms: 1234, source_tier_breakdown: { curated: 3, bulk: 1 }, report_json: { notes: ['a', 'b'], nested: { ok: true } }, ...over,
});
type Run = ReturnType<typeof runRow>;

parityTest('a remote caller reads the contradiction run history of a window, an empty window and an empty brain as the in-process read does', {
  methods: ['writeContradictionsRun', 'loadContradictionsTrend'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const view = (rows: Awaited<ReturnType<BrainEngine['loadContradictionsTrend']>>) => rows.map(({ ran_at, ...rest }) => {
    expect(Number.isFinite(Date.parse(ran_at))).toBe(true);
    return rest;
  });
  // The run history is empty before any run is written.
  const before = { world: await asWorld(() => engine.loadContradictionsTrend(7)), alice: await asAlice(() => engine.loadContradictionsTrend(30)) };
  expect(before).toEqual({ world: [], alice: [] });
  const waitPastNewestRun = async () => {
    const newest = Date.parse((await engine.loadContradictionsTrend(7))[0]!.ran_at);
    expect(Number.isFinite(newest)).toBe(true);
    while (Date.now() <= newest) await new Promise(r => setTimeout(r, 1));
  };
  await engine.writeContradictionsRun(runRow('run-a') as Run);
  await waitPastNewestRun();
  await engine.writeContradictionsRun(runRow('run-b', { queries_evaluated: 30, cost_usd_total: 1.5, report_json: {} }) as Run);
  await waitPastNewestRun();
  await engine.writeContradictionsRun(runRow('run-c', { judge_model: 'judge-m2', source_tier_breakdown: {}, report_json: { pages: ['people/jane-doe'], score: [1, 2.5] } }) as Run);
  await waitPastNewestRun();
  const read = async (as: As) => ({
    week: view(await as(() => engine.loadContradictionsTrend(7))),
    month: view(await as(() => engine.loadContradictionsTrend(30))),
    year: view(await as(() => engine.loadContradictionsTrend(365))),
    one: view(await as(() => engine.loadContradictionsTrend(1))),
    none: view(await as(() => engine.loadContradictionsTrend(0))),
  });
  const answer = { before, world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.week.map(r => r.run_id)).toEqual(['run-c', 'run-b', 'run-a']);
  expect(answer.world.none).toEqual([]);
  expect(answer.alice.month).toEqual(answer.world.month);
  return answer;
});
