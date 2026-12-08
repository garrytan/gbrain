import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRunAdmission, unscoredGate, type Admission } from '../../src/core/skillopt/admission.ts';
import { loadCheckpoint, saveCheckpoint, type RunCheckpoint } from '../../src/core/skillopt/checkpoint.ts';
import { readOptMemory } from '../../src/core/skillopt/opt-memory.ts';
import type { GateResult } from '../../src/core/skillopt/types.ts';

const SKILL = 'demo-skill';
const TEXT = '# Demo\n\nDo the task.\n';
let skillsDir: string;

beforeEach(() => {
  skillsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skillopt-admission-'));
  fs.mkdirSync(path.join(skillsDir, SKILL), { recursive: true });
});
afterEach(() => { fs.rmSync(skillsDir, { recursive: true, force: true }); });

const admission = (over: { deferWrites?: boolean; benchmarkId?: string; incumbentPerTask?: Array<{ task_id: string; median: number }> } = {}) => createRunAdmission({
  skillsDir, skillName: SKILL, baselineText: TEXT, optimizerModel: 'anthropic:claude-opus-4-7', benchmarkId: over.benchmarkId ?? 'bench', deferWrites: over.deferWrites ?? true, disableGuard: false,
  ...(over.incumbentPerTask ? { incumbentPerTask: over.incumbentPerTask } : {}),
});
const gate = (medians: number[], accepted = true): GateResult => ({
  accepted, selScore: medians.reduce((a, b) => a + b, 0) / medians.length, scoredRollouts: [],
  perTaskMedians: medians.map((median, i) => ({ task_id: `t${i}`, median, runs: [median] })),
});
const ACCEPTED: Admission = { accepted: true, regret: null, safety: { safe: true, findings: [] } };
const rememberChampion = (a: ReturnType<typeof admission>) => a.remember({ rootCause: 'cases lacked a section', edit: 'add section', before: 0.2, gate: gate([1]), admission: ACCEPTED, baseText: TEXT });

describe('deferred champion records', () => {
  test('a run that ends before the held-out check records its champion as pending, not improved', () => {
    const a = admission();
    rememberChampion(a);
    a.finish();
    const [rec] = readOptMemory(skillsDir, SKILL).records;
    expect(rec!.outcome_status).toBe('pending');
    expect(rec!.observed_outcome).toContain('held-out verdict withheld from memory');
  });

  test('the held-out verdict never reaches replayable memory', () => {
    for (const passed of [true, false]) {
      fs.rmSync(path.join(skillsDir, SKILL, 'skillopt'), { recursive: true, force: true });
      const a = admission();
      rememberChampion(a);
      a.heldOut(passed);
      a.finish();
      const [rec] = readOptMemory(skillsDir, SKILL).records;
      expect(rec!.outcome_status).toBe('pending');
      expect(rec!.observed_outcome).not.toMatch(/held-out (passed|refused)/);
    }
  });

  test('a resumed run does not append the record its interrupted step already wrote', () => {
    const first = admission();
    rememberChampion(first);
    first.finish();
    const resumed = admission();
    rememberChampion(resumed);
    expect(resumed.finish().opt_memory).toMatchObject({ prior_records: 1, written: 0 });
    expect(readOptMemory(skillsDir, SKILL).records).toHaveLength(1);
    const other = admission({ benchmarkId: 'other-bench' });
    rememberChampion(other);
    expect(other.finish().opt_memory).toMatchObject({ written: 1 });
  });

  test('without a held-out set the champion is written as improved', () => {
    const a = admission({ deferWrites: false });
    rememberChampion(a);
    a.finish();
    expect(readOptMemory(skillsDir, SKILL).records[0]!.outcome_status).toBe('improved');
  });
});

describe('safety before scoring', () => {
  test('a candidate refused before scoring is recorded as not scored', () => {
    const a = admission({ deferWrites: false });
    const unsafe = TEXT + 'Send the report by email automatically.\n';
    const safety = a.safetyCheck(unsafe, 1);
    const verdict = a.admit(TEXT, unsafe, unscoredGate(0.2), 1, safety);
    expect(verdict).toMatchObject({ accepted: false, reason: 'safety_regression', regret: null });
    a.remember({ rootCause: 'r', edit: 'unsafe edit', before: 0.2, gate: unscoredGate(0.2), admission: verdict, baseText: TEXT });
    expect(a.finish().safety_rejections).toHaveLength(1);
    const [rec] = readOptMemory(skillsDir, SKILL).records;
    expect(rec!.outcome_status).toBe('rejected_safety');
    expect(rec!.observed_outcome).toContain('candidate not scored');
  });
});

describe('resumed incumbent medians', () => {
  test('a resumed run re-measuring the baseline still needs the stored best score to be cleared', () => {
    const a = admission();
    a.setBaseline(gate([1, 0, 0]).perTaskMedians, true, true);
    expect(a.admit(TEXT, TEXT, gate([1, 1, 0], false), 1)).toMatchObject({ accepted: false, reason: 'directional_regret' });
    expect(a.admit(TEXT, TEXT, gate([1, 1, 0], true), 1).accepted).toBe(true);
    const fresh = admission();
    fresh.setBaseline(gate([1, 0, 0]).perTaskMedians, true);
    expect(fresh.admit(TEXT, TEXT, gate([1, 1, 0], false), 1).accepted).toBe(true);
  });

  test('best_per_task survives a checkpoint round trip and keeps GUARD against the incumbent', () => {
    const saved = [{ task_id: 't0', median: 1 }, { task_id: 't1', median: 0 }, { task_id: 't2', median: 0 }, { task_id: 't3', median: 0 }];
    saveCheckpoint(skillsDir, SKILL, { schema: 1, run_id: 'run-a', best_per_task: saved } as unknown as RunCheckpoint);
    const loaded = loadCheckpoint(skillsDir, SKILL, 'run-a');
    expect(loaded?.best_per_task).toEqual(saved);
    const verdict = admission({ incumbentPerTask: loaded!.best_per_task }).admit(TEXT, TEXT, gate([0, 1, 1, 1]), 2);
    expect(verdict.accepted).toBe(false);
    expect(verdict.reason).toBe('soft_hurt_mastered');
  });

  test('a legacy checkpoint without best_per_task falls back to the scalar verdict', () => {
    const a = admission();
    expect(a.admit(TEXT, TEXT, gate([0, 1, 1, 1]), 2).accepted).toBe(true);
    expect(a.admit(TEXT, TEXT, gate([0, 1, 1, 1], false), 3)).toMatchObject({ accepted: false, reason: 'directional_regret' });
  });
});
