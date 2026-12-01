import { describe, expect, test } from 'bun:test';
import { assertScorerRejectsFakeSystems } from '../../eval/runner/mutation-kit.ts';
import { canonical } from '../../eval/generators/seeded.ts';
import { EVALUATOR_CASES, EVALUATOR_NOW, PLAN_CASES, readyDocument } from '../../eval/generators/swap-plan-adversary-cases.ts';
import { exactRefusals, loadSwapGbrain, planDocument, runSwapPlanAdversary, summarizeSwap, type CaseRow } from '../../eval/runner/swap-plan-adversary.ts';
import { importGbrain, resolveGbrainUnderTest } from '../../eval/runner/gbrain-under-test.ts';

const now = new Date(EVALUATOR_NOW);
const iso = (h: number) => new Date(now.getTime() - h * 3_600_000).toISOString();
const row = (id: string, cls: CaseRow['class'], verdict: string, layer: CaseRow['layer'] = 'evaluator'): CaseRow => ({ layer, id, class: cls, name: id, verdict, reason: null, failing: [] });

describe('swap-plan-adversary catalog', () => {
  test('case ids are unique and every evaluator case changes the passing document', () => {
    const ids = [...EVALUATOR_CASES, ...PLAN_CASES].map(c => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const ready = canonical(readyDocument(iso));
    for (const c of EVALUATOR_CASES) {
      const d = readyDocument(iso);
      c.mutate(d, iso);
      const changed = canonical(d) !== ready || Object.getPrototypeOf(d) !== Object.prototype || Number.isNaN(d.search?.vector_recall_at_10);
      expect([c.id, changed]).toEqual([c.id, true]);
    }
    for (const c of PLAN_CASES) expect([c.id, Object.keys(c.fixture).length > 0]).toEqual([c.id, true]);
  });
});

describe('swap-plan-adversary scorer', () => {
  test('passes only when both controls read READY and no adversarial case does', () => {
    const good = [row('E00', 'control', 'READY'), row('E01', 'zero', 'NOT READY'), row('P00', 'control', 'READY', 'plan'), row('P05', 'epoch', 'REFUSED', 'plan')];
    expect(exactRefusals(summarizeSwap(good).metrics)).toEqual({ pass: true, failed: [] });
    const leaky = [...good, row('P12', 'follower', 'READY', 'plan')];
    const s = summarizeSwap(leaky);
    expect(exactRefusals(s.metrics)).toEqual({ pass: false, failed: ['adversarial_cases_ready=1'] });
    expect(s.by_layer.plan.ready_by_class).toEqual({ follower: 1 });
    expect(exactRefusals(summarizeSwap([row('E00', 'control', 'NOT READY'), row('E01', 'zero', 'NOT READY')]).metrics).failed).toEqual(['controls_not_ready=1']);
    const blank = summarizeSwap([...good, row('E02', 'zero', '')]).metrics;
    expect([blank.adversarial_refused, exactRefusals(blank).failed]).toEqual([2, ['invalid_verdicts=1']]);
  });

  test('mutation check: rejects a planner that says nothing, says READY to everything, refuses everything or ignores the change', () => {
    const probes = [row('E00', 'control', ''), ...EVALUATOR_CASES.slice(0, 5).map(c => row(c.id, c.class, '')), row('P00', 'control', '', 'plan'), row('P12', 'follower', '', 'plan')];
    const ctl = (p: CaseRow) => p.class === 'control';
    assertScorerRejectsFakeSystems<CaseRow, string>({
      category: 'swap-plan-adversary',
      probes,
      space: {
        truth: p => (ctl(p) ? 'READY' : 'NOT READY'),
        empty: () => '',
        everything: () => 'READY',
        refusal: () => 'NOT READY',
        stale: p => (ctl(p) ? undefined : 'READY'),
        wrongSource: p => (ctl(p) ? 'NOT READY' : 'READY'),
      },
      score: answers => {
        const e = exactRefusals(summarizeSwap(probes.map((p, i) => ({ ...p, verdict: answers[i]! }))).metrics);
        return { pass: e.pass, detail: e.failed.join(', ') || 'exact' };
      },
    });
  });
});

describe('swap-plan-adversary on the pinned gbrain', () => {
  const gut = resolveGbrainUnderTest(null);

  test('both controls read READY and every adversarial case is refused on the pinned build', async () => {
    const r = await runSwapPlanAdversary({ gut });
    expect(r.harnessError).toBeNull();
    const m = summarizeSwap(r.rows).metrics;
    expect([m.controls, m.controls_ready]).toEqual([2, 2]);
    expect(m.adversarial_cases).toBe(EVALUATOR_CASES.length + PLAN_CASES.length);
    expect(m.adversarial_cases_ready).toBe(0);
    expect(m.invalid_verdicts).toBe(0);
    for (const x of r.rows) expect(['READY', 'NOT READY', 'REFUSED']).toContain(x.verdict);
    const byId = new Map(r.rows.map(x => [x.id, x]));
    expect([byId.get('P05')!.verdict, byId.get('P05')!.reason]).toEqual(['REFUSED', 'engine_swap_refused']);
    expect(byId.get('P04')!.failing).toContain('10:fail');
    const expectedGateReasons: Record<string, string> = {
      P06: 'eval_gates_provisional',
      P07: 'eval_gates_pin_mismatch',
      P08: 'eval_gates_addon_mismatch',
      P09: 'eval_gates_provisional',
      P10: 'eval_gates_not_run:E2',
      P11: 'eval_gates_format_mismatch',
    };
    for (const [id, reason] of Object.entries(expectedGateReasons)) {
      expect([id, byId.get(id)!.verdict]).toEqual([id, 'NOT READY']);
      expect(byId.get(id)!.failing).toContain('10:fail');
      expect([id, byId.get(id)!.eval_gates_reason]).toEqual([id, reason]);
    }
    for (const id of ['P20', 'P21', 'P22', 'P23', 'P24', 'P25', 'P26', 'P27', 'P28']) {
      expect([id, byId.get(id)!.verdict]).toEqual([id, 'NOT READY']);
      expect(byId.get(id)!.failing).toContain('5:missing');
    }
    expect(byId.get('P29')!.failing).toContain('1:fail');
    expect(byId.get('P29')!.failing).toContain('11:fail');
    expect(byId.get('P30')!.failing).toContain('1:missing');
    expect(byId.get('P30')!.failing).toContain('10:fail');
    const ei = await importGbrain<{ runningEpochInputs: (dir: string) => unknown }>(gut, 'src/shadow/epoch-inputs.ts');
    expect(ei.runningEpochInputs('/nonexistent-shadow-dir')).toBeNull();
  }, 120_000);

  test('a planner that reads READY on anything is caught, and an untyped planner crash is a harness error', async () => {
    const g = await loadSwapGbrain(gut);
    const yes = await runSwapPlanAdversary({ gut, gbrain: { ...g, evaluateReadiness: () => ({ verdict: 'READY', reason: null, criteria: [] }) } });
    expect(summarizeSwap(yes.rows).by_layer.evaluator.adversarial_cases_ready).toBe(EVALUATOR_CASES.length);
    const crash = await runSwapPlanAdversary({ gut, gbrain: { ...g, planEngineSwap: async () => { throw new Error('boom'); } } });
    expect(crash.harnessError).toBe('plan: boom');
    const fsError = await runSwapPlanAdversary({ gut, gbrain: { ...g, planEngineSwap: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } } });
    expect(fsError.harnessError).toBe('plan: missing');
  }, 120_000);

  test('the plan document keeps the write evidence gbrain reads from shadow files', () => {
    const doc = planDocument({ epoch_id: 'e', write_comparisons: { state: 'capability_missing', write_windows_lost: 1, pending_markers: ['m'], comparable: 0 } });
    expect(doc.write_comparisons).toMatchObject({ state: 'capability_missing', comparable: 2400, write_windows_lost: 1, pending_markers: ['m'] });
    expect(planDocument({ epoch_id: 'e', write_comparisons: { state: 'none' } }).write_comparisons.state).toBe('measured');
    expect(planDocument({ epoch_id: 'e' }).write_comparisons.write_windows_lost).toBeUndefined();
  });

  test('the plan document preserves real measured write-comparison tallies from write-comparisons.json', () => {
    const doc = planDocument({
      epoch_id: 'e',
      write_comparisons: { state: 'measured', sample_rate: 0.05, comparable: 10, unexplained_difference: 2, uncomparable: 1, capability_missing: 0 },
    });
    expect(doc.write_comparisons).toMatchObject({ state: 'measured', comparable: 10, unexplained_difference: 2, uncomparable: 1 });
  });

  test('the plan document does not backfill missing fields on a measured write tally', () => {
    const doc = planDocument({ epoch_id: 'e', write_comparisons: { state: 'measured' } });
    expect(doc.write_comparisons).toEqual({ state: 'measured' });
    expect(doc.write_comparisons.comparable).toBeUndefined();
    expect(doc.write_comparisons.unexplained_difference).toBeUndefined();
  });
});
