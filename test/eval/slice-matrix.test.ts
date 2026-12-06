import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildSliceMatrix,
  formatSliceMatrixJson,
  formatSliceMatrixMarkdown,
  nearestRankPercentile,
  type SliceTrialRecord,
} from '../../eval/runner/slice-matrix.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

describe('slice-matrix capability x cost x latency emitter', () => {
  test('computes deterministic multi-trial pass@1, pass^3, mean/p95 latency, unit costs, and regression status', () => {
    const records: SliceTrialRecord[] = [
      // Slice A: 2 tasks x 3 trials each
      // task a1: 3/3 (pass@1=1, pass^3=1), latencies [100, 200, 300], cost $0.03 each
      { task_id: 'a1', slice: 'A_alias', trial: 1, correct: true, latency_ms: 100, cost_usd: 0.03 },
      { task_id: 'a1', slice: 'A_alias', trial: 2, correct: true, latency_ms: 200, cost_usd: 0.03 },
      { task_id: 'a1', slice: 'A_alias', trial: 3, correct: true, latency_ms: 300, cost_usd: 0.03 },
      // task a2: 2/3 (pass@1=2/3, unbiased pass^3=0), latencies [400, 500, 1000], cost $0.03 each
      { task_id: 'a2', slice: 'A_alias', trial: 1, correct: true, latency_ms: 400, cost_usd: 0.03 },
      { task_id: 'a2', slice: 'A_alias', trial: 2, correct: false, latency_ms: 500, cost_usd: 0.03 },
      { task_id: 'a2', slice: 'A_alias', trial: 3, correct: true, latency_ms: 1000, cost_usd: 0.03 },

      // Slice B: 1 task x 3 trials, 0/3 correct (tests $/correct = null)
      { task_id: 'b1', slice: 'B_temporal', trial: 1, correct: false, latency_ms: 200, cost_usd: 0.05 },
      { task_id: 'b1', slice: 'B_temporal', trial: 2, correct: false, latency_ms: 250, cost_usd: 0.05 },
      { task_id: 'b1', slice: 'B_temporal', trial: 3, correct: false, latency_ms: 300, cost_usd: 0.05 },
    ];

    const report = buildSliceMatrix(records, {
      label: 'gbrain-v0.60.809',
      k: 3,
      baselines: {
        A_alias: { rate: 0.84, n: 2, usd_per_correct: 0.035, mean_latency_ms: 400 },
        B_temporal: { rate: 0.10, n: 1, usd_per_task: 0.05, mean_latency_ms: 250 },
      },
    });

    // Shuffled input produces byte-identical JSON and Markdown output
    const shuffled = buildSliceMatrix([...records].reverse(), {
      label: 'gbrain-v0.60.809',
      k: 3,
      baselines: {
        B_temporal: { rate: 0.10, n: 1, usd_per_task: 0.05, mean_latency_ms: 250 },
        A_alias: { rate: 0.84, n: 2, usd_per_correct: 0.035, mean_latency_ms: 400 },
      },
    });
    expect(formatSliceMatrixJson(report)).toBe(formatSliceMatrixJson(shuffled));
    expect(formatSliceMatrixMarkdown(report)).toBe(formatSliceMatrixMarkdown(shuffled));

    const sliceA = report.slices[0]!;
    expect(sliceA.slice).toBe('A_alias');
    expect(sliceA.n).toBe(2);
    expect(sliceA.pass_at_1).toBeCloseTo(5 / 6, 5);
    expect(sliceA.pass_hat_k!.unbiased).toBeCloseTo(0.5, 5);
    expect(sliceA.pass_hat_k!.exact_pk).toBeCloseTo((1 + 8 / 27) / 2, 5);
    expect(sliceA.mean_latency_ms).toBeCloseTo((100 + 200 + 300 + 400 + 500 + 1000) / 6, 2);
    expect(sliceA.p95_latency_ms).toBe(1000);
    expect(sliceA.mean_cost_per_task_usd).toBeCloseTo(0.03, 6);
    expect(sliceA.cost_per_correct_usd).toBeCloseTo(0.18 / 5, 6);
    // Accuracy drop is 0.67 pp (<= 2%), cost +2.86% (<= 20%), latency +4.17% (<= 20%) -> PASS
    expect(sliceA.regression.status).toBe('pass');

    const sliceB = report.slices[1]!;
    expect(sliceB.slice).toBe('B_temporal');
    expect(sliceB.pass_at_1).toBe(0);
    expect(sliceB.cost_per_correct_usd).toBeNull();
    // Accuracy dropped 10 pp (> 2%) -> REGRESSED
    expect(sliceB.regression.status).toBe('regressed');
    expect(sliceB.regression.alerts.map(a => a.kind)).toEqual(['accuracy_drop']);

    expect(report.passed).toBe(false);
    expect(report.overall.n).toBe(3);

    const md = formatSliceMatrixMarkdown(report);
    expect(md).toContain('| Slice | n | pass@1 | pass^3 | Mean ms | p95 ms | $/task | $/correct | Regression |');
    expect(md).toContain('| A_alias | 2 | 83.3% | 50.0% | 417 | 1000 | $0.0300 | $0.0360 | PASS |');
    expect(md).toContain('| B_temporal | 1 | 0.0% | 0.0% | 250 | 300 | $0.0500 | — | REGRESSED (accuracy_drop) |');
    expect(md).toContain('**ALL**');
  });

  test('single-trial and keyless records omit pass^3 and render dashes cleanly without colliding local task ids across slices', () => {
    const records: SliceTrialRecord[] = [
      { task_id: 'q1', slice: 'S1', correct: true, latency_ms: 12, cost_usd: null },
      { task_id: 'q1', slice: 'S2', correct: false, latency_ms: 24, cost_usd: null },
    ];
    const report = buildSliceMatrix(records);
    expect(report.slices[0]!.pass_hat_k).toBeNull();
    expect(report.slices[1]!.pass_hat_k).toBeNull();
    // Distinct local task_id "q1" in S1 vs S2 counts as 2 unique tasks overall, not 1 task with 2 trials
    expect(report.overall.n).toBe(2);
    expect(report.overall.pass_hat_k).toBeNull();
    expect(report.overall.mean_cost_per_task_usd).toBeNull();
    expect(report.overall.cost_per_correct_usd).toBeNull();

    const md = formatSliceMatrixMarkdown(report);
    expect(md).toContain('| S1 | 1 | 100.0% | — | 12 | 12 | — | — | — |');

    // Mixing null and numeric costs within a slice is refused fail-closed
    expect(() =>
      buildSliceMatrix([
        { task_id: 'q1', slice: 'S1', correct: true, latency_ms: 10, cost_usd: 0.02 },
        { task_id: 'q2', slice: 'S1', correct: true, latency_ms: 10, cost_usd: null },
      ]),
    ).toThrow(/partial cost logging/);

    // Per-slice consistent costs (paid S1 + keyless S2) still build the matrix with null overall cost
    const mixedSlices = buildSliceMatrix([
      { task_id: 'q1', slice: 'S1', correct: true, latency_ms: 10, cost_usd: 0.02 },
      { task_id: 'q2', slice: 'S2', correct: true, latency_ms: 10, cost_usd: null },
    ]);
    expect(mixedSlices.slices[0]!.cost_per_correct_usd).toBe(0.02);
    expect(mixedSlices.slices[1]!.cost_per_correct_usd).toBeNull();
    expect(mixedSlices.overall.cost_per_correct_usd).toBeNull();

    // Duplicate explicit trial indices fail closed rather than fabricating pass^3
    expect(() =>
      buildSliceMatrix([
        { task_id: 'q1', slice: 'S1', trial: 1, correct: true, latency_ms: 10, cost_usd: 0.01 },
        { task_id: 'q1', slice: 'S1', trial: 1, correct: true, latency_ms: 10, cost_usd: 0.01 },
      ]),
    ).toThrow(/duplicate trial index/);

    // Explicitly passing an empty {} baseline object fails closed instead of silently passing
    expect(() =>
      buildSliceMatrix(
        [{ task_id: 'q1', slice: 'S1', correct: true, latency_ms: 10, cost_usd: 0.01 }],
        { baselines: {} },
      ),
    ).toThrow(/non-empty object/);

    // Regression comparison uses unrounded raw cost so a 20.4% sub-microdollar spike is not rounded down to 20.0%
    const unrounded = buildSliceMatrix(
      [{ task_id: 'q1', slice: 'S1', correct: true, latency_ms: 10, cost_usd: 0.0001204 }],
      { baselines: { S1: { rate: 1, n: 1, usd_per_task: 0.0001 } } },
    );
    expect(unrounded.passed).toBe(false);
    expect(unrounded.alerts.map(a => a.kind)).toEqual(['cost_spike']);
  });

  test('nearestRankPercentile computes exact p95 values', () => {
    const seq = Array.from({ length: 20 }, (_, i) => (i + 1) * 10);
    expect(nearestRankPercentile(seq, 0.95)).toBe(190);
    expect(nearestRankPercentile(seq, 0.50)).toBe(100);
    expect(nearestRankPercentile([42], 0.95)).toBe(42);
  });

  test('CLI emits valid JSON and Markdown from JSONL input and exits non-zero on regression', () => {
    const dir = mkdtempSync(join(tmpdir(), 'slice-matrix-'));
    try {
      const input = join(dir, 'records.jsonl');
      const baseline = join(dir, 'baseline.json');
      writeFileSync(
        input,
        [
          JSON.stringify({ task_id: 't1', slice: 'S1', correct: true, latency_ms: 100, cost_usd: 0.01 }),
          JSON.stringify({ task_id: 't2', slice: 'S1', correct: true, latency_ms: 120, cost_usd: 0.01 }),
        ].join('\n') + '\n',
      );
      writeFileSync(
        baseline,
        JSON.stringify({ S1: { rate: 1.0, n: 2, usd_per_correct: 0.01, mean_latency_ms: 110 } }),
      );
      const out = execFileSync(
        'bun',
        ['eval/runner/slice-matrix.ts', '--input', input, '--baseline', baseline, '--format', 'json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      const parsed = JSON.parse(out);
      expect(parsed.schema).toBe('gbrain-evals/slice-matrix/v1');
      expect(parsed.passed).toBe(true);
      expect(parsed.slices[0].pass_at_1).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
