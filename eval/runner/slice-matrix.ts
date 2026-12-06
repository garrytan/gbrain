#!/usr/bin/env bun
/**
 * Reusable per-slice capability x cost x latency matrix emitter (R149).
 *
 * Groups per-task (or per-trial) benchmark records by slice and emits
 * deterministic JSON and Markdown tables containing:
 *   - n (unique tasks), pass@1, pass^k (default pass^3 when multi-trial)
 *   - mean and p95 latency (ms)
 *   - mean unit $/task and $/correct
 *   - per-slice regression flags (>2% accuracy drop or >20% cost/latency spike)
 *     against an optional baseline map via eval/runner/lanes.ts
 *
 *   bun eval/runner/slice-matrix.ts --input <records.json|jsonl> [--baseline <baseline.json>] [--k 3] [--format markdown|json|both]
 *
 * Pure local aggregation: makes zero provider or network calls.
 */
import { existsSync, readFileSync } from 'node:fs';
import {
  assertValidRegressionThresholds,
  compareRegressionRun,
  DEFAULT_LANES_REGISTRY_PATH,
  DEFAULT_REGRESSION_THRESHOLDS,
  loadLaneRegistry,
  policyToRegressionThresholds,
  validateLaneRegistry,
  type RegressionThresholds,
  type SliceBaseline,
  type SliceObserved,
  type SliceRegressionAlert,
} from './lanes.ts';
import {
  DEFAULT_PASS_HAT_K,
  taskPassAt1,
  taskPassHatKExact,
  taskPassHatKUnbiased,
} from './stats/pass-k.ts';

export const SLICE_MATRIX_SCHEMA = 'gbrain-evals/slice-matrix/v1';

export interface SliceTrialRecord {
  task_id: string;
  slice: string;
  /** Binary pass/fail outcome for this trial. */
  correct: boolean;
  /** Optional trial index for multi-trial runs. */
  trial?: number;
  /** Measured latency in milliseconds for this trial. */
  latency_ms: number;
  /** Unit cost in USD for this trial, or null when keyless. */
  cost_usd: number | null;
}

export interface SliceMatrixRow {
  slice: string;
  /** Unique tasks in this slice. */
  n: number;
  total_trials: number;
  trials_per_task_min: number;
  trials_per_task_max: number;
  pass_at_1: number;
  /** Populated when multi-trial (trials_per_task_max > 1); unbiased requires trials_per_task_min >= k. */
  pass_hat_k: {
    k: number;
    unbiased: number | null;
    exact_pk: number | null;
  } | null;
  mean_latency_ms: number;
  p95_latency_ms: number;
  /** Mean unit cost per task attempt (USD), or null if keyless / missing costs. */
  mean_cost_per_task_usd: number | null;
  /** Total unit cost divided by total correct trials (USD), or null if keyless or zero correct. */
  cost_per_correct_usd: number | null;
  regression: {
    status: 'pass' | 'regressed' | 'no_baseline';
    accuracy_delta_pp: number | null;
    cost_delta_pct: number | null;
    latency_delta_pct: number | null;
    alerts: SliceRegressionAlert[];
  };
}

export interface SliceMatrixReport {
  schema: typeof SLICE_MATRIX_SCHEMA;
  label?: string;
  k: number;
  thresholds: RegressionThresholds;
  passed: boolean;
  alerts: SliceRegressionAlert[];
  slices: SliceMatrixRow[];
  overall: SliceMatrixRow;
}

export interface BuildSliceMatrixOptions {
  label?: string;
  k?: number;
  baselines?: Readonly<Record<string, SliceBaseline>>;
  thresholds?: RegressionThresholds;
}

/** Deterministic nearest-rank percentile (e.g. p = 0.95 -> sorted[ceil(0.95 * len) - 1]). */
export function nearestRankPercentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error('nearestRankPercentile requires at least one value');
  if (!Number.isFinite(p) || p <= 0 || p > 1) {
    throw new Error(`percentile p must be in (0, 1], got ${p}`);
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1));
  return sorted[idx]!;
}

function roundTo(n: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((n + Number.EPSILON) * factor) / factor;
}

interface AggregatedGroup {
  row: Omit<SliceMatrixRow, 'regression'>;
  raw: {
    pass_at_1: number;
    mean_latency_ms: number;
    mean_cost_per_task_usd: number | null;
    cost_per_correct_usd: number | null;
  };
}

function aggregateGroup(
  sliceName: string,
  records: readonly SliceTrialRecord[],
  k: number,
  scopeTaskBySlice = false,
  allowMixedCostAcrossSlices = false,
): AggregatedGroup {
  if (records.length === 0) {
    throw new Error(`slice "${sliceName}" has zero records`);
  }

  const byTask = new Map<string, { successes: number; trials: number; seenTrials: Set<number> }>();
  const latencies: number[] = [];
  let hasAnyNullCost = false;
  let hasAnyNumericCost = false;
  let totalCost = 0;
  let totalCorrect = 0;

  for (const r of records) {
    if (typeof r.task_id !== 'string' || r.task_id.trim().length === 0) {
      throw new Error(`slice "${sliceName}" contains record with empty task_id`);
    }
    if (typeof r.correct !== 'boolean') {
      throw new Error(`slice "${sliceName}" task ${r.task_id} has non-boolean correct flag`);
    }
    if (r.trial !== undefined && (!Number.isInteger(r.trial) || r.trial < 0)) {
      throw new Error(`slice "${sliceName}" task ${r.task_id} has invalid trial index: ${String(r.trial)}`);
    }
    if (typeof r.latency_ms !== 'number' || !Number.isFinite(r.latency_ms) || r.latency_ms < 0) {
      throw new Error(`slice "${sliceName}" task ${r.task_id} has invalid latency_ms: ${String(r.latency_ms)}`);
    }
    if (r.cost_usd !== null) {
      if (typeof r.cost_usd !== 'number' || !Number.isFinite(r.cost_usd) || r.cost_usd < 0) {
        throw new Error(`slice "${sliceName}" task ${r.task_id} has invalid cost_usd: ${String(r.cost_usd)}`);
      }
      hasAnyNumericCost = true;
      totalCost += r.cost_usd;
    } else {
      hasAnyNullCost = true;
    }

    latencies.push(r.latency_ms);
    if (r.correct) totalCorrect += 1;

    const taskKey = scopeTaskBySlice ? `${r.slice}\0${r.task_id}` : r.task_id;
    let entry = byTask.get(taskKey);
    if (!entry) {
      entry = { successes: 0, trials: 0, seenTrials: new Set<number>() };
      byTask.set(taskKey, entry);
    }
    if (r.trial !== undefined) {
      if (entry.seenTrials.has(r.trial)) {
        throw new Error(`slice "${r.slice}" task ${r.task_id} has duplicate trial index ${r.trial}`);
      }
      entry.seenTrials.add(r.trial);
    }
    entry.trials += 1;
    if (r.correct) entry.successes += 1;
  }
  if (hasAnyNullCost && hasAnyNumericCost && !allowMixedCostAcrossSlices) {
    throw new Error(`slice "${sliceName}" mixes null and numeric cost_usd values (partial cost logging is refused)`);
  }

  const tasks = [...byTask.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, v]) => v);
  const n = tasks.length;
  const minTrials = Math.min(...tasks.map(t => t.trials));
  const maxTrials = Math.max(...tasks.map(t => t.trials));

  const pass1 = tasks.reduce((s, t) => s + taskPassAt1(t.successes, t.trials), 0) / n;

  let passHatK: SliceMatrixRow['pass_hat_k'] = null;
  if (maxTrials > 1) {
    const unbiased = minTrials >= k
      ? tasks.reduce((s, t) => s + taskPassHatKUnbiased(t.successes, t.trials, k), 0) / n
      : null;
    const exactPk = tasks.reduce((s, t) => s + taskPassHatKExact(t.successes, t.trials, k), 0) / n;
    passHatK = {
      k,
      unbiased: unbiased === null ? null : roundTo(unbiased, 6),
      exact_pk: roundTo(exactPk, 6),
    };
  }

  const meanLatency = latencies.reduce((s, x) => s + x, 0) / latencies.length;
  const p95Latency = nearestRankPercentile(latencies, 0.95);

  const rawMeanCostPerTask = hasAnyNullCost ? null : totalCost / records.length;
  const rawCostPerCorrect = hasAnyNullCost || totalCorrect === 0 ? null : totalCost / totalCorrect;

  return {
    row: {
      slice: sliceName,
      n,
      total_trials: records.length,
      trials_per_task_min: minTrials,
      trials_per_task_max: maxTrials,
      pass_at_1: roundTo(pass1, 6),
      pass_hat_k: passHatK,
      mean_latency_ms: roundTo(meanLatency, 2),
      p95_latency_ms: roundTo(p95Latency, 2),
      mean_cost_per_task_usd: rawMeanCostPerTask === null ? null : roundTo(rawMeanCostPerTask, 6),
      cost_per_correct_usd: rawCostPerCorrect === null ? null : roundTo(rawCostPerCorrect, 6),
    },
    raw: {
      pass_at_1: pass1,
      mean_latency_ms: meanLatency,
      mean_cost_per_task_usd: rawMeanCostPerTask,
      cost_per_correct_usd: rawCostPerCorrect,
    },
  };
}

/**
 * Build a deterministic per-slice capability x cost x latency matrix.
 * Slice ordering is strictly lexicographical so input row order never changes output.
 */
export function buildSliceMatrix(
  records: readonly SliceTrialRecord[],
  options: BuildSliceMatrixOptions = {},
): SliceMatrixReport {
  if (records.length === 0) {
    throw new Error('buildSliceMatrix requires at least one record');
  }
  const k = options.k ?? DEFAULT_PASS_HAT_K;
  if (!Number.isInteger(k) || k < 1) {
    throw new Error(`k must be an integer >= 1, got ${k}`);
  }
  const thresholds = options.thresholds ?? DEFAULT_REGRESSION_THRESHOLDS;
  assertValidRegressionThresholds(thresholds);

  const hasBaselines = options.baselines !== undefined;
  if (hasBaselines) {
    if (!options.baselines || typeof options.baselines !== 'object' || Array.isArray(options.baselines) || Object.keys(options.baselines).length === 0) {
      throw new Error('buildSliceMatrix baselines must be a non-empty object when provided');
    }
  }

  const grouped = new Map<string, SliceTrialRecord[]>();
  for (const r of records) {
    if (typeof r.slice !== 'string' || r.slice.trim().length === 0) {
      throw new Error(`record ${r.task_id} requires a non-empty slice name`);
    }
    const list = grouped.get(r.slice);
    if (list) list.push(r);
    else grouped.set(r.slice, [r]);
  }

  const sliceNames = [...grouped.keys()].sort();
  const aggRows = sliceNames.map(name => aggregateGroup(name, grouped.get(name)!, k));
  const aggOverall = aggregateGroup('ALL', records, k, true, true);

  // Compare using unrounded measured metrics so rounding never hides a >20% spike or >2% drop
  const observedMap: Record<string, SliceObserved> = {};
  for (const agg of aggRows) {
    observedMap[agg.row.slice] = {
      rate: agg.raw.pass_at_1,
      n: agg.row.n,
      usd_per_correct: agg.raw.cost_per_correct_usd,
      usd_per_task: agg.raw.mean_cost_per_task_usd,
      mean_latency_ms: agg.raw.mean_latency_ms,
    };
  }

  let allAlerts: SliceRegressionAlert[] = [];
  const regBySlice = new Map<string, SliceMatrixRow['regression']>();

  if (hasBaselines) {
    const cmp = compareRegressionRun(options.baselines!, observedMap, thresholds);
    allAlerts = cmp.alerts;
    for (const s of cmp.slices) {
      regBySlice.set(s.slice, {
        status: s.regressed ? 'regressed' : 'pass',
        accuracy_delta_pp: s.accuracy_delta_pp === null ? null : roundTo(s.accuracy_delta_pp, 3),
        cost_delta_pct: s.cost_delta_pct === null || !Number.isFinite(s.cost_delta_pct)
          ? s.cost_delta_pct
          : roundTo(s.cost_delta_pct, 2),
        latency_delta_pct: s.latency_delta_pct === null || !Number.isFinite(s.latency_delta_pct)
          ? s.latency_delta_pct
          : roundTo(s.latency_delta_pct, 2),
        alerts: s.alerts,
      });
    }
  }

  const rows: SliceMatrixRow[] = aggRows.map(({ row }) => ({
    ...row,
    regression: regBySlice.get(row.slice) ?? {
      status: 'no_baseline',
      accuracy_delta_pp: null,
      cost_delta_pct: null,
      latency_delta_pct: null,
      alerts: [],
    },
  }));

  const overall: SliceMatrixRow = {
    ...aggOverall.row,
    regression: hasBaselines
      ? {
          status: allAlerts.length > 0 ? 'regressed' : 'pass',
          accuracy_delta_pp: null,
          cost_delta_pct: null,
          latency_delta_pct: null,
          alerts: allAlerts,
        }
      : {
          status: 'no_baseline',
          accuracy_delta_pp: null,
          cost_delta_pct: null,
          latency_delta_pct: null,
          alerts: [],
        },
  };

  return {
    schema: SLICE_MATRIX_SCHEMA,
    ...(options.label ? { label: options.label } : {}),
    k,
    thresholds,
    passed: allAlerts.length === 0,
    alerts: allAlerts,
    slices: rows,
    overall,
  };
}

function fmtRate(rate: number | null): string {
  if (rate === null) return '—';
  return `${(rate * 100).toFixed(1)}%`;
}

function fmtMs(ms: number): string {
  return ms.toFixed(0);
}

function fmtUsd(usd: number | null): string {
  if (usd === null) return '—';
  return `$${usd.toFixed(4)}`;
}

function fmtStatus(reg: SliceMatrixRow['regression']): string {
  if (reg.status === 'no_baseline') return '—';
  if (reg.status === 'pass') return 'PASS';
  const tags = [...new Set(reg.alerts.map(a => a.kind))].join(', ');
  return `REGRESSED (${tags})`;
}

/** Deterministic Markdown table for the capability x cost x latency matrix. */
export function formatSliceMatrixMarkdown(report: SliceMatrixReport): string {
  const k = report.k;
  const lines = [
    `| Slice | n | pass@1 | pass^${k} | Mean ms | p95 ms | $/task | $/correct | Regression |`,
    '|---|---:|---:|---:|---:|---:|---:|---:|---|',
  ];

  const renderRow = (row: SliceMatrixRow, bold: boolean): string => {
    const wrap = (s: string) => (bold ? `**${s}**` : s);
    const passHatStr = row.pass_hat_k === null
      ? '—'
      : row.pass_hat_k.unbiased !== null
        ? fmtRate(row.pass_hat_k.unbiased)
        : `${fmtRate(row.pass_hat_k.exact_pk)} (p^${k})`;
    return `| ${[
      wrap(row.slice),
      wrap(String(row.n)),
      wrap(fmtRate(row.pass_at_1)),
      wrap(passHatStr),
      wrap(fmtMs(row.mean_latency_ms)),
      wrap(fmtMs(row.p95_latency_ms)),
      wrap(fmtUsd(row.mean_cost_per_task_usd)),
      wrap(fmtUsd(row.cost_per_correct_usd)),
      wrap(fmtStatus(row.regression)),
    ].join(' | ')} |`;
  };

  for (const row of report.slices) lines.push(renderRow(row, false));
  lines.push(renderRow(report.overall, true));
  return lines.join('\n');
}

/** Deterministic canonical JSON output for a slice matrix report. */
export function formatSliceMatrixJson(report: SliceMatrixReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

export function loadSliceRecords(filePath: string): SliceTrialRecord[] {
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    return JSON.parse(raw) as SliceTrialRecord[];
  }
  return raw.split('\n').filter(line => line.trim().length > 0).map(line => JSON.parse(line) as SliceTrialRecord);
}

// ─── CLI ─────────────────────────────────────────────────────────────

function argValue(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const inputPath = argValue(argv, '--input');
  if (!inputPath) {
    console.error('usage: bun eval/runner/slice-matrix.ts --input <records.json|jsonl> [--baseline <baseline.json>] [--k 3] [--format markdown|json|both]');
    process.exit(2);
  }
  const baselinePath = argValue(argv, '--baseline');
  const kArg = argValue(argv, '--k');
  const k = kArg !== undefined ? Number(kArg) : DEFAULT_PASS_HAT_K;
  const format = argValue(argv, '--format') ?? 'markdown';

  const records = loadSliceRecords(inputPath);
  const baselines = baselinePath
    ? (JSON.parse(readFileSync(baselinePath, 'utf8')) as Record<string, SliceBaseline>)
    : undefined;

  const explicitRegistry = argValue(argv, '--registry');
  const registryPath = explicitRegistry ?? DEFAULT_LANES_REGISTRY_PATH;
  if (explicitRegistry && !existsSync(explicitRegistry)) {
    console.error(`[slice-matrix] explicit --registry path not found: ${explicitRegistry}`);
    process.exit(2);
  }
  let thresholds = DEFAULT_REGRESSION_THRESHOLDS;
  if (explicitRegistry || existsSync(registryPath)) {
    const reg = loadLaneRegistry(registryPath);
    const val = validateLaneRegistry(reg, { checkFilesOnDisk: false, checkCategoryRefs: false });
    if (!val.valid) {
      console.error(`[slice-matrix] invalid registry ${registryPath}: ${val.errors.join('; ')}`);
      process.exit(1);
    }
    thresholds = policyToRegressionThresholds(reg.policy);
  }
  const report = buildSliceMatrix(records, { k, baselines, thresholds });
  if (format === 'json') {
    process.stdout.write(formatSliceMatrixJson(report));
  } else if (format === 'both') {
    console.log(formatSliceMatrixMarkdown(report));
    console.log('');
    process.stdout.write(formatSliceMatrixJson(report));
  } else if (format === 'markdown') {
    console.log(formatSliceMatrixMarkdown(report));
  } else {
    console.error(`unknown --format "${format}" (expected markdown, json, or both)`);
    process.exit(2);
  }
  process.exit(report.passed ? 0 : 1);
}
