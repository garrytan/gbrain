/**
 * P8-G2-3 verifier (Astra audit 2): `listLatestTakeGrades` (`gbrain takes grades`) picks one deterministic newest grade
 * per take when two or more cached grades of that take share the same `graded_at`.
 *
 * The rule pinned here: among a take's rows with the newest `graded_at`, the winner is the first in primary-key order,
 * (prompt_version, judge_model_id, evidence_signature) ascending by bytes (COLLATE "C"). That is the order the Rust store
 * already keeps (rust/crates/gbrain-store/src/takes/grades.rs: "Two rows of one take with one `graded_at` keep the first
 * in key order"; keys are those three texts, NUL-separated, compared as bytes), so PGLite, Postgres and Rust agree.
 *
 * Authoring gate (docs/TESTING.md): (1) protects `gbrain takes grades` output: the same brain must list the same verdict
 * for a take on every run and on every engine. (2) Fails when a tie is broken by insertion order, by the database
 * collation ('B' sorts before 'a' in bytes, after it in en_US), or by any key other than the primary key ascending.
 * The rows are inserted in reverse key order so an unordered DISTINCT ON keeps the wrong one. (3)
 * test/engine-parity/take-wave-surface.test.ts gives every grade of a take a different `graded_at`, so it never ties.
 * (4) Real PGLite, real Postgres with DATABASE_URL, and the Rust arm with GBRAIN_TEST_RUST_ARM=1.
 */
import { describe, expect } from 'bun:test';
import { parityArms } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const AT = '2025-03-01T12:00:00.000Z';
const OLDER = '2025-02-01T12:00:00.000Z';
type Grade = { promptVersion: string; judgeModelId: string; evidenceSignature: string; verdict: 'correct' | 'incorrect' | 'partial' | 'unresolvable'; confidence: number; gradedAt: string };

describe('P8-G2-3: latest take grade has a deterministic winner on a graded_at tie', () => {
  parityTest('listLatestTakeGrades keeps the first primary-key row (bytes order) among grades that share the newest graded_at', {
    methods: ['putPage', 'addTakesBatch', 'listTakes', 'insertTakeGrade', 'listLatestTakeGrades'],
  }, async engine => {
    const page = await engine.putPage('notes/grade-ties-example', {
      type: 'note', title: 'Grade ties example', compiled_truth: 'Grade ties example', timeline: '',
    });
    await engine.addTakesBatch([1, 2, 3, 4].map(row_num => ({
      page_id: page.id, row_num, claim: `claim ${row_num}`, kind: 'take' as const, holder: 'world', weight: 0.5,
    })));
    const takes = (await engine.listTakes({ page_id: page.id })).sort((a, b) => a.row_num - b.row_num);
    const ids = takes.map(t => Number(t.id));
    // Each list is inserted as written: the expected winner is always inserted last among the tied rows.
    const perTake: Grade[][] = [
      // Take 1: tie broken by evidence_signature.
      [
        { promptVersion: 'p1', judgeModelId: 'j', evidenceSignature: 'sig-c', verdict: 'incorrect', confidence: 0.3, gradedAt: AT },
        { promptVersion: 'p1', judgeModelId: 'j', evidenceSignature: 'sig-b', verdict: 'partial', confidence: 0.4, gradedAt: AT },
        { promptVersion: 'p1', judgeModelId: 'j', evidenceSignature: 'sig-0', verdict: 'correct', confidence: 0.9, gradedAt: OLDER },
        { promptVersion: 'p1', judgeModelId: 'j', evidenceSignature: 'sig-a', verdict: 'correct', confidence: 0.8, gradedAt: AT },
      ],
      // Take 2: tie broken by judge_model_id before evidence_signature.
      [
        { promptVersion: 'p1', judgeModelId: 'judge-z', evidenceSignature: 'a', verdict: 'incorrect', confidence: 0.2, gradedAt: AT },
        { promptVersion: 'p1', judgeModelId: 'judge-m', evidenceSignature: 'z', verdict: 'unresolvable', confidence: 0.6, gradedAt: AT },
      ],
      // Take 3: tie broken by prompt_version in byte order: 'B-v1' sorts before 'a-v1' in bytes (after it in en_US).
      [
        { promptVersion: 'a-v1', judgeModelId: 'j', evidenceSignature: 's', verdict: 'incorrect', confidence: 0.1, gradedAt: AT },
        { promptVersion: 'B-v1', judgeModelId: 'j', evidenceSignature: 's', verdict: 'partial', confidence: 0.7, gradedAt: AT },
      ],
      // Take 4: no tie; the newest row wins whatever its key.
      [
        { promptVersion: 'a', judgeModelId: 'a', evidenceSignature: 'a', verdict: 'incorrect', confidence: 0.5, gradedAt: OLDER },
        { promptVersion: 'z', judgeModelId: 'z', evidenceSignature: 'z', verdict: 'correct', confidence: 0.55, gradedAt: AT },
      ],
    ];
    for (let t = 0; t < perTake.length; t++) {
      for (const g of perTake[t]!) {
        await engine.insertTakeGrade({ takeId: ids[t]!, ...g, applied: false, waveVersion: 'tie-wave' });
      }
    }
    const rows = await engine.listLatestTakeGrades({ verdict: null, minConfidence: null, applied: null, limit: 10 });
    const got = rows.map(r => ({ take_id: r.take_id, prompt_version: r.prompt_version, judge_model_id: r.judge_model_id, verdict: r.verdict, graded_at: r.graded_at }));
    // Newest first (graded_at DESC, take_id DESC): every take's winner is at AT, so take id descending.
    expect(got).toEqual([
      { take_id: ids[3], prompt_version: 'z', judge_model_id: 'z', verdict: 'correct', graded_at: AT },
      { take_id: ids[2], prompt_version: 'B-v1', judge_model_id: 'j', verdict: 'partial', graded_at: AT },
      { take_id: ids[1], prompt_version: 'p1', judge_model_id: 'judge-m', verdict: 'unresolvable', graded_at: AT },
      { take_id: ids[0], prompt_version: 'p1', judge_model_id: 'j', verdict: 'correct', graded_at: AT },
    ]);
    // The filters apply after the winner is chosen: take 1's losing 'partial' row must not surface.
    const partial = await engine.listLatestTakeGrades({ verdict: 'partial', minConfidence: null, applied: null, limit: 10 });
    expect(partial.map(r => r.take_id)).toEqual([ids[2]]);
    return { got: got.map(r => ({ ...r, take_id: ids.indexOf(r.take_id) })), partial: partial.map(r => ids.indexOf(r.take_id)) };
  });
});
