import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  compareRegressionRun,
  DEFAULT_LANES_REGISTRY_PATH,
  evaluateGraduation,
  formatLanesMarkdown,
  loadLaneRegistry,
  policyToRegressionThresholds,
  validateLaneRegistry,
  type LaneRegistry,
} from '../../eval/runner/lanes.ts';

const REPO_ROOT = join(import.meta.dir, '../..');

describe('eval/lanes/registry.json committed contract', () => {
  test('committed lane registry validates cleanly with expected Regression and Capability suites', () => {
    const reg = loadLaneRegistry(DEFAULT_LANES_REGISTRY_PATH);
    const result = validateLaneRegistry(reg);
    expect(result.errors).toEqual([]);
    expect(result.valid).toBe(true);
    expect(result.counts.regression).toBeGreaterThanOrEqual(5);
    expect(result.counts.capability).toBeGreaterThanOrEqual(5);

    const byId = new Map(reg.suites.map(s => [s.id, s]));

    // #724 B1 Track 1B paid (240/240) and Track 1A keyless (150/150) graduated cleanly as separate Regression suites
    const b1 = byId.get('b1-standing-question-refresh');
    expect(b1).toBeDefined();
    expect(b1!.lane).toBe('regression');
    expect(b1!.status).toBe('graduated');
    expect(b1!.keyless_ci).toBe(false);
    expect(b1!.baseline.numerator).toBe(240);
    expect(b1!.baseline.denominator).toBe(240);
    expect(b1!.baseline.rate).toBe(1.0);
    expect(b1!.source_pr).toBe('garrytan/gbrain-evals#724');

    const b1Keyless = byId.get('b1-standing-question-keyless-flags');
    expect(b1Keyless).toBeDefined();
    expect(b1Keyless!.lane).toBe('regression');
    expect(b1Keyless!.keyless_ci).toBe(true);
    expect(b1Keyless!.baseline.numerator).toBe(150);
    expect(b1Keyless!.baseline.denominator).toBe(150);

    // M23 slice labels match the evidence doc (S6 cross-channel counts, S8 unanticipated details)
    const m23 = byId.get('bitter-lesson-memory-m23')!;
    expect(m23.baseline.slices!.S6_cross_channel_counts).toEqual({ rate: 0.992, n: 384 });
    expect(m23.baseline.slices!.S8_unanticipated_details).toEqual({ rate: 0.814, n: 576 });

    // Active capability benchmarks with >=95% graduation threshold
    for (const id of [
      'beam-10m-agent',
      'bitter-lesson-memory-m23',
      'locomo10-single-shot',
      'live-recall-paraphrase',
      'bg1-changing-facts-sealed',
    ]) {
      const suite = byId.get(id);
      expect(suite).toBeDefined();
      expect(suite!.lane).toBe('capability');
      expect(suite!.status).toBe('active');
      expect(suite!.graduation_threshold).toBe(0.95);
      expect(suite!.baseline.rate).toBeLessThan(0.95);
    }

    const md = formatLanesMarkdown(reg);
    expect(md).toContain('b1-standing-question-refresh');
    expect(md).toContain('beam-10m-agent');
  });

  test('validator fails closed on saturated capability suite, under-bar regression suite, bad refs, and R79 spend keys', () => {
    const base = loadLaneRegistry(DEFAULT_LANES_REGISTRY_PATH);

    // Saturated capability suite (>=95%) must graduate
    const saturatedCap: LaneRegistry = structuredClone(base);
    saturatedCap.suites.find(s => s.id === 'beam-10m-agent')!.baseline.rate = 0.95;
    const satRes = validateLaneRegistry(saturatedCap);
    expect(satRes.valid).toBe(false);
    expect(satRes.errors.some(e => e.includes('must graduate'))).toBe(true);

    // Regression suite below graduation threshold fails
    const lowReg: LaneRegistry = structuredClone(base);
    lowReg.suites.find(s => s.id === 'b1-standing-question-refresh')!.baseline.rate = 0.91;
    const lowRes = validateLaneRegistry(lowReg);
    expect(lowRes.valid).toBe(false);
    expect(lowRes.errors.some(e => e.includes('below graduation_threshold'))).toBe(true);

    // Missing evidence_doc fails
    const missingDoc: LaneRegistry = structuredClone(base);
    missingDoc.suites[0]!.evidence_doc = 'docs/benchmarks/does-not-exist-anywhere.md';
    const docRes = validateLaneRegistry(missingDoc);
    expect(docRes.valid).toBe(false);
    expect(docRes.errors.some(e => e.includes('does not exist on disk'))).toBe(true);

    // Unknown category_ref fails
    const badRef: LaneRegistry = structuredClone(base);
    badRef.suites[0]!.category_ref = 'nonexistent-category-slug';
    const refRes = validateLaneRegistry(badRef);
    expect(refRes.valid).toBe(false);
    expect(refRes.errors.some(e => e.includes('unknown category_ref'))).toBe(true);

    // R79 forbidden spend/cap keys fail
    const withCap = { ...structuredClone(base), program_cap_usd: 5000 };
    const capRes = validateLaneRegistry(withCap);
    expect(capRes.valid).toBe(false);
    expect(capRes.errors.some(e => e.includes('R79'))).toBe(true);

    // Per-suite graduation_threshold cannot override policy.graduation_threshold to dodge graduation
    const dodgeGrad: LaneRegistry = structuredClone(base);
    dodgeGrad.suites.find(s => s.id === 'beam-10m-agent')!.graduation_threshold = 1.0;
    const dodgeRes = validateLaneRegistry(dodgeGrad);
    expect(dodgeRes.valid).toBe(false);
    expect(dodgeRes.errors.some(e => e.includes('must match policy.graduation_threshold'))).toBe(true);

    // Rate mismatch vs numerator/denominator fails closed
    const badNum: LaneRegistry = structuredClone(base);
    badNum.suites.find(s => s.id === 'locomo10-single-shot')!.baseline.numerator = 500;
    const numRes = validateLaneRegistry(badNum);
    expect(numRes.valid).toBe(false);
    expect(numRes.errors.some(e => e.includes('disagrees with numerator/denominator'))).toBe(true);
  });
});

describe('lane graduation and per-slice regression comparator', () => {
  test('evaluateGraduation triggers at >=95% and classifies headroom bands accurately', () => {
    const suite = { id: 'demo-cap', lane: 'capability' as const, graduation_threshold: 0.95 };

    expect(evaluateGraduation(suite, 0.35)).toMatchObject({
      should_graduate: false,
      recommended_lane: 'capability',
      headroom_band_status: 'hard_below_band',
    });
    expect(evaluateGraduation(suite, 0.62)).toMatchObject({
      should_graduate: false,
      recommended_lane: 'capability',
      headroom_band_status: 'in_band',
    });
    expect(evaluateGraduation(suite, 0.949)).toMatchObject({
      should_graduate: false,
      recommended_lane: 'capability',
      headroom_band_status: 'approaching_saturation',
    });
    expect(evaluateGraduation(suite, 0.95)).toMatchObject({
      should_graduate: true,
      recommended_lane: 'regression',
      headroom_band_status: 'saturated',
    });
    expect(evaluateGraduation(suite, 1.0)).toMatchObject({
      should_graduate: true,
      recommended_lane: 'regression',
      headroom_band_status: 'saturated',
    });
  });

  test('compareRegressionRun enforces exact >2% accuracy drop and >20% cost/latency spike boundaries', () => {
    const baseline = {
      S1: { rate: 0.98, n: 100, usd_per_correct: 0.10, mean_latency_ms: 1000 },
      S2: { rate: 0.96, n: 100, usd_per_correct: 0.05, mean_latency_ms: 500 },
    };

    // Exact boundaries: -2.00 pp drop, +20.0% cost, +20.0% latency -> PASS (strictly greater required)
    const atBoundary = compareRegressionRun(baseline, {
      S1: { rate: 0.96, n: 100, usd_per_correct: 0.12, mean_latency_ms: 1200 },
      S2: { rate: 0.94, n: 100, usd_per_correct: 0.06, mean_latency_ms: 600 },
    });
    expect(atBoundary.passed).toBe(true);
    expect(atBoundary.alerts).toEqual([]);

    // Accuracy drop > 2.0 pp (0.98 -> 0.959 = -2.1 pp) -> FAIL
    const accDrop = compareRegressionRun(baseline, {
      S1: { rate: 0.959, n: 100, usd_per_correct: 0.10, mean_latency_ms: 1000 },
      S2: { rate: 0.96, n: 100, usd_per_correct: 0.05, mean_latency_ms: 500 },
    });
    expect(accDrop.passed).toBe(false);
    expect(accDrop.alerts.map(a => [a.slice, a.kind])).toEqual([['S1', 'accuracy_drop']]);

    // Cost spike > 20% ($0.10 -> $0.121 = +21%) -> FAIL
    const costSpike = compareRegressionRun(baseline, {
      S1: { rate: 0.98, n: 100, usd_per_correct: 0.121, mean_latency_ms: 1000 },
      S2: { rate: 0.96, n: 100, usd_per_correct: 0.05, mean_latency_ms: 500 },
    });
    expect(costSpike.passed).toBe(false);
    expect(costSpike.alerts.map(a => [a.slice, a.kind])).toEqual([['S1', 'cost_spike']]);

    // Latency spike > 20% (500ms -> 601ms = +20.2%) -> FAIL
    const latSpike = compareRegressionRun(baseline, {
      S1: { rate: 0.98, n: 100, usd_per_correct: 0.10, mean_latency_ms: 1000 },
      S2: { rate: 0.96, n: 100, usd_per_correct: 0.05, mean_latency_ms: 601 },
    });
    expect(latSpike.passed).toBe(false);
    expect(latSpike.alerts.map(a => [a.slice, a.kind])).toEqual([['S2', 'latency_spike']]);

    // Missing slice fails closed
    const missing = compareRegressionRun(baseline, {
      S1: { rate: 0.98, n: 100, usd_per_correct: 0.10, mean_latency_ms: 1000 },
    });
    expect(missing.passed).toBe(false);
    expect(missing.alerts.map(a => [a.slice, a.kind])).toEqual([['S2', 'missing_slice']]);

    // $0 baseline -> nonzero observed cost flags cleanly and round-trips through JSON
    const zeroBase = compareRegressionRun(
      { S0: { rate: 1.0, n: 10, usd_per_correct: 0, mean_latency_ms: 0 } },
      { S0: { rate: 1.0, n: 10, usd_per_correct: 0.02, mean_latency_ms: 50 } },
    );
    expect(zeroBase.passed).toBe(false);
    expect(zeroBase.alerts.map(a => a.kind)).toEqual(['cost_spike', 'latency_spike']);
    expect(JSON.parse(JSON.stringify(zeroBase))).toEqual(zeroBase);

    // Malformed/NaN observed rate, cost, or latency fails closed (never silently passes NaN > threshold)
    const malformed = compareRegressionRun(
      { S1: { rate: 0.98, n: 10, usd_per_correct: 0.1, mean_latency_ms: 100 } },
      { S1: { rate: Number.NaN, n: 10, usd_per_correct: Number.NaN, mean_latency_ms: -5 } },
    );
    expect(malformed.passed).toBe(false);
    expect(malformed.alerts.filter(a => a.kind === 'invalid_slice')).toHaveLength(3);

    // Null/missing observed cost or latency when baseline has one fails closed with missing_metric
    const missingMetric = compareRegressionRun(
      { S1: { rate: 0.98, n: 10, usd_per_correct: 0.1, mean_latency_ms: 100 } },
      { S1: { rate: 0.98, n: 10, usd_per_correct: null, mean_latency_ms: null } },
    );
    expect(missingMetric.passed).toBe(false);
    expect(missingMetric.alerts.map(a => a.kind)).toEqual(['missing_metric', 'missing_metric']);

    // Never silently compares observed usd_per_task against baseline usd_per_correct
    const mismatchedCostKind = compareRegressionRun(
      { S1: { rate: 0.98, n: 10, usd_per_correct: 0.1 } },
      { S1: { rate: 0.98, n: 10, usd_per_correct: null, usd_per_task: 0.05 } },
    );
    expect(mismatchedCostKind.passed).toBe(false);
    expect(mismatchedCostKind.slices[0]!.cost_delta_pct).toBeNull();
    expect(mismatchedCostKind.alerts.map(a => a.kind)).toEqual(['missing_metric']);

    // Truncated or zero-observation runs cannot pass a regression baseline
    const truncated = compareRegressionRun(
      { S1: { rate: 1.0, n: 240 } },
      { S1: { rate: 1.0, n: 1 } },
    );
    expect(truncated.passed).toBe(false);
    expect(truncated.alerts.map(a => a.kind)).toEqual(['incomplete_slice']);

    const zeroN = compareRegressionRun(
      { S1: { rate: 1.0, n: 240 } },
      { S1: { rate: 1.0, n: 0 } },
    );
    expect(zeroN.passed).toBe(false);
    expect(zeroN.alerts.map(a => a.kind)).toEqual(['invalid_slice']);

    // When both usd_per_correct and usd_per_task are in baseline, BOTH are checked (flat $/correct cannot hide a 25% $/task spike)
    const dualCost = compareRegressionRun(
      { S1: { rate: 0.5, n: 20, usd_per_task: 0.5, usd_per_correct: 1.0 } },
      { S1: { rate: 0.625, n: 20, usd_per_task: 0.625, usd_per_correct: 1.0 } },
    );
    expect(dualCost.passed).toBe(false);
    expect(dualCost.alerts.map(a => a.kind)).toEqual(['cost_spike']);

    // Malformed / missing thresholds fail closed rather than silently passing NaN comparisons
    expect(() => policyToRegressionThresholds({ regression_thresholds: { max_slice_accuracy_drop_pp: 2 } } as any)).toThrow(/positive finite/);
    expect(() => compareRegressionRun({ S1: { rate: 1, n: 10 } }, { S1: { rate: 0, n: 10 } }, { maxSliceAccuracyDropPp: Number.NaN, maxCostSpikePct: 20, maxLatencySpikePct: 20 })).toThrow(/positive finite/);
  });

  test('lanes.ts CLI check and list execute cleanly', () => {
    const checkOut = execFileSync('bun', ['eval/runner/lanes.ts', 'check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(checkOut).toContain('[lanes] ok:');

    const listOut = execFileSync('bun', ['eval/runner/lanes.ts', 'list', '--lane', 'regression'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(listOut).toContain('b1-standing-question-refresh');
    expect(listOut).not.toContain('beam-10m-agent');
  });
});
