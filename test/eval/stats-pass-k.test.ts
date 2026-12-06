import { describe, expect, test } from 'bun:test';
import {
  clusterBootstrapCI,
  comparePassK,
  formatPairedPassKMarkdown,
  formatPassKMarkdownTable,
  formatPassKScorecardJson,
  normalizeTaskTrials,
  passAt1,
  passHatCurve,
  passHatKExact,
  passHatKUnbiased,
  summarizePassK,
  taskPassAt1,
  taskPassAtK,
  taskPassHatKExact,
  taskPassHatKUnbiased,
  type TaskTrialsInput,
} from '../../eval/runner/stats/pass-k.ts';

describe('stats/pass-k exact and unbiased estimators', () => {
  test('computes exact pass@1, unbiased C(c,k)/C(n,k), and plug-in p^k across edge cases', () => {
    // 3/3 -> both unbiased pass^3 and exact p^3 are 1
    expect(taskPassAt1(3, 3)).toBe(1);
    expect(taskPassHatKUnbiased(3, 3, 3)).toBe(1);
    expect(taskPassHatKExact(3, 3, 3)).toBe(1);

    // 2/3 -> unbiased pass^3 is 0 (cannot draw 3 successes from 2), exact p^3 is (2/3)^3 = 8/27
    expect(taskPassAt1(2, 3)).toBeCloseTo(2 / 3, 12);
    expect(taskPassHatKUnbiased(2, 3, 3)).toBe(0);
    expect(taskPassHatKExact(2, 3, 3)).toBeCloseTo(8 / 27, 12);

    // 4/5 -> unbiased pass^3 = C(4,3)/C(5,3) = 4/10 = 0.4; exact p^3 = 0.8^3 = 0.512
    expect(taskPassHatKUnbiased(4, 5, 3)).toBeCloseTo(0.4, 12);
    expect(taskPassHatKExact(4, 5, 3)).toBeCloseTo(0.512, 12);

    // 3/5 -> unbiased pass^2 = C(3,2)/C(5,2) = 3/10 = 0.3; unbiased pass^3 = C(3,3)/C(5,3) = 1/10 = 0.1
    expect(taskPassHatKUnbiased(3, 5, 2)).toBeCloseTo(0.3, 12);
    expect(taskPassHatKUnbiased(3, 5, 3)).toBeCloseTo(0.1, 12);

    // Large n avoids factorial overflow: 900/1000 for k=3 -> (900*899*898)/(1000*999*998)
    const expectedLarge = (900 / 1000) * (899 / 999) * (898 / 998);
    expect(taskPassHatKUnbiased(900, 1000, 3)).toBeCloseTo(expectedLarge, 12);

    // Standard pass@k ("at least one succeeds") vs pass^k ("all k succeed")
    expect(taskPassAtK(1, 4, 2)).toBeCloseTo(1 - (3 / 4) * (2 / 3), 12); // 0.5
    expect(taskPassAtK(3, 4, 2)).toBe(1); // only 1 failure -> any 2 draws contain >=1 success
    expect(taskPassAtK(0, 4, 2)).toBe(0);
  });

  test('rejects invalid inputs fail-closed', () => {
    expect(() => taskPassHatKUnbiased(2, 2, 3)).toThrow(/trials >= 3/);
    expect(() => taskPassHatKUnbiased(-1, 3, 1)).toThrow(/outside/);
    expect(() => taskPassHatKUnbiased(4, 3, 1)).toThrow(/outside/);
    expect(() => taskPassHatKUnbiased(1.5, 3, 1)).toThrow(/integer/);
    expect(() => taskPassHatKUnbiased(1, 3, 0)).toThrow(/integer >= 1/);
    expect(() => normalizeTaskTrials([])).toThrow(/at least one task/);
    expect(() => normalizeTaskTrials([
      { task_id: 'dup', successes: 1, trials: 1 },
      { task_id: 'dup', successes: 1, trials: 1 },
    ])).toThrow(/duplicate task_id/);
    expect(() => normalizeTaskTrials([
      { task_id: 'bad-cost', outcomes: [true, false], trial_costs_usd: [0.01] },
    ])).toThrow(/length/);
  });

  test('normalizes both raw boolean outcomes and integer counts identically', () => {
    const fromOutcomes: TaskTrialsInput[] = [
      { task_id: 't1', cluster: 'w1', outcomes: [true, true, true], trial_costs_usd: [0.02, 0.02, 0.02] },
      { task_id: 't2', cluster: 'w1', outcomes: [true, false, true], trial_costs_usd: [0.02, 0.02, 0.02] },
      { task_id: 't3', cluster: 'w2', outcomes: [false, false, false], trial_costs_usd: [0.02, 0.02, 0.02] },
    ];
    const fromCounts: TaskTrialsInput[] = [
      { task_id: 't1', cluster: 'w1', successes: 3, trials: 3, total_cost_usd: 0.06 },
      { task_id: 't2', cluster: 'w1', successes: 2, trials: 3, total_cost_usd: 0.06 },
      { task_id: 't3', cluster: 'w2', successes: 0, trials: 3, total_cost_usd: 0.06 },
    ];

    expect(passAt1(fromOutcomes)).toBeCloseTo(passAt1(fromCounts), 12);
    expect(passAt1(fromOutcomes)).toBeCloseTo((1 + 2 / 3 + 0) / 3, 12);
    expect(passHatKUnbiased(fromOutcomes, 3)).toBeCloseTo(1 / 3, 12);
    expect(passHatKExact(fromOutcomes, 3)).toBeCloseTo((1 + 8 / 27 + 0) / 3, 12);

    const curve = passHatCurve(fromOutcomes, 3);
    expect(curve).toHaveLength(3);
    expect(curve[0]!.unbiased).toBeCloseTo(passAt1(fromOutcomes), 12);
    expect(curve[1]!.unbiased).toBeCloseTo((1 + 1 / 3 + 0) / 3, 12);
    expect(curve[2]!.unbiased).toBeCloseTo(1 / 3, 12);
  });
});

describe('stats/pass-k bootstrap CIs, paired comparisons, and formatters', () => {
  test('cluster bootstrap CI is deterministic and invariant to input ordering', () => {
    const items = [
      { cluster: 'c1', value: 1 },
      { cluster: 'c2', value: 1 },
      { cluster: 'c3', value: 0 },
      { cluster: 'c4', value: 1 },
      { cluster: 'c5', value: 0 },
      { cluster: 'c6', value: 1 },
    ];
    const ci1 = clusterBootstrapCI(items, { draws: 2000, seed: 42, clamp: [0, 1] });
    const ci2 = clusterBootstrapCI([...items].reverse(), { draws: 2000, seed: 42, clamp: [0, 1] });
    expect(ci1).not.toBeNull();
    expect(ci1).toEqual(ci2);
    expect(ci1![0]).toBeGreaterThanOrEqual(0);
    expect(ci1![1]).toBeLessThanOrEqual(1);
    expect(ci1![0]).toBeLessThan(ci1![1]);

    // Single-cluster inputs return null CI instead of false zero-width certainty
    expect(clusterBootstrapCI([{ cluster: 'only', value: 1 }, { cluster: 'only', value: 0 }])).toBeNull();
    const oneWorld = summarizePassK([
      { task_id: 'q1', cluster: 'w1', outcomes: [true, true, true] },
      { task_id: 'q2', cluster: 'w1', outcomes: [false, true, true] },
    ]);
    expect(oneWorld.pass_at_1.ci95).toBeNull();
    expect(oneWorld.pass_hat_k.unbiased_ci95).toBeNull();
    expect(formatPassKMarkdownTable([{ label: 'pilot', summary: oneWorld }])).toContain('n/a <2 clusters');

    // Non-0.05 alpha is rejected on ci95-emitting APIs so 80% intervals cannot be mislabeled 95% CI
    expect(() => summarizePassK([{ task_id: 'q1', cluster: 'w1', successes: 1, trials: 1 }, { task_id: 'q2', cluster: 'w2', successes: 0, trials: 1 }], { alpha: 0.2 })).toThrow(/alpha === 0.05/);
  });

  test('paired comparison detects improvement in pass^3 with paired bootstrap CI and refuses mismatched sets', () => {
    const baseline: TaskTrialsInput[] = Array.from({ length: 12 }, (_, i) => ({
      task_id: `q${i + 1}`,
      cluster: `world-${(i % 6) + 1}`,
      // Flaky baseline: passes 2/3 trials (pass@1 = 66.7%, unbiased pass^3 = 0%)
      outcomes: [true, true, false],
    }));
    const candidate: TaskTrialsInput[] = Array.from({ length: 12 }, (_, i) => ({
      task_id: `q${i + 1}`,
      cluster: `world-${(i % 6) + 1}`,
      // Consistent candidate: passes 3/3 on first 8 tasks, 2/3 on remaining 4
      outcomes: i < 8 ? [true, true, true] : [true, true, false],
    }));

    const cmp = comparePassK(baseline, candidate, { k: 3, draws: 1000, seed: 7 });
    expect(cmp.pass_at_1.baseline).toBeCloseTo(2 / 3, 10);
    expect(cmp.pass_at_1.candidate).toBeCloseTo((8 + 4 * (2 / 3)) / 12, 10);
    expect(cmp.pass_at_1.delta).toBeGreaterThan(0);
    expect(cmp.pass_at_1.ci95![0]).toBeGreaterThan(0);

    expect(cmp.pass_hat_k_unbiased).not.toBeNull();
    expect(cmp.pass_hat_k_unbiased!.baseline).toBe(0);
    expect(cmp.pass_hat_k_unbiased!.candidate).toBeCloseTo(8 / 12, 10);
    expect(cmp.pass_hat_k_unbiased!.delta_pp).toBeCloseTo(66.6667, 3);
    expect(cmp.pass_hat_k_unbiased!.ci95![0]).toBeGreaterThan(0);

    const pairedMd = formatPairedPassKMarkdown(cmp, { baseline: 'v1', candidate: 'v2' });
    expect(pairedMd).toContain('| Metric | v1 | v2 | Delta (95% paired CI) |');
    expect(pairedMd).toContain('pass^3 (unbiased)');
    expect(pairedMd).toContain('+66.7 pp');

    // Mismatched task ids or cluster mismatch fails closed
    expect(() => comparePassK(baseline, candidate.slice(1))).toThrow(/missing in candidate/);
    const wrongCluster = candidate.map((t, idx) => (idx === 0 ? { ...t, cluster: 'other-world' } : t));
    expect(() => comparePassK(baseline, wrongCluster)).toThrow(/cluster mismatch/);
  });

  test('summarizes insufficient trials cleanly and emits Markdown + JSON scorecards', () => {
    const multi = summarizePassK(
      [
        { task_id: 'a', outcomes: [true, true, true], trial_costs_usd: [0.05, 0.05, 0.05] },
        { task_id: 'b', outcomes: [true, false, true], trial_costs_usd: [0.05, 0.05, 0.05] },
        { task_id: 'c', outcomes: [true, true, true], trial_costs_usd: [0.05, 0.05, 0.05] },
      ],
      { label: 'claude-opus-5-5', k: 3, draws: 500, seed: 11 },
    );
    expect(multi.eligible_for_unbiased_k).toBe(true);
    expect(multi.pass_hat_k.unbiased).toBeCloseTo(2 / 3, 10);
    expect(multi.cost_per_task_usd).toBeCloseTo(0.05, 10);
    expect(multi.cost_per_correct_usd).toBeCloseTo(0.45 / 8, 10);

    const singleTrial = summarizePassK(
      [
        { task_id: 'a', successes: 1, trials: 1 },
        { task_id: 'b', successes: 0, trials: 1 },
      ],
      { label: 'single-trial-arm', k: 3, draws: 500, seed: 11 },
    );
    expect(singleTrial.eligible_for_unbiased_k).toBe(false);
    expect(singleTrial.pass_hat_k.unbiased).toBeNull();
    expect(singleTrial.consistency_gap_basis).toBe('exact_pk');

    const md = formatPassKMarkdownTable(
      [
        { label: 'claude-opus-5-5', summary: multi },
        { label: 'single-trial-arm', summary: singleTrial },
      ],
      { showExactPk: true },
    );
    expect(md).toContain('| Arm / Model | n | Trials | pass@1 (95% CI) | pass^3 unbiased (95% CI) | p^3 exact | Gap (pp) | $/correct |');
    expect(md).toContain('claude-opus-5-5');
    expect(md).toContain('n/a (min trials 1 < 3)');

    const json = JSON.parse(formatPassKScorecardJson([{ label: 'claude-opus-5-5', summary: multi }], { suite: 'demo' }));
    expect(json.schema).toBe('gbrain-evals/pass-k-summary/v1');
    expect(json.suite).toBe('demo');
    expect(json.arms).toHaveLength(1);
    expect(json.arms[0].pass_hat_k.unbiased).toBeCloseTo(2 / 3, 10);
  });
});
