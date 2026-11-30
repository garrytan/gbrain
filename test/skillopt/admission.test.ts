import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRunAdmission, type Admission } from '../../src/core/skillopt/admission.ts';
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

const admission = (over: { deferWrites?: boolean; incumbentPerTask?: Array<{ task_id: string; median: number }> } = {}) => createRunAdmission({
  skillsDir, skillName: SKILL, baselineText: TEXT, optimizerModel: 'anthropic:claude-opus-4-7', benchmarkId: 'bench', deferWrites: over.deferWrites ?? true, disableGuard: false,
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
    expect(rec!.observed_outcome).toContain('held-out not run');
  });

  test('a held-out pass keeps the champion improved', () => {
    const a = admission();
    rememberChampion(a);
    a.heldOut(true, 0.9, 0.5);
    a.finish();
    const [rec] = readOptMemory(skillsDir, SKILL).records;
    expect(rec!.outcome_status).toBe('improved');
    expect(rec!.observed_outcome).toContain('held-out passed');
  });

  test('without a held-out set the champion is written as improved', () => {
    const a = admission({ deferWrites: false });
    rememberChampion(a);
    a.finish();
    expect(readOptMemory(skillsDir, SKILL).records[0]!.outcome_status).toBe('improved');
  });
});

describe('resumed incumbent medians', () => {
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
