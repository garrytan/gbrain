#!/usr/bin/env bun
/**
 * Regression (>=95%) vs. Capability (40-70%) evaluation lane registry validator,
 * graduation evaluator, and per-slice regression comparator (R149).
 *
 *   bun eval/runner/lanes.ts check [--registry <path>] [--json]
 *   bun eval/runner/lanes.ts list [--lane regression|capability] [--markdown|--json]
 *   bun eval/runner/lanes.ts compare --baseline <file.json> --observed <file.json> [--json]
 *
 * Rules enforced:
 *   - Saturated suites (>=95% accuracy / safety pass rate) graduate to the CI
 *     Regression Lane; a Capability Lane entry whose baseline meets or exceeds
 *     its graduation_threshold fails validation until graduated.
 *   - Regression comparison flags any per-slice accuracy drop >2.0 percentage
 *     points, or any >20.0% per-slice unit cost or latency spike.
 *   - R79 hygiene: refuses program dollar totals, caps, or spend keys in the
 *     public lane registry.
 *
 * Pure local validation and comparison: zero provider or network calls.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { registryEntry } from '../registry.ts';

export const LANES_SCHEMA = 'gbrain-evals/eval-lanes/v1';
export const GRADUATION_THRESHOLD = 0.95;
export const CAPABILITY_HEADROOM_MIN = 0.40;
export const CAPABILITY_HEADROOM_MAX = 0.70;
export const DEFAULT_REGRESSION_THRESHOLDS: RegressionThresholds = {
  maxSliceAccuracyDropPp: 2.0,
  maxCostSpikePct: 20.0,
  maxLatencySpikePct: 20.0,
};

const REPO_ROOT = join(import.meta.dir, '../..');
export const DEFAULT_LANES_REGISTRY_PATH = join(REPO_ROOT, 'eval/lanes/registry.json');

const FORBIDDEN_SPEND_KEYS = new Set([
  'budget_usd',
  'program_cap_usd',
  'cap_usd',
  'total_spend_usd',
  'spend_usd',
  'window_cap_usd',
  'program_total_usd',
]);

const BOUNDARY_EPS = 1e-9;

export type LaneKind = 'regression' | 'capability';
export type SuiteStatus = 'active' | 'graduated';

export interface SliceBaseline {
  rate: number;
  n: number;
  usd_per_correct?: number | null;
  usd_per_task?: number | null;
  mean_latency_ms?: number | null;
}

export interface SliceObserved {
  rate: number;
  n: number;
  usd_per_correct?: number | null;
  usd_per_task?: number | null;
  mean_latency_ms?: number | null;
}

export interface LaneSuiteBaseline {
  rate: number;
  numerator?: number;
  denominator: number;
  model: string;
  usd_per_correct?: number | null;
  mean_latency_ms?: number | null;
  slices?: Record<string, SliceBaseline>;
}

export interface LaneSuiteEntry {
  id: string;
  name: string;
  lane: LaneKind;
  status: SuiteStatus;
  category_ref?: string;
  source_pr?: string;
  evidence_doc: string;
  gbrain_build: string;
  keyless_ci: boolean;
  metric: string;
  graduation_threshold: number;
  graduated_at?: string;
  graduation_reason?: string;
  headroom_note?: string;
  baseline: LaneSuiteBaseline;
}

export interface LaneRegistryPolicy {
  graduation_threshold: number;
  capability_headroom_band: { min: number; max: number };
  regression_thresholds: {
    max_slice_accuracy_drop_pp: number;
    max_cost_spike_pct: number;
    max_latency_spike_pct: number;
  };
}

export interface LaneRegistry {
  schema: typeof LANES_SCHEMA;
  policy: LaneRegistryPolicy;
  suites: LaneSuiteEntry[];
}

export interface RegressionThresholds {
  /** Maximum tolerated per-slice accuracy drop in percentage points (default 2.0). */
  maxSliceAccuracyDropPp: number;
  /** Maximum tolerated per-slice cost increase in percent (default 20.0). */
  maxCostSpikePct: number;
  /** Maximum tolerated per-slice latency increase in percent (default 20.0). */
  maxLatencySpikePct: number;
}

export interface LaneValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  counts: {
    total: number;
    regression: number;
    capability: number;
  };
}

export interface GraduationAssessment {
  suite_id: string;
  current_lane: LaneKind;
  observed_rate: number;
  threshold: number;
  should_graduate: boolean;
  recommended_lane: LaneKind;
  headroom_band_status: 'in_band' | 'hard_below_band' | 'approaching_saturation' | 'saturated';
  reason: string;
}

export type RegressionAlertKind =
  | 'missing_slice'
  | 'incomplete_slice'
  | 'invalid_slice'
  | 'missing_metric'
  | 'accuracy_drop'
  | 'cost_spike'
  | 'latency_spike';

export interface CompareRegressionOptions {
  /** Allow observed null/undefined n, cost, or latency when baseline specifies one (non-gating diagnostics only). */
  allowMissingObservedMetrics?: boolean;
}

export function assertValidRegressionThresholds(thresholds: RegressionThresholds): void {
  if (!thresholds || typeof thresholds !== 'object') {
    throw new Error('regression thresholds must be an object');
  }
  const fields: Array<[keyof RegressionThresholds, unknown]> = [
    ['maxSliceAccuracyDropPp', thresholds.maxSliceAccuracyDropPp],
    ['maxCostSpikePct', thresholds.maxCostSpikePct],
    ['maxLatencySpikePct', thresholds.maxLatencySpikePct],
  ];
  for (const [name, value] of fields) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error(`regression threshold ${name} must be a positive finite number, got ${String(value)}`);
    }
  }
}

/** Convert registry policy thresholds into the comparator's RegressionThresholds shape (validating fail-closed). */
export function policyToRegressionThresholds(policy: LaneRegistryPolicy): RegressionThresholds {
  if (!policy || typeof policy !== 'object' || !policy.regression_thresholds || typeof policy.regression_thresholds !== 'object') {
    throw new Error('lane registry policy is missing regression_thresholds');
  }
  const thresholds: RegressionThresholds = {
    maxSliceAccuracyDropPp: policy.regression_thresholds.max_slice_accuracy_drop_pp,
    maxCostSpikePct: policy.regression_thresholds.max_cost_spike_pct,
    maxLatencySpikePct: policy.regression_thresholds.max_latency_spike_pct,
  };
  assertValidRegressionThresholds(thresholds);
  return thresholds;
}

export interface SliceRegressionAlert {
  slice: string;
  kind: RegressionAlertKind;
  observed: number | null;
  baseline: number | null;
  delta: number | null;
  threshold: number;
  message: string;
}

export interface SliceComparisonSummary {
  slice: string;
  baseline_rate: number;
  observed_rate: number | null;
  accuracy_delta_pp: number | null;
  cost_delta_pct: number | null;
  latency_delta_pct: number | null;
  regressed: boolean;
  alerts: SliceRegressionAlert[];
}

export interface RegressionComparisonResult {
  passed: boolean;
  thresholds: RegressionThresholds;
  alerts: SliceRegressionAlert[];
  slices: SliceComparisonSummary[];
}

function scanForbiddenKeys(value: unknown, path: string, errors: string[]): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    value.forEach((v, idx) => scanForbiddenKeys(v, `${path}[${idx}]`, errors));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path ? `${path}.${k}` : k;
    if (FORBIDDEN_SPEND_KEYS.has(k.toLowerCase())) {
      errors.push(`${nextPath}: forbidden program spend/cap field (R79 public repo hygiene)`);
    }
    scanForbiddenKeys(v, nextPath, errors);
  }
}

function isValidRate(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
}

function isOptionalNonNegativeNumber(v: unknown): boolean {
  return v === undefined || v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0);
}

export function loadLaneRegistry(path = DEFAULT_LANES_REGISTRY_PATH): LaneRegistry {
  const raw = readFileSync(path, 'utf8');
  return JSON.parse(raw) as LaneRegistry;
}

export interface ValidateLaneRegistryOptions {
  repoRoot?: string;
  checkFilesOnDisk?: boolean;
  checkCategoryRefs?: boolean;
}

export function validateLaneRegistry(
  registry: unknown,
  options: ValidateLaneRegistryOptions = {},
): LaneValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const checkFiles = options.checkFilesOnDisk ?? true;
  const checkRefs = options.checkCategoryRefs ?? true;

  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    return { valid: false, errors: ['lane registry must be a JSON object'], warnings, counts: { total: 0, regression: 0, capability: 0 } };
  }

  scanForbiddenKeys(registry, '', errors);

  const reg = registry as Partial<LaneRegistry>;
  if (reg.schema !== LANES_SCHEMA) {
    errors.push(`schema must be "${LANES_SCHEMA}", got ${JSON.stringify(reg.schema)}`);
  }
  if (!reg.policy || typeof reg.policy !== 'object') {
    errors.push('missing policy object');
  } else {
    const p = reg.policy;
    if (!isValidRate(p.graduation_threshold) || p.graduation_threshold <= 0) {
      errors.push(`policy.graduation_threshold must be in (0, 1], got ${String(p.graduation_threshold)}`);
    }
    const band = p.capability_headroom_band;
    if (!band || !isValidRate(band.min) || !isValidRate(band.max) || band.min >= band.max) {
      errors.push('policy.capability_headroom_band requires 0 <= min < max <= 1');
    }
    const rt = p.regression_thresholds;
    if (
      !rt ||
      typeof rt.max_slice_accuracy_drop_pp !== 'number' || !Number.isFinite(rt.max_slice_accuracy_drop_pp) || rt.max_slice_accuracy_drop_pp <= 0 ||
      typeof rt.max_cost_spike_pct !== 'number' || !Number.isFinite(rt.max_cost_spike_pct) || rt.max_cost_spike_pct <= 0 ||
      typeof rt.max_latency_spike_pct !== 'number' || !Number.isFinite(rt.max_latency_spike_pct) || rt.max_latency_spike_pct <= 0
    ) {
      errors.push('policy.regression_thresholds requires positive finite max_slice_accuracy_drop_pp, max_cost_spike_pct, max_latency_spike_pct');
    }
  }

  if (!Array.isArray(reg.suites) || reg.suites.length === 0) {
    errors.push('suites must be a non-empty array');
    return { valid: false, errors, warnings, counts: { total: 0, regression: 0, capability: 0 } };
  }

  const seenIds = new Set<string>();
  let regressionCount = 0;
  let capabilityCount = 0;

  for (const s of reg.suites) {
    if (!s || typeof s !== 'object') {
      errors.push('suite entry must be an object');
      continue;
    }
    const id = typeof s.id === 'string' ? s.id : '<missing-id>';
    if (typeof s.id !== 'string' || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(s.id)) {
      errors.push(`${id}: id must be kebab-case ([a-z0-9-]+)`);
    } else if (seenIds.has(s.id)) {
      errors.push(`${s.id}: duplicate suite id`);
    } else {
      seenIds.add(s.id);
    }

    if (typeof s.name !== 'string' || s.name.trim().length === 0) {
      errors.push(`${id}: name must be a non-empty string`);
    }
    if (s.lane !== 'regression' && s.lane !== 'capability') {
      errors.push(`${id}: lane must be "regression" or "capability", got ${JSON.stringify(s.lane)}`);
    } else if (s.lane === 'regression') {
      regressionCount += 1;
    } else {
      capabilityCount += 1;
    }

    if (s.status !== 'active' && s.status !== 'graduated') {
      errors.push(`${id}: status must be "active" or "graduated", got ${JSON.stringify(s.status)}`);
    }
    if (s.lane === 'regression' && s.status !== 'graduated') {
      errors.push(`${id}: regression lane suites must have status "graduated"`);
    }
    if (s.lane === 'capability' && s.status !== 'active') {
      errors.push(`${id}: capability lane suites must have status "active"`);
    }

    if (typeof s.metric !== 'string' || s.metric.trim().length === 0) {
      errors.push(`${id}: metric denominator description is required`);
    }
    if (typeof s.gbrain_build !== 'string' || s.gbrain_build.trim().length === 0) {
      errors.push(`${id}: gbrain_build is required`);
    }
    if (typeof s.keyless_ci !== 'boolean') {
      errors.push(`${id}: keyless_ci must be a boolean`);
    }
    if (!isValidRate(s.graduation_threshold) || s.graduation_threshold <= 0) {
      errors.push(`${id}: graduation_threshold must be in (0, 1], got ${String(s.graduation_threshold)}`);
    }

    if (typeof s.evidence_doc !== 'string' || s.evidence_doc.trim().length === 0) {
      errors.push(`${id}: evidence_doc is required`);
    } else if (checkFiles) {
      const fullPath = resolve(repoRoot, s.evidence_doc);
      if (!existsSync(fullPath)) {
        errors.push(`${id}: evidence_doc does not exist on disk: ${s.evidence_doc}`);
      }
    }

    if (s.category_ref !== undefined && checkRefs) {
      if (typeof s.category_ref !== 'string' || !registryEntry(s.category_ref)) {
        errors.push(`${id}: unknown category_ref "${String(s.category_ref)}" (not in eval/registry.ts)`);
      }
    }

    if (!s.baseline || typeof s.baseline !== 'object') {
      errors.push(`${id}: baseline is required`);
      continue;
    }
    if (!isValidRate(s.baseline.rate)) {
      errors.push(`${id}: baseline.rate must be in [0, 1], got ${String(s.baseline.rate)}`);
    }
    if (!Number.isInteger(s.baseline.denominator) || s.baseline.denominator < 1) {
      errors.push(`${id}: baseline.denominator must be an integer >= 1, got ${String(s.baseline.denominator)}`);
    }
    if (s.baseline.numerator !== undefined) {
      if (!Number.isInteger(s.baseline.numerator) || s.baseline.numerator < 0 || s.baseline.numerator > s.baseline.denominator) {
        errors.push(`${id}: baseline.numerator must be an integer in 0..denominator`);
      } else if (isValidRate(s.baseline.rate) && Number.isInteger(s.baseline.denominator) && s.baseline.denominator >= 1) {
        const expectedRate = s.baseline.numerator / s.baseline.denominator;
        if (Math.abs(s.baseline.rate - expectedRate) > 0.001) {
          errors.push(
            `${id}: baseline.rate (${s.baseline.rate}) disagrees with numerator/denominator (${s.baseline.numerator}/${s.baseline.denominator} = ${expectedRate.toFixed(5)})`,
          );
        }
      }
    }
    if (typeof s.baseline.model !== 'string' || s.baseline.model.trim().length === 0) {
      errors.push(`${id}: baseline.model is required`);
    }
    if (!isOptionalNonNegativeNumber(s.baseline.usd_per_correct)) {
      errors.push(`${id}: baseline.usd_per_correct must be finite >= 0 or null`);
    }
    if (!isOptionalNonNegativeNumber(s.baseline.mean_latency_ms)) {
      errors.push(`${id}: baseline.mean_latency_ms must be finite >= 0 or null`);
    }

    // Bind per-suite graduation_threshold to registry policy.graduation_threshold
    if (
      reg.policy &&
      isValidRate(reg.policy.graduation_threshold) &&
      isValidRate(s.graduation_threshold) &&
      Math.abs(s.graduation_threshold - reg.policy.graduation_threshold) > BOUNDARY_EPS
    ) {
      errors.push(
        `${id}: graduation_threshold (${s.graduation_threshold}) must match policy.graduation_threshold (${reg.policy.graduation_threshold})`,
      );
    }

    // Core R149 lane graduation invariants
    if (isValidRate(s.baseline.rate) && isValidRate(s.graduation_threshold)) {
      if (s.lane === 'capability' && s.baseline.rate + BOUNDARY_EPS >= s.graduation_threshold) {
        errors.push(
          `${id}: capability baseline (${(s.baseline.rate * 100).toFixed(2)}%) meets or exceeds graduation_threshold (${(s.graduation_threshold * 100).toFixed(1)}%) and must graduate to the regression lane`,
        );
      }
      if (s.lane === 'regression') {
        if (s.baseline.rate + BOUNDARY_EPS < s.graduation_threshold) {
          errors.push(
            `${id}: regression lane baseline (${(s.baseline.rate * 100).toFixed(2)}%) is below graduation_threshold (${(s.graduation_threshold * 100).toFixed(1)}%)`,
          );
        }
        if (typeof s.graduated_at !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s.graduated_at)) {
          errors.push(`${id}: regression lane entry requires graduated_at in YYYY-MM-DD format`);
        }
        if (typeof s.graduation_reason !== 'string' || s.graduation_reason.trim().length === 0) {
          errors.push(`${id}: regression lane entry requires graduation_reason`);
        }
      }
      if (s.lane === 'capability') {
        const band = reg.policy?.capability_headroom_band;
        if (band && isValidRate(band.max) && s.baseline.rate > band.max && s.baseline.rate < s.graduation_threshold) {
          warnings.push(
            `${id}: capability baseline (${(s.baseline.rate * 100).toFixed(1)}%) sits above the 40-70% sweet spot (below 95% graduation)`,
          );
        }
      }
    }

    if (s.baseline.slices !== undefined) {
      if (!s.baseline.slices || typeof s.baseline.slices !== 'object' || Array.isArray(s.baseline.slices)) {
        errors.push(`${id}: baseline.slices must be an object map`);
      } else {
        for (const [sliceName, sl] of Object.entries(s.baseline.slices)) {
          if (!sl || typeof sl !== 'object') {
            errors.push(`${id}.slices[${sliceName}]: slice entry must be an object`);
            continue;
          }
          if (!isValidRate(sl.rate)) {
            errors.push(`${id}.slices[${sliceName}]: rate must be in [0, 1]`);
          }
          if (!Number.isInteger(sl.n) || sl.n < 1) {
            errors.push(`${id}.slices[${sliceName}]: n must be an integer >= 1`);
          }
          if (!isOptionalNonNegativeNumber(sl.usd_per_correct) || !isOptionalNonNegativeNumber(sl.usd_per_task)) {
            errors.push(`${id}.slices[${sliceName}]: unit cost fields must be finite >= 0 or null`);
          }
          if (!isOptionalNonNegativeNumber(sl.mean_latency_ms)) {
            errors.push(`${id}.slices[${sliceName}]: mean_latency_ms must be finite >= 0 or null`);
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    counts: {
      total: reg.suites.length,
      regression: regressionCount,
      capability: capabilityCount,
    },
  };
}

/**
 * Assess whether a suite's latest observed accuracy graduates it from Capability
 * into the CI Regression Lane (>= graduation_threshold, default 95%).
 */
export function evaluateGraduation(
  suite: Pick<LaneSuiteEntry, 'id' | 'lane' | 'graduation_threshold'>,
  observedRate: number,
  band = { min: CAPABILITY_HEADROOM_MIN, max: CAPABILITY_HEADROOM_MAX },
): GraduationAssessment {
  if (!isValidRate(observedRate)) {
    throw new Error(`observedRate must be in [0, 1], got ${observedRate}`);
  }
  const threshold = suite.graduation_threshold ?? GRADUATION_THRESHOLD;
  const saturated = observedRate + BOUNDARY_EPS >= threshold;
  let bandStatus: GraduationAssessment['headroom_band_status'];
  if (saturated) bandStatus = 'saturated';
  else if (observedRate < band.min) bandStatus = 'hard_below_band';
  else if (observedRate <= band.max) bandStatus = 'in_band';
  else bandStatus = 'approaching_saturation';

  const shouldGraduate = suite.lane === 'capability' && saturated;
  const recommendedLane: LaneKind = saturated ? 'regression' : suite.lane;
  const reason = shouldGraduate
    ? `observed rate ${(observedRate * 100).toFixed(1)}% reached >= ${(threshold * 100).toFixed(1)}% graduation bar; move to CI Regression Lane`
    : saturated
      ? `remains in Regression Lane at ${(observedRate * 100).toFixed(1)}%`
      : `observed rate ${(observedRate * 100).toFixed(1)}% remains below ${(threshold * 100).toFixed(1)}% graduation bar (${bandStatus})`;

  return {
    suite_id: suite.id,
    current_lane: suite.lane,
    observed_rate: observedRate,
    threshold,
    should_graduate: shouldGraduate,
    recommended_lane: recommendedLane,
    headroom_band_status: bandStatus,
    reason,
  };
}

type CostMetricKind = 'usd_per_correct' | 'usd_per_task';

function selectBaselineCostMetrics(base: SliceBaseline): Array<{ kind: CostMetricKind; value: number }> {
  const metrics: Array<{ kind: CostMetricKind; value: number }> = [];
  for (const kind of ['usd_per_correct', 'usd_per_task'] as const) {
    const val = base[kind];
    if (val !== undefined && val !== null) {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
        throw new Error(`baseline ${kind} must be finite >= 0, got ${String(val)}`);
      }
      metrics.push({ kind, value: val });
    }
  }
  return metrics;
}

/**
 * Per-slice regression comparator (R149):
 * Flags a regression fail-closed whenever any baseline slice:
 *   1. Is missing from observed results (`missing_slice`)
 *   2. Has an invalid/NaN rate, n, cost, or latency (`invalid_slice`)
 *   3. Has fewer observed tasks than the baseline slice (`incomplete_slice`)
 *   4. Drops in accuracy by strictly more than maxSliceAccuracyDropPp (default > 2.0 pp)
 *   5. Omits an n, cost, or latency metric that the baseline defines (`missing_metric`, unless opted out)
 *   6. Increases in any matched unit cost (`usd_per_correct` and/or `usd_per_task`)
 *      by strictly more than maxCostSpikePct (default > 20.0%)
 *   7. Increases in latency by strictly more than maxLatencySpikePct (default > 20.0%)
 */
export function compareRegressionRun(
  baselineSlices: Readonly<Record<string, SliceBaseline>>,
  observedSlices: Readonly<Record<string, SliceObserved>>,
  thresholds: RegressionThresholds = DEFAULT_REGRESSION_THRESHOLDS,
  options: CompareRegressionOptions = {},
): RegressionComparisonResult {
  assertValidRegressionThresholds(thresholds);
  const sliceNames = Object.keys(baselineSlices).sort();
  if (sliceNames.length === 0) {
    throw new Error('compareRegressionRun requires at least one baseline slice');
  }
  const allowMissing = options.allowMissingObservedMetrics ?? false;

  const allAlerts: SliceRegressionAlert[] = [];
  const summaries: SliceComparisonSummary[] = [];

  for (const slice of sliceNames) {
    const base = baselineSlices[slice]!;
    if (!isValidRate(base.rate)) {
      throw new Error(`baseline slice "${slice}" has invalid rate: ${String(base.rate)}`);
    }
    if (base.n !== undefined && (!Number.isInteger(base.n) || base.n < 1)) {
      throw new Error(`baseline slice "${slice}" has invalid n: ${String(base.n)}`);
    }
    if (base.mean_latency_ms !== undefined && base.mean_latency_ms !== null) {
      if (typeof base.mean_latency_ms !== 'number' || !Number.isFinite(base.mean_latency_ms) || base.mean_latency_ms < 0) {
        throw new Error(`baseline slice "${slice}" has invalid mean_latency_ms: ${String(base.mean_latency_ms)}`);
      }
    }
    const baseCostMetrics = selectBaselineCostMetrics(base);
    const obs = observedSlices[slice];
    const alerts: SliceRegressionAlert[] = [];

    if (!obs || typeof obs !== 'object') {
      const alert: SliceRegressionAlert = {
        slice,
        kind: 'missing_slice',
        observed: null,
        baseline: base.rate,
        delta: null,
        threshold: thresholds.maxSliceAccuracyDropPp,
        message: `slice "${slice}" missing from observed run`,
      };
      alerts.push(alert);
      allAlerts.push(alert);
      summaries.push({
        slice,
        baseline_rate: base.rate,
        observed_rate: null,
        accuracy_delta_pp: null,
        cost_delta_pct: null,
        latency_delta_pct: null,
        regressed: true,
        alerts,
      });
      continue;
    }

    // Validate observed denominator n against baseline n (prevent truncated or empty runs passing)
    if (obs.n !== undefined) {
      if (typeof obs.n !== 'number' || !Number.isInteger(obs.n) || obs.n < 1) {
        alerts.push({
          slice,
          kind: 'invalid_slice',
          observed: typeof obs.n === 'number' && Number.isFinite(obs.n) ? obs.n : null,
          baseline: base.n ?? null,
          delta: null,
          threshold: base.n ?? 1,
          message: `slice "${slice}" observed n must be a positive integer, got ${String(obs.n)}`,
        });
      } else if (base.n !== undefined && obs.n < base.n) {
        alerts.push({
          slice,
          kind: 'incomplete_slice',
          observed: obs.n,
          baseline: base.n,
          delta: obs.n - base.n,
          threshold: base.n,
          message: `slice "${slice}" observed n=${obs.n} is below baseline n=${base.n} (truncated or incomplete run)`,
        });
      }
    } else if (base.n !== undefined && !allowMissing) {
      alerts.push({
        slice,
        kind: 'missing_metric',
        observed: null,
        baseline: base.n,
        delta: null,
        threshold: base.n,
        message: `slice "${slice}" is missing observed n against baseline n=${base.n}`,
      });
    }

    let accDeltaPp: number | null = null;
    let observedRate: number | null = null;
    if (!isValidRate(obs.rate)) {
      alerts.push({
        slice,
        kind: 'invalid_slice',
        observed: null,
        baseline: base.rate,
        delta: null,
        threshold: thresholds.maxSliceAccuracyDropPp,
        message: `slice "${slice}" observed rate is missing or invalid (${String(obs.rate)})`,
      });
    } else {
      observedRate = obs.rate;
      accDeltaPp = (obs.rate - base.rate) * 100;
      const accDropPp = (base.rate - obs.rate) * 100;
      if (accDropPp > thresholds.maxSliceAccuracyDropPp + BOUNDARY_EPS) {
        alerts.push({
          slice,
          kind: 'accuracy_drop',
          observed: obs.rate,
          baseline: base.rate,
          delta: accDeltaPp,
          threshold: thresholds.maxSliceAccuracyDropPp,
          message: `slice "${slice}" accuracy dropped ${accDropPp.toFixed(2)} pp (${(base.rate * 100).toFixed(1)}% -> ${(obs.rate * 100).toFixed(1)}%), exceeding >${thresholds.maxSliceAccuracyDropPp}% bar`,
        });
      }
    }

    // Validate any provided observed cost fields even when baseline has no cost
    for (const field of ['usd_per_correct', 'usd_per_task'] as const) {
      const raw = obs[field];
      if (raw !== undefined && raw !== null && (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0)) {
        alerts.push({
          slice,
          kind: 'invalid_slice',
          observed: null,
          baseline: baseCostMetrics.find(m => m.kind === field)?.value ?? null,
          delta: null,
          threshold: thresholds.maxCostSpikePct,
          message: `slice "${slice}" observed ${field} is invalid (${String(raw)})`,
        });
      }
    }

    // Compare EVERY cost metric defined on baseline against its exact matched counterpart
    let costDeltaPct: number | null = null;
    for (const metric of baseCostMetrics) {
      const obsRaw = obs[metric.kind];
      if (obsRaw === undefined || obsRaw === null) {
        if (!allowMissing) {
          alerts.push({
            slice,
            kind: 'missing_metric',
            observed: null,
            baseline: metric.value,
            delta: null,
            threshold: thresholds.maxCostSpikePct,
            message: `slice "${slice}" is missing observed ${metric.kind} against baseline $${metric.value.toFixed(4)}`,
          });
        }
      } else if (typeof obsRaw === 'number' && Number.isFinite(obsRaw) && obsRaw >= 0) {
        if (metric.value === 0) {
          if (obsRaw > 0) {
            alerts.push({
              slice,
              kind: 'cost_spike',
              observed: obsRaw,
              baseline: metric.value,
              delta: null,
              threshold: thresholds.maxCostSpikePct,
              message: `slice "${slice}" introduced nonzero ${metric.kind} ($${obsRaw.toFixed(4)}) against $0 baseline`,
            });
          } else if (costDeltaPct === null) {
            costDeltaPct = 0;
          }
        } else {
          const deltaPct = ((obsRaw - metric.value) / metric.value) * 100;
          if (costDeltaPct === null || deltaPct > costDeltaPct) {
            costDeltaPct = deltaPct;
          }
          if (deltaPct > thresholds.maxCostSpikePct + BOUNDARY_EPS) {
            alerts.push({
              slice,
              kind: 'cost_spike',
              observed: obsRaw,
              baseline: metric.value,
              delta: deltaPct,
              threshold: thresholds.maxCostSpikePct,
              message: `slice "${slice}" ${metric.kind} spiked +${deltaPct.toFixed(1)}% ($${metric.value.toFixed(4)} -> $${obsRaw.toFixed(4)}), exceeding >${thresholds.maxCostSpikePct}% bar`,
            });
          }
        }
      }
    }

    const baseLat = base.mean_latency_ms ?? null;
    const obsLatRaw = obs.mean_latency_ms;
    let latencyDeltaPct: number | null = null;
    if (obsLatRaw !== undefined && obsLatRaw !== null && (typeof obsLatRaw !== 'number' || !Number.isFinite(obsLatRaw) || obsLatRaw < 0)) {
      alerts.push({
        slice,
        kind: 'invalid_slice',
        observed: null,
        baseline: baseLat,
        delta: null,
        threshold: thresholds.maxLatencySpikePct,
        message: `slice "${slice}" observed mean_latency_ms is invalid (${String(obsLatRaw)})`,
      });
    } else if (baseLat !== null) {
      if (obsLatRaw === undefined || obsLatRaw === null) {
        if (!allowMissing) {
          alerts.push({
            slice,
            kind: 'missing_metric',
            observed: null,
            baseline: baseLat,
            delta: null,
            threshold: thresholds.maxLatencySpikePct,
            message: `slice "${slice}" is missing observed mean_latency_ms against baseline ${baseLat.toFixed(0)} ms`,
          });
        }
      } else if (baseLat === 0) {
        if (obsLatRaw > 0) {
          latencyDeltaPct = null;
          alerts.push({
            slice,
            kind: 'latency_spike',
            observed: obsLatRaw,
            baseline: baseLat,
            delta: null,
            threshold: thresholds.maxLatencySpikePct,
            message: `slice "${slice}" introduced nonzero latency (${obsLatRaw.toFixed(1)} ms) against 0 ms baseline`,
          });
        } else {
          latencyDeltaPct = 0;
        }
      } else {
        latencyDeltaPct = ((obsLatRaw - baseLat) / baseLat) * 100;
        if (latencyDeltaPct > thresholds.maxLatencySpikePct + BOUNDARY_EPS) {
          alerts.push({
            slice,
            kind: 'latency_spike',
            observed: obsLatRaw,
            baseline: baseLat,
            delta: latencyDeltaPct,
            threshold: thresholds.maxLatencySpikePct,
            message: `slice "${slice}" latency spiked +${latencyDeltaPct.toFixed(1)}% (${baseLat.toFixed(0)} ms -> ${obsLatRaw.toFixed(0)} ms), exceeding >${thresholds.maxLatencySpikePct}% bar`,
          });
        }
      }
    }

    allAlerts.push(...alerts);
    summaries.push({
      slice,
      baseline_rate: base.rate,
      observed_rate: observedRate,
      accuracy_delta_pp: accDeltaPp,
      cost_delta_pct: costDeltaPct,
      latency_delta_pct: latencyDeltaPct,
      regressed: alerts.length > 0,
      alerts,
    });
  }

  return {
    passed: allAlerts.length === 0,
    thresholds,
    alerts: allAlerts,
    slices: summaries,
  };
}

/** Deterministic Markdown table summarizing suites in the lane registry. */
export function formatLanesMarkdown(
  registry: LaneRegistry,
  laneFilter?: LaneKind,
): string {
  const suites = laneFilter
    ? registry.suites.filter(s => s.lane === laneFilter)
    : registry.suites;
  const lines = [
    '| Suite | Lane | Status | Build | Baseline | Keyless CI | Graduation bar |',
    '|---|---|---|---|---:|:---:|---:|',
  ];
  for (const s of suites) {
    const baseStr = s.baseline.numerator !== undefined
      ? `${(s.baseline.rate * 100).toFixed(1)}% (${s.baseline.numerator}/${s.baseline.denominator})`
      : `${(s.baseline.rate * 100).toFixed(1)}% (n=${s.baseline.denominator})`;
    lines.push(
      `| ${s.id} | ${s.lane} | ${s.status} | ${s.gbrain_build} | ${baseStr} | ${s.keyless_ci ? 'yes' : 'no'} | >=${(s.graduation_threshold * 100).toFixed(0)}% |`,
    );
  }
  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

function argValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const cmd = argv[0] ?? 'check';
  const asJson = argv.includes('--json');

  if (cmd === 'check') {
    const registryPath = argValue(argv, '--registry') ?? DEFAULT_LANES_REGISTRY_PATH;
    const reg = loadLaneRegistry(registryPath);
    const result = validateLaneRegistry(reg);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else if (result.valid) {
      console.log(
        `[lanes] ok: ${result.counts.total} suites (${result.counts.regression} regression, ${result.counts.capability} capability)`,
      );
      for (const w of result.warnings) console.log(`  warn: ${w}`);
    } else {
      console.error(`[lanes] FAIL: ${result.errors.length} error(s)`);
      for (const e of result.errors) console.error(`  x ${e}`);
    }
    process.exit(result.valid ? 0 : 1);
  }

  if (cmd === 'list') {
    const registryPath = argValue(argv, '--registry') ?? DEFAULT_LANES_REGISTRY_PATH;
    const laneArg = argValue(argv, '--lane') as LaneKind | undefined;
    if (laneArg && laneArg !== 'regression' && laneArg !== 'capability') {
      console.error(`[lanes] invalid --lane "${laneArg}" (expected regression or capability)`);
      process.exit(2);
    }
    const reg = loadLaneRegistry(registryPath);
    if (asJson) {
      const suites = laneArg ? reg.suites.filter(s => s.lane === laneArg) : reg.suites;
      console.log(JSON.stringify({ schema: reg.schema, suites }, null, 2));
    } else {
      console.log(formatLanesMarkdown(reg, laneArg));
    }
    process.exit(0);
  }

  if (cmd === 'compare') {
    const baselinePath = argValue(argv, '--baseline');
    const observedPath = argValue(argv, '--observed');
    const explicitRegistry = argValue(argv, '--registry');
    const registryPath = explicitRegistry ?? DEFAULT_LANES_REGISTRY_PATH;
    if (!baselinePath || !observedPath) {
      console.error('usage: bun eval/runner/lanes.ts compare --baseline <file.json> --observed <file.json> [--registry <path>] [--json]');
      process.exit(2);
    }
    if (explicitRegistry && !existsSync(explicitRegistry)) {
      console.error(`[lanes] explicit --registry path not found: ${explicitRegistry}`);
      process.exit(2);
    }
    let thresholds = DEFAULT_REGRESSION_THRESHOLDS;
    if (explicitRegistry || existsSync(registryPath)) {
      const reg = loadLaneRegistry(registryPath);
      const val = validateLaneRegistry(reg, { checkFilesOnDisk: false, checkCategoryRefs: false });
      if (!val.valid) {
        console.error(`[lanes] invalid registry ${registryPath}: ${val.errors.join('; ')}`);
        process.exit(1);
      }
      thresholds = policyToRegressionThresholds(reg.policy);
    }
    const base = JSON.parse(readFileSync(baselinePath, 'utf8')) as Record<string, SliceBaseline>;
    const obs = JSON.parse(readFileSync(observedPath, 'utf8')) as Record<string, SliceObserved>;
    const res = compareRegressionRun(base, obs, thresholds);
    if (asJson) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.passed) {
      console.log(`[lanes] regression check PASS across ${res.slices.length} slice(s).`);
    } else {
      console.error(`[lanes] regression check FAIL (${res.alerts.length} alert(s)):`);
      for (const a of res.alerts) console.error(`  x ${a.message}`);
    }
    process.exit(res.passed ? 0 : 1);
  }

  console.error(`unknown lanes subcommand: ${cmd} (expected check, list, or compare)`);
  process.exit(2);
}
