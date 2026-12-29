/**
 * Two read paths show each take's newest cached grade: the forecast journal (`gbrain takes journal`,
 * readForecastJournal) and `gbrain takes grades` (runTakes). When two or more grades of one take share the newest
 * `graded_at`, both must show one fixed grade: the first primary key (prompt_version, judge_model_id,
 * evidence_signature) in byte (COLLATE "C") order, whatever the insertion order and whatever the database's default
 * collation. That is the order the Rust store already keeps for a tie.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects the journal's `grade` field and the `takes grades` rows: the same brain shows the same verdict for a
 *    take on every run and engine, and the `takes grades` filters apply after that one grade is picked.
 * 2. Fails when a tie is broken by insertion order or physical row order, by the database collation ('ev-B' and
 *    'B-v1' sort first in bytes, last in en-US), or by any key other than the primary key ascending. Each path runs
 *    with the expected winner inserted last and inserted first.
 * 3. test/forecast-journal.test.ts and test/takes-grades-cli.test.ts give every grade of a take a different
 *    `graded_at`, so they never tie.
 * 4. No new seam: master has no typed grade write, so the cases seed take_grade_cache with a plain INSERT.
 *
 * Arms: PGLite, Postgres with DATABASE_URL (run it once on an ICU en-US default cluster), and the Rust arm with
 * GBRAIN_TEST_RUST_ARM=1. Both paths read through executeRaw, which the Rust engine refuses (no SQL dialect), so
 * every case declares `requires: 'raw_sql'` and the Rust arm must stop on that typed refusal.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readForecastJournal } from '../../src/core/forecast-journal.ts';
import { runTakes } from '../../src/commands/takes.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const AS_OF = new Date('2026-10-16T00:00:00Z');
const TIED = '2026-06-01T12:00:00.000Z';
const OLDER = '2026-05-01T12:00:00.000Z';

type Verdict = 'correct' | 'incorrect' | 'partial' | 'unresolvable';
interface Grade { prompt: string; judge: string; evidence: string; verdict: Verdict; confidence: number; at: string }
const g = (prompt: string, judge: string, evidence: string, verdict: Verdict, confidence: number, at = TIED): Grade =>
  ({ prompt, judge, evidence, verdict, confidence, at });

/** One take per case: its expected winner and the grades that lose to it. */
const CASES: Array<{ claim: string; winner: Grade; losers: Grade[] }> = [
  // Tie broken by evidence_signature; an older row with a smaller key must not win, and the losing 'partial' row
  // must not surface under `takes grades --verdict partial`.
  { claim: 'ties differ in evidence_signature', winner: g('p1', 'judge', 'sig-a', 'correct', 0.75),
    losers: [g('p1', 'judge', 'sig-c', 'incorrect', 0.25), g('p1', 'judge', 'sig-b', 'partial', 0.5), g('p1', 'judge', 'sig-0', 'unresolvable', 0.125, OLDER)] },
  // Tie broken by judge_model_id before evidence_signature.
  { claim: 'ties differ in judge_model_id', winner: g('p1', 'judge-m', 'z', 'unresolvable', 0.625),
    losers: [g('p1', 'judge-z', 'a', 'incorrect', 0.25)] },
  // Tie broken by prompt_version first, in byte order: 'B-v1' sorts before 'a-v1' in bytes, after it in en-US.
  { claim: 'ties differ in prompt_version', winner: g('B-v1', 'judge', 's', 'partial', 0.875),
    losers: [g('a-v1', 'judge', 's', 'incorrect', 0.0625)] },
  // The case-sensitive pair: byte order puts 'ev-B' first, en-US puts 'ev-a' first.
  { claim: 'ties differ only in letter case', winner: g('v1', 'judge-a', 'ev-B', 'partial', 0.5),
    losers: [g('v1', 'judge-a', 'ev-a', 'correct', 0.875)] },
  // No tie: the newest grade wins whatever its key, as before.
  { claim: 'no tie, newest grade wins', winner: g('z', 'z', 'z', 'correct', 0.375),
    losers: [g('a', 'a', 'a', 'incorrect', 0.5, OLDER)] },
];

const view = (x: Grade) => ({ verdict: x.verdict, confidence: x.confidence, judge_model_id: x.judge, graded_at: x.at });

async function seed(engine: BrainEngine, winnerFirst: boolean): Promise<void> {
  const page = await engine.putPage('notes/grade-ties-example', { type: 'note', title: 'Grade ties example', compiled_truth: 'body', timeline: '' });
  await engine.addTakesBatch(CASES.map((c, i) => ({ page_id: page.id, row_num: i + 1, claim: c.claim, kind: 'bet' as const, holder: 'alice-example', weight: 0.5 })));
  for (let i = 0; i < CASES.length; i++) {
    const c = CASES[i]!;
    const [take] = await engine.executeRaw<{ id: number | string }>(`SELECT id FROM takes WHERE page_id = $1 AND row_num = $2`, [page.id, i + 1]);
    for (const x of winnerFirst ? [c.winner, ...c.losers] : [...c.losers, c.winner]) {
      await engine.executeRaw(
        `INSERT INTO take_grade_cache (take_id, prompt_version, judge_model_id, evidence_signature, graded_at, verdict, confidence)
           VALUES ($1, $2, $3, $4, $5::timestamptz, $6, $7)`,
        [Number(take!.id), x.prompt, x.judge, x.evidence, x.at, x.verdict, x.confidence]);
    }
  }
}

async function journalGrades(engine: BrainEngine, winnerFirst: boolean) {
  await seed(engine, winnerFirst);
  const journal = await readForecastJournal(engine, { asOf: AS_OF });
  const got = journal.entries.map(e => ({ claim: e.claim, grade: e.grade && {
    verdict: e.grade.verdict, confidence: e.grade.confidence, judge_model_id: e.grade.judge_model_id, graded_at: e.grade.graded_at,
  } }));
  expect(got).toEqual(CASES.map(c => ({ claim: c.claim, grade: view(c.winner) })));
  return got;
}

/** `gbrain takes grades --json <args>`, rows sorted by claim (take ids are engine-assigned). */
async function takesGrades(engine: BrainEngine, args: string[]) {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { lines.push(a.join(' ')); };
  try { await runTakes(engine, ['grades', '--json', ...args]); } finally { console.log = orig; }
  const rows = JSON.parse(lines.join('\n')) as Array<{ claim: string; prompt_version: string; verdict: string; confidence: number; judge_model_id: string; graded_at: string }>;
  return rows.map(r => ({ claim: r.claim, prompt_version: r.prompt_version, verdict: r.verdict, confidence: r.confidence, judge_model_id: r.judge_model_id, graded_at: r.graded_at }))
    .sort((a, b) => a.claim < b.claim ? -1 : a.claim > b.claim ? 1 : 0);
}

async function cliGrades(engine: BrainEngine, winnerFirst: boolean) {
  await seed(engine, winnerFirst);
  const expected = (cases: typeof CASES) => cases.map(c => ({ claim: c.claim, prompt_version: c.winner.prompt, ...view(c.winner) }))
    .sort((a, b) => a.claim < b.claim ? -1 : a.claim > b.claim ? 1 : 0);
  const all = await takesGrades(engine, []);
  expect(all).toEqual(expected(CASES));
  // The --verdict filter applies after the newest grade is picked: a losing 'partial' row never surfaces.
  const partial = await takesGrades(engine, ['--verdict', 'partial']);
  expect(partial).toEqual(expected(CASES.filter(c => c.winner.verdict === 'partial')));
  return { all, partial };
}

describe('forecast journal: one fixed newest grade when grades of a take share graded_at', () => {
  parityTest('the journal shows the first primary key in byte order on a tie when the winner is inserted last', {
    methods: ['putPage', 'addTakesBatch', 'executeRaw'], requires: 'raw_sql',
  }, engine => journalGrades(engine, false));

  parityTest('the journal shows the first primary key in byte order on a tie when the winner is inserted first', {
    methods: ['putPage', 'addTakesBatch', 'executeRaw'], requires: 'raw_sql',
  }, engine => journalGrades(engine, true));
});

describe('gbrain takes grades: one fixed newest grade when grades of a take share graded_at', () => {
  parityTest('takes grades lists the first primary key in byte order on a tie when the winner is inserted last', {
    methods: ['putPage', 'addTakesBatch', 'executeRaw'], requires: 'raw_sql',
  }, engine => cliGrades(engine, false));

  parityTest('takes grades lists the first primary key in byte order on a tie when the winner is inserted first', {
    methods: ['putPage', 'addTakesBatch', 'executeRaw'], requires: 'raw_sql',
  }, engine => cliGrades(engine, true));
});
