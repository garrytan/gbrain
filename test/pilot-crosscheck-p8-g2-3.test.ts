/**
 * Pilot cross-check for P8-G2-3 (reference: pilot/reference/P8-G2-3.json on vorflux/pilot-neon-reference @ 57f41f4054ae,
 * observed on real PGLite 0.4.3 and PostgreSQL 16.14 with C.UTF-8 and ICU en-US collations).
 *
 * `listLatestTakeGrades` (`gbrain takes grades`) must pick one fixed newest grade per take when cached grades tie on
 * `graded_at`: the first primary key (prompt_version, judge_model_id, evidence_signature) in byte (COLLATE "C") order,
 * whatever the insertion order and whatever the database's default collation. Each case pins the reference's exact rows.
 *
 * Arms: real PGLite, real Postgres with DATABASE_URL (point it at an ICU en-US default cluster for the collation run),
 * and the Rust arm with GBRAIN_TEST_RUST_ARM=1.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { parityArms } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const TIED = '2026-06-01T12:00:00.000Z';
type Grade = { promptVersion: string; judgeModelId: string; evidenceSignature: string; verdict: 'correct' | 'incorrect' | 'partial' | 'unresolvable'; confidence: number; applied: boolean; gradedAt: string };
const A: Grade = { promptVersion: 'v1', judgeModelId: 'judge-a', evidenceSignature: 'ev-a', verdict: 'correct', confidence: 0.9, applied: true, gradedAt: TIED };
const B_MIXED: Grade = { promptVersion: 'v1', judgeModelId: 'judge-a', evidenceSignature: 'ev-b', verdict: 'incorrect', confidence: 0.2, applied: false, gradedAt: TIED };
const B_EQUAL: Grade = { ...B_MIXED, applied: true };
const B_UPPER: Grade = { promptVersion: 'v1', judgeModelId: 'judge-a', evidenceSignature: 'ev-B', verdict: 'partial', confidence: 0.5, applied: false, gradedAt: TIED };

const UNFILTERED = { verdict: null, minConfidence: null, applied: null, limit: 10 };
const FILTERED = { verdict: 'correct', minConfidence: 0.7, applied: true, limit: 10 };

/** exact_expected_output row, with take_id taken from the seeded take (the reference's fresh brain gave 1). */
const row = (takeId: number, g: Grade) => ({
  take_id: takeId, source_id: 'default', page_slug: 'notes/take-tie', row_num: 1, claim: 'Revenue doubles', holder: 'brain',
  since_date: null, verdict: g.verdict, confidence: g.confidence, applied: g.applied, judge_model_id: g.judgeModelId,
  prompt_version: g.promptVersion, graded_at: TIED,
});

async function seed(engine: BrainEngine, grades: Grade[]): Promise<number> {
  const page = await engine.putPage('notes/take-tie', { type: 'note', title: 'Take Tie', compiled_truth: 'body', timeline: '', frontmatter: {} });
  await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'Revenue doubles', kind: 'bet', holder: 'brain', weight: 0.7 }]);
  const [take] = await engine.listTakes({ page_id: page.id });
  const takeId = Number(take!.id);
  for (const g of grades) await engine.insertTakeGrade({ takeId, ...g });
  return takeId;
}

async function check(engine: BrainEngine, label: string, grades: Grade[], winner: Grade, withFiltered: boolean) {
  const takeId = await seed(engine, grades);
  const unfiltered = await engine.listLatestTakeGrades(UNFILTERED);
  const filtered = withFiltered ? await engine.listLatestTakeGrades(FILTERED) : null;
  console.log(`[P8-G2-3 ${label}] take_id=${takeId} unfiltered=${JSON.stringify(unfiltered)}${filtered ? ` filtered=${JSON.stringify(filtered)}` : ''}`);
  expect(unfiltered).toEqual([row(takeId, winner)]);
  if (filtered) expect(filtered).toEqual([row(takeId, winner)]);
  const norm = (rows: typeof unfiltered) => rows.map(r => ({ ...r, take_id: r.take_id === takeId ? 'seeded' : r.take_id }));
  return { unfiltered: norm(unfiltered), filtered: filtered && norm(filtered) };
}

describe('P8-G2-3 reference cases: newest take grade on a graded_at tie', () => {
  parityTest('mixed_applied_tie inserted ev-a then ev-b: unfiltered and filtered list the ev-a correct row', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, engine => check(engine, 'mixed a,b', [A, B_MIXED], A, true));

  parityTest('mixed_applied_tie inserted ev-b then ev-a: unfiltered and filtered list the ev-a correct row', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, engine => check(engine, 'mixed b,a', [B_MIXED, A], A, true));

  parityTest('equal_applied_tie inserted ev-a then ev-b: ev-a correct 0.9 wins', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, engine => check(engine, 'equal a,b', [A, B_EQUAL], A, false));

  parityTest('equal_applied_tie inserted ev-b then ev-a: ev-a correct 0.9 wins', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, engine => check(engine, 'equal b,a', [B_EQUAL, A], A, false));

  parityTest('case_collation_tie inserted ev-a then ev-B: ev-B partial 0.5 wins in byte order', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, engine => check(engine, 'case a,B', [A, B_UPPER], B_UPPER, false));

  parityTest('case_collation_tie inserted ev-B then ev-a: ev-B partial 0.5 wins in byte order', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, engine => check(engine, 'case B,a', [B_UPPER, A], B_UPPER, false));
});
