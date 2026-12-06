/**
 * Standardized pass@1 and pass^k consistency estimators (R149).
 *
 * Measures both single-attempt accuracy (pass@1) and multi-trial reliability
 * (pass^k, default k = 3: the probability that k independent trials of a task
 * all succeed). Provides:
 *   - Exact unbiased pass@1 = c / n and unbiased combinatorial pass^k = C(c, k) / C(n, k)
 *     when n >= k trials exist, alongside the exact Bernoulli plug-in p^k = (c / n)^k
 *   - Deterministic cluster-aware bootstrap 95% confidence intervals (single-arm and paired)
 *   - Deterministic Markdown tables and JSON scorecards showing pass@1 and pass^3 side by side
 *
 * Pure local statistics: makes zero provider or network calls.
 */
import { seededRandom } from './paired.ts';

export const PASS_K_SCHEMA = 'gbrain-evals/pass-k-summary/v1';
export const DEFAULT_PASS_HAT_K = 3;
export const DEFAULT_BOOTSTRAP_DRAWS = 5000;
export const DEFAULT_BOOTSTRAP_SEED = 0x50415353; // "PASS"

export interface TaskTrialOutcomes {
  task_id: string;
  /** Optional cluster id for cluster-level bootstrap CIs; defaults to task_id. */
  cluster?: string;
  /** Independent binary trial outcomes (true = pass, false = fail). */
  outcomes: readonly boolean[];
  /** Optional per-trial unit costs in USD (same length as outcomes). */
  trial_costs_usd?: readonly number[];
}

export interface TaskTrialCounts {
  task_id: string;
  /** Optional cluster id for cluster-level bootstrap CIs; defaults to task_id. */
  cluster?: string;
  successes: number;
  trials: number;
  /** Optional total unit cost across the task's trials in USD (null when keyless). */
  total_cost_usd?: number | null;
}

export type TaskTrialsInput = TaskTrialOutcomes | TaskTrialCounts;

export interface NormalizedTaskTrials {
  task_id: string;
  cluster: string;
  successes: number;
  trials: number;
  total_cost_usd: number | null;
}

export interface PassHatCurvePoint {
  k: number;
  unbiased: number | null;
  exact_pk: number;
}

export interface RateWithCI {
  point: number;
  /** 95% cluster-bootstrap CI, or null when fewer than 2 clusters exist. */
  ci95: [number, number] | null;
}

export interface PassHatKSummary {
  k: number;
  unbiased: number | null;
  unbiased_ci95: [number, number] | null;
  exact_pk: number;
  exact_pk_ci95: [number, number] | null;
}

export interface PassKSummary {
  schema: typeof PASS_K_SCHEMA;
  label?: string;
  k: number;
  tasks: number;
  clusters: number;
  min_trials: number;
  max_trials: number;
  eligible_for_unbiased_k: boolean;
  pass_at_1: RateWithCI;
  pass_hat_k: PassHatKSummary;
  /** Absolute drop in percentage points from pass@1 to pass^k. */
  consistency_gap_pp: number;
  consistency_gap_basis: 'unbiased' | 'exact_pk';
  curve: PassHatCurvePoint[];
  cost_per_task_usd: number | null;
  cost_per_correct_usd: number | null;
}

export interface PairedMetricDelta {
  baseline: number;
  candidate: number;
  delta: number;
  delta_pp: number;
  /** 95% paired cluster-bootstrap CI, or null when fewer than 2 clusters exist. */
  ci95: [number, number] | null;
  ci95_pp: [number, number] | null;
}

export interface PairedPassKComparison {
  k: number;
  tasks: number;
  clusters: number;
  baseline: PassKSummary;
  candidate: PassKSummary;
  pass_at_1: PairedMetricDelta;
  pass_hat_k_unbiased: PairedMetricDelta | null;
  pass_hat_k_exact: PairedMetricDelta;
}

export interface BootstrapOptions {
  draws?: number;
  seed?: number;
  alpha?: number;
}

export interface SummarizePassKOptions extends BootstrapOptions {
  label?: string;
  k?: number;
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be an integer >= 1, got ${value}`);
  }
}

function assertValidCounts(successes: number, trials: number): void {
  if (!Number.isInteger(successes) || !Number.isInteger(trials)) {
    throw new Error(`pass^k requires integer counts, got successes=${successes}, trials=${trials}`);
  }
  if (trials < 1) {
    throw new Error(`trials must be >= 1, got ${trials}`);
  }
  if (successes < 0 || successes > trials) {
    throw new Error(`successes ${successes} outside 0..${trials}`);
  }
}

export function normalizeTaskTrials(inputs: readonly TaskTrialsInput[]): NormalizedTaskTrials[] {
  if (inputs.length === 0) {
    throw new Error('pass^k requires at least one task');
  }
  const seen = new Set<string>();
  const normalized: NormalizedTaskTrials[] = [];
  for (const item of inputs) {
    if (typeof item.task_id !== 'string' || item.task_id.trim().length === 0) {
      throw new Error('every task requires a non-empty task_id');
    }
    if (seen.has(item.task_id)) {
      throw new Error(`duplicate task_id: ${item.task_id}`);
    }
    seen.add(item.task_id);
    const cluster = item.cluster && item.cluster.trim().length > 0 ? item.cluster : item.task_id;
    if ('outcomes' in item) {
      if (!Array.isArray(item.outcomes) || item.outcomes.length === 0) {
        throw new Error(`task ${item.task_id} must have at least one trial outcome`);
      }
      let successes = 0;
      for (const ok of item.outcomes) {
        if (typeof ok !== 'boolean') {
          throw new Error(`task ${item.task_id} contains non-boolean outcome`);
        }
        if (ok) successes += 1;
      }
      let totalCost: number | null = null;
      if (item.trial_costs_usd !== undefined) {
        if (item.trial_costs_usd.length !== item.outcomes.length) {
          throw new Error(`task ${item.task_id} trial_costs_usd length (${item.trial_costs_usd.length}) must match outcomes length (${item.outcomes.length})`);
        }
        totalCost = 0;
        for (const cost of item.trial_costs_usd) {
          if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
            throw new Error(`task ${item.task_id} has invalid trial cost: ${String(cost)}`);
          }
          totalCost += cost;
        }
      }
      normalized.push({
        task_id: item.task_id,
        cluster,
        successes,
        trials: item.outcomes.length,
        total_cost_usd: totalCost,
      });
    } else {
      assertValidCounts(item.successes, item.trials);
      let totalCost: number | null = null;
      if (item.total_cost_usd !== undefined && item.total_cost_usd !== null) {
        if (typeof item.total_cost_usd !== 'number' || !Number.isFinite(item.total_cost_usd) || item.total_cost_usd < 0) {
          throw new Error(`task ${item.task_id} has invalid total_cost_usd: ${String(item.total_cost_usd)}`);
        }
        totalCost = item.total_cost_usd;
      }
      normalized.push({
        task_id: item.task_id,
        cluster,
        successes: item.successes,
        trials: item.trials,
        total_cost_usd: totalCost,
      });
    }
  }
  return normalized;
}

/** Exact unbiased pass@1 for a single task: c / n. */
export function taskPassAt1(successes: number, trials: number): number {
  assertValidCounts(successes, trials);
  return successes / trials;
}

/**
 * Unbiased pass@k ("at least one of k independent trials succeeds"):
 * 1 - C(n - c, k) / C(n, k). Computed in product form to avoid factorial overflow.
 */
export function taskPassAtK(successes: number, trials: number, k: number): number {
  assertValidCounts(successes, trials);
  assertPositiveInt(k, 'k');
  if (trials < k) {
    throw new Error(`pass@${k} requires trials >= ${k}, got ${trials}`);
  }
  const failures = trials - successes;
  if (failures < k) return 1;
  let allFailProb = 1;
  for (let i = 0; i < k; i += 1) {
    allFailProb *= (failures - i) / (trials - i);
  }
  return 1 - allFailProb;
}

/**
 * Unbiased combinatorial pass^k ("all k independent trials succeed"):
 * C(c, k) / C(n, k) = prod_{i=0..k-1} (c - i) / (n - i).
 * Requires n >= k trials.
 */
export function taskPassHatKUnbiased(
  successes: number,
  trials: number,
  k = DEFAULT_PASS_HAT_K,
): number {
  assertValidCounts(successes, trials);
  assertPositiveInt(k, 'k');
  if (trials < k) {
    throw new Error(`unbiased pass^${k} requires trials >= ${k}, got ${trials}`);
  }
  if (successes < k) return 0;
  if (successes === trials) return 1;
  let prob = 1;
  for (let i = 0; i < k; i += 1) {
    prob *= (successes - i) / (trials - i);
  }
  return prob;
}

/** Exact Bernoulli power estimator p^k = (c / n)^k for a single task. */
export function taskPassHatKExact(
  successes: number,
  trials: number,
  k = DEFAULT_PASS_HAT_K,
): number {
  assertValidCounts(successes, trials);
  assertPositiveInt(k, 'k');
  return (successes / trials) ** k;
}

/** Suite-level unbiased pass@1 averaged uniformly over tasks. */
export function passAt1(tasks: readonly TaskTrialsInput[]): number {
  const rows = normalizeTaskTrials(tasks);
  let sum = 0;
  for (const r of rows) sum += taskPassAt1(r.successes, r.trials);
  return sum / rows.length;
}

/** Suite-level unbiased combinatorial pass^k averaged uniformly over tasks (requires every task trials >= k). */
export function passHatKUnbiased(
  tasks: readonly TaskTrialsInput[],
  k = DEFAULT_PASS_HAT_K,
): number {
  assertPositiveInt(k, 'k');
  const rows = normalizeTaskTrials(tasks);
  let sum = 0;
  for (const r of rows) sum += taskPassHatKUnbiased(r.successes, r.trials, k);
  return sum / rows.length;
}

/** Suite-level exact p^k averaged uniformly over tasks. */
export function passHatKExact(
  tasks: readonly TaskTrialsInput[],
  k = DEFAULT_PASS_HAT_K,
): number {
  assertPositiveInt(k, 'k');
  const rows = normalizeTaskTrials(tasks);
  let sum = 0;
  for (const r of rows) sum += taskPassHatKExact(r.successes, r.trials, k);
  return sum / rows.length;
}

/** Full pass^1..pass^kMax consistency curve across tasks. */
export function passHatCurve(
  tasks: readonly TaskTrialsInput[],
  kMax = DEFAULT_PASS_HAT_K,
): PassHatCurvePoint[] {
  assertPositiveInt(kMax, 'kMax');
  const rows = normalizeTaskTrials(tasks);
  const minTrials = Math.min(...rows.map(r => r.trials));
  const curve: PassHatCurvePoint[] = [];
  for (let k = 1; k <= kMax; k += 1) {
    const exactSum = rows.reduce((s, r) => s + taskPassHatKExact(r.successes, r.trials, k), 0);
    const unbiased = minTrials >= k
      ? rows.reduce((s, r) => s + taskPassHatKUnbiased(r.successes, r.trials, k), 0) / rows.length
      : null;
    curve.push({ k, unbiased, exact_pk: exactSum / rows.length });
  }
  return curve;
}

/**
 * Deterministic cluster-bootstrap percentile confidence interval for a task-level metric.
 * Resamples whole clusters with replacement so correlated tasks within one world/conversation
 * do not inflate effective sample size.
 */
export function clusterBootstrapCI(
  items: readonly { cluster: string; value: number }[],
  options: BootstrapOptions & { clamp?: [number, number] } = {},
): [number, number] | null {
  if (items.length === 0) throw new Error('clusterBootstrapCI requires at least one item');
  const draws = options.draws ?? DEFAULT_BOOTSTRAP_DRAWS;
  const seed = options.seed ?? DEFAULT_BOOTSTRAP_SEED;
  const alpha = options.alpha ?? 0.05;
  if (!Number.isInteger(draws) || draws < 100) {
    throw new Error(`bootstrap draws must be an integer >= 100, got ${draws}`);
  }
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    throw new Error(`alpha must be in (0, 1), got ${alpha}`);
  }

  const byCluster = new Map<string, { sum: number; count: number }>();
  for (const item of items) {
    if (!Number.isFinite(item.value)) throw new Error('clusterBootstrapCI requires finite values');
    const entry = byCluster.get(item.cluster);
    if (entry) {
      entry.sum += item.value;
      entry.count += 1;
    } else {
      byCluster.set(item.cluster, { sum: item.value, count: 1 });
    }
  }
  const clusters = [...byCluster.keys()].sort().map(key => byCluster.get(key)!);
  const g = clusters.length;
  const clamp = (v: number): number => {
    if (!options.clamp) return v;
    return Math.max(options.clamp[0], Math.min(options.clamp[1], v));
  };

  if (g < 2) {
    // Cannot estimate between-cluster uncertainty with a single cluster; return null instead of a false zero-width CI.
    return null;
  }

  const rng = seededRandom(seed);
  const samples = new Float64Array(draws);
  for (let d = 0; d < draws; d += 1) {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < g; i += 1) {
      const pick = clusters[Math.floor(rng() * g)]!;
      sum += pick.sum;
      count += pick.count;
    }
    samples[d] = sum / count;
  }
  samples.sort();
  const loIdx = Math.max(0, Math.min(draws - 1, Math.floor((alpha / 2) * draws)));
  const hiIdx = Math.max(0, Math.min(draws - 1, Math.ceil((1 - alpha / 2) * draws) - 1));
  return [clamp(samples[loIdx]!), clamp(samples[hiIdx]!)];
}

/** Build a complete pass@1 + pass^k JSON summary with bootstrap 95% CIs and unit cost metrics. */
function assertAlpha95(alpha: number | undefined, caller: string): void {
  if (alpha !== undefined && (!Number.isFinite(alpha) || Math.abs(alpha - 0.05) > 1e-12)) {
    throw new Error(`${caller} emits 95% confidence intervals (ci95) and requires alpha === 0.05, got ${String(alpha)}`);
  }
}

export function summarizePassK(
  tasks: readonly TaskTrialsInput[],
  options: SummarizePassKOptions = {},
): PassKSummary {
  const k = options.k ?? DEFAULT_PASS_HAT_K;
  assertPositiveInt(k, 'k');
  assertAlpha95(options.alpha, 'summarizePassK');
  const rows = normalizeTaskTrials(tasks);
  const clusters = new Set(rows.map(r => r.cluster)).size;
  const minTrials = Math.min(...rows.map(r => r.trials));
  const maxTrials = Math.max(...rows.map(r => r.trials));
  const eligible = minTrials >= k;

  const p1Items = rows.map(r => ({ cluster: r.cluster, value: taskPassAt1(r.successes, r.trials) }));
  const p1Point = p1Items.reduce((s, x) => s + x.value, 0) / rows.length;
  const p1CI = clusterBootstrapCI(p1Items, { ...options, clamp: [0, 1] });

  const exactItems = rows.map(r => ({ cluster: r.cluster, value: taskPassHatKExact(r.successes, r.trials, k) }));
  const exactPoint = exactItems.reduce((s, x) => s + x.value, 0) / rows.length;
  const exactCI = clusterBootstrapCI(exactItems, {
    ...options,
    seed: (options.seed ?? DEFAULT_BOOTSTRAP_SEED) ^ 0x13579bdf,
    clamp: [0, 1],
  });

  let unbiasedPoint: number | null = null;
  let unbiasedCI: [number, number] | null = null;
  if (eligible) {
    const unbiasedItems = rows.map(r => ({
      cluster: r.cluster,
      value: taskPassHatKUnbiased(r.successes, r.trials, k),
    }));
    unbiasedPoint = unbiasedItems.reduce((s, x) => s + x.value, 0) / rows.length;
    unbiasedCI = clusterBootstrapCI(unbiasedItems, {
      ...options,
      seed: (options.seed ?? DEFAULT_BOOTSTRAP_SEED) ^ 0x2468ace0,
      clamp: [0, 1],
    });
  }

  const gapBasis: 'unbiased' | 'exact_pk' = unbiasedPoint !== null ? 'unbiased' : 'exact_pk';
  const refPassHat = unbiasedPoint ?? exactPoint;
  const consistencyGapPp = roundTo((p1Point - refPassHat) * 100, 4);

  const allHaveCost = rows.every(r => r.total_cost_usd !== null);
  let costPerTaskUsd: number | null = null;
  let costPerCorrectUsd: number | null = null;
  if (allHaveCost) {
    const totalCost = rows.reduce((s, r) => s + (r.total_cost_usd ?? 0), 0);
    const totalTrials = rows.reduce((s, r) => s + r.trials, 0);
    const totalSuccesses = rows.reduce((s, r) => s + r.successes, 0);
    costPerTaskUsd = totalTrials > 0 ? totalCost / totalTrials : null;
    costPerCorrectUsd = totalSuccesses > 0 ? totalCost / totalSuccesses : null;
  }

  return {
    schema: PASS_K_SCHEMA,
    ...(options.label ? { label: options.label } : {}),
    k,
    tasks: rows.length,
    clusters,
    min_trials: minTrials,
    max_trials: maxTrials,
    eligible_for_unbiased_k: eligible,
    pass_at_1: { point: p1Point, ci95: p1CI },
    pass_hat_k: {
      k,
      unbiased: unbiasedPoint,
      unbiased_ci95: unbiasedCI,
      exact_pk: exactPoint,
      exact_pk_ci95: exactCI,
    },
    consistency_gap_pp: consistencyGapPp,
    consistency_gap_basis: gapBasis,
    curve: passHatCurve(rows, k),
    cost_per_task_usd: costPerTaskUsd,
    cost_per_correct_usd: costPerCorrectUsd,
  };
}

/**
 * Paired cluster-bootstrap comparison of candidate minus baseline for pass@1 and pass^k.
 * Fails closed when task_ids or clusters do not match one-to-one between sides.
 */
export function comparePassK(
  baseline: readonly TaskTrialsInput[],
  candidate: readonly TaskTrialsInput[],
  options: SummarizePassKOptions = {},
): PairedPassKComparison {
  const k = options.k ?? DEFAULT_PASS_HAT_K;
  assertPositiveInt(k, 'k');
  assertAlpha95(options.alpha, 'comparePassK');
  const baseRows = normalizeTaskTrials(baseline);
  const candRows = normalizeTaskTrials(candidate);

  const baseMap = new Map(baseRows.map(r => [r.task_id, r]));
  const candMap = new Map(candRows.map(r => [r.task_id, r]));
  const problems: string[] = [];
  for (const id of baseMap.keys()) if (!candMap.has(id)) problems.push(`missing in candidate: ${id}`);
  for (const id of candMap.keys()) if (!baseMap.has(id)) problems.push(`missing in baseline: ${id}`);
  for (const [id, b] of baseMap) {
    const c = candMap.get(id);
    if (c && c.cluster !== b.cluster) {
      problems.push(`cluster mismatch for ${id}: ${b.cluster} vs ${c.cluster}`);
    }
  }
  if (problems.length > 0) {
    throw new Error(`paired pass^k comparison blocked: ${problems.slice(0, 6).join('; ')}`);
  }

  const orderedIds = [...baseMap.keys()].sort();
  const baseSummary = summarizePassK(baseRows, options);
  const candSummary = summarizePassK(candRows, options);

  const buildPairedDelta = (
    metricFn: (r: NormalizedTaskTrials) => number,
    seedXor: number,
  ): PairedMetricDelta => {
    const diffItems = orderedIds.map(id => {
      const b = baseMap.get(id)!;
      const c = candMap.get(id)!;
      return { cluster: b.cluster, value: metricFn(c) - metricFn(b) };
    });
    const baseMean = orderedIds.reduce((s, id) => s + metricFn(baseMap.get(id)!), 0) / orderedIds.length;
    const candMean = orderedIds.reduce((s, id) => s + metricFn(candMap.get(id)!), 0) / orderedIds.length;
    const delta = candMean - baseMean;
    const ci = clusterBootstrapCI(diffItems, {
      ...options,
      seed: (options.seed ?? DEFAULT_BOOTSTRAP_SEED) ^ seedXor,
      clamp: [-1, 1],
    });
    return {
      baseline: baseMean,
      candidate: candMean,
      delta,
      delta_pp: roundTo(delta * 100, 4),
      ci95: ci,
      ci95_pp: ci ? [roundTo(ci[0] * 100, 4), roundTo(ci[1] * 100, 4)] : null,
    };
  };

  const p1Delta = buildPairedDelta(r => taskPassAt1(r.successes, r.trials), 0x11111111);
  const exactDelta = buildPairedDelta(r => taskPassHatKExact(r.successes, r.trials, k), 0x22222222);
  const unbiasedDelta = baseSummary.eligible_for_unbiased_k && candSummary.eligible_for_unbiased_k
    ? buildPairedDelta(r => taskPassHatKUnbiased(r.successes, r.trials, k), 0x33333333)
    : null;

  return {
    k,
    tasks: orderedIds.length,
    clusters: baseSummary.clusters,
    baseline: baseSummary,
    candidate: candSummary,
    pass_at_1: p1Delta,
    pass_hat_k_unbiased: unbiasedDelta,
    pass_hat_k_exact: exactDelta,
  };
}

function roundTo(n: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

function fmtPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtPctCI(rate: number, ci: [number, number] | null): string {
  if (!ci) return `${fmtPct(rate)} (n/a <2 clusters)`;
  return `${fmtPct(rate)} (${(ci[0] * 100).toFixed(1)}% to ${(ci[1] * 100).toFixed(1)}%)`;
}

function fmtSignedPp(pp: number): string {
  const sign = pp > 0 ? '+' : '';
  return `${sign}${pp.toFixed(1)} pp`;
}

function fmtUsd(usd: number | null): string {
  if (usd === null) return '—';
  return `$${usd.toFixed(4)}`;
}

export interface PassKTableRow {
  label: string;
  summary: PassKSummary;
}

export interface FormatPassKTableOptions {
  /** Include exact p^k column alongside unbiased pass^k. Defaults to false. */
  showExactPk?: boolean;
  /** Include $/correct column. Defaults to true when any row has cost_per_correct_usd. */
  showCost?: boolean;
}

/** Deterministic Markdown table emitting pass@1 and pass^k side by side. */
export function formatPassKMarkdownTable(
  rows: readonly PassKTableRow[],
  options: FormatPassKTableOptions = {},
): string {
  if (rows.length === 0) throw new Error('formatPassKMarkdownTable requires at least one row');
  const k = rows[0]!.summary.k;
  for (const row of rows) {
    if (row.summary.k !== k) {
      throw new Error(`all rows in a pass^k table must share k=${k}, got ${row.summary.k} on ${row.label}`);
    }
  }
  const showCost = options.showCost ?? rows.some(r => r.summary.cost_per_correct_usd !== null);
  const showExactPk = options.showExactPk ?? false;

  const headers = ['Arm / Model', 'n', 'Trials', 'pass@1 (95% CI)', `pass^${k} unbiased (95% CI)`];
  const aligns = ['---', '---:', '---:', '---:', '---:'];
  if (showExactPk) {
    headers.push(`p^${k} exact`);
    aligns.push('---:');
  }
  headers.push('Gap (pp)');
  aligns.push('---:');
  if (showCost) {
    headers.push('$/correct');
    aligns.push('---:');
  }

  const lines = [`| ${headers.join(' | ')} |`, `| ${aligns.join(' | ')} |`];
  for (const row of rows) {
    const s = row.summary;
    const trialStr = s.min_trials === s.max_trials ? String(s.min_trials) : `${s.min_trials}-${s.max_trials}`;
    const passHatStr = s.pass_hat_k.unbiased !== null
      ? fmtPctCI(s.pass_hat_k.unbiased, s.pass_hat_k.unbiased_ci95)
      : `n/a (min trials ${s.min_trials} < ${k})`;
    const cells = [
      row.label,
      String(s.tasks),
      trialStr,
      fmtPctCI(s.pass_at_1.point, s.pass_at_1.ci95),
      passHatStr,
    ];
    if (showExactPk) cells.push(fmtPct(s.pass_hat_k.exact_pk));
    cells.push(s.consistency_gap_pp.toFixed(1));
    if (showCost) cells.push(fmtUsd(s.cost_per_correct_usd));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  return lines.join('\n');
}

/** Deterministic Markdown table for a paired pass@1 and pass^k comparison. */
export function formatPairedPassKMarkdown(
  comparison: PairedPassKComparison,
  labels: { baseline?: string; candidate?: string } = {},
): string {
  const baseLabel = labels.baseline ?? comparison.baseline.label ?? 'Baseline';
  const candLabel = labels.candidate ?? comparison.candidate.label ?? 'Candidate';
  const k = comparison.k;
  const rows: Array<[string, PairedMetricDelta | null]> = [
    ['pass@1', comparison.pass_at_1],
    [`pass^${k} (unbiased)`, comparison.pass_hat_k_unbiased],
    [`p^${k} (exact)`, comparison.pass_hat_k_exact],
  ];
  const lines = [
    `| Metric | ${baseLabel} | ${candLabel} | Delta (95% paired CI) |`,
    '|---|---:|---:|---:|',
  ];
  for (const [name, delta] of rows) {
    if (!delta) {
      lines.push(`| ${name} | n/a | n/a | n/a (trials < ${k}) |`);
      continue;
    }
    const ciStr = delta.ci95_pp
      ? `${fmtSignedPp(delta.delta_pp)} (${fmtSignedPp(delta.ci95_pp[0])} to ${fmtSignedPp(delta.ci95_pp[1])})`
      : `${fmtSignedPp(delta.delta_pp)} (n/a <2 clusters)`;
    lines.push(`| ${name} | ${fmtPct(delta.baseline)} | ${fmtPct(delta.candidate)} | ${ciStr} |`);
  }
  return lines.join('\n');
}

/** Deterministic JSON scorecard serializer for pass@1 / pass^k summaries. */
export function formatPassKScorecardJson(
  rows: readonly PassKTableRow[],
  meta: Record<string, unknown> = {},
): string {
  return `${JSON.stringify({
    schema: PASS_K_SCHEMA,
    ...meta,
    arms: rows.map(r => ({ label: r.label, ...r.summary })),
  }, null, 2)}\n`;
}
