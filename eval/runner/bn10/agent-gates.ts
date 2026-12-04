/**
 * Amendment A1 analysis and readiness gates for the BEAM-10M 40-turn gbrain-agent campaign
 * (docs/benchmarks/2026-12-01-beam10m-agent-preregistration.md, Amendment A1, GST-4551):
 *
 *   1. Exact df = g - 1 (df = 9 at 10 clusters) Student-t 95% cluster confidence intervals and
 *      optional restricted wild cluster bootstrap-t (Webb weights) sensitivity, replacing the
 *      under-covering (~90.4%) 10-cluster percentile bootstrap for primary superiority and
 *      -5.0 pp non-inferiority decisions.
 *   2. Clean separation between the <$25 R139 Stage-0 mechanical smoke (stage0-smoke.ts --limit 6)
 *      and the 10-question R111 per-arm pilot completeness validator (evaluateR111Pilot).
 *   3. Exact non-inferiority power calculation at true parity (delta = 0, SE = 3.18 pp, -5.0 pp
 *      margin, df = 9), documenting the ~25%-35% power regime on 10 clusters.
 *   4. Fail-closed binary Cohen's kappa >= 0.60 gate for BEAM event_ordering equivalence calls
 *      under R138 3-family blind model-panel voting, with an explicit sample-size limitation note
 *      whenever decided public dev equivalence pairs fall below 100.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { AnswerRecord, JudgmentRecord } from '../memory-qa/records.ts';
import { studentTQuantile } from '../memory-proof-wave/ni-stats.ts';
import { cohenKappa, passesKappa, type KappaResult } from '../stats/agreement.ts';
import { clusteredPairedDelta, type PairedDelta, type PairedItem } from '../stats/paired.ts';
import {
  CANT_TELL,
  majority,
  PANEL_DISCLOSURE,
  PANEL_KAPPA_MIN,
  PANEL_MAX_DROP_SHARE,
  PANEL_MAX_FAILED_SHARE,
  PANEL_MIN_LABELS,
  panelDropRate,
  panelFor,
  type PanelForOptions,
  type PanelLabel,
  type PanelMember,
  type PanelTask,
} from '../stats/panel.ts';
import { prepare, wildRestrictedInterval, type ClusterRow } from '../stats/wild-cluster.ts';
import { GBRAIN_AGENT_F6_TOOLS } from '../systems/gbrain-agent.ts';
import type { BrainSnapshotProvenance } from '../q1/cell.ts';

// ─── 1. Exact df = g - 1 Student-t cluster CI & primary decision ─────

export const BN10_AGENT_SCHEDULED_QUESTIONS = 199;
export const BN10_AGENT_MIN_SCORED_PAIRS = 190;
/** -5.0 percentage points in 0..1 score units. */
export const BN10_AGENT_NI_MARGIN = -0.05;
export const BN10_AGENT_CI_SEED = 20261201;
export const BN10_AGENT_CI_DRAWS = 9999;

export interface StudentTClusterInterval {
  method: 'student-t-cluster';
  df: number;
  alpha: number;
  t_crit: number;
  ci95: [number, number];
}

/**
 * Exact two-sided (1 - alpha) Student-t interval on g conversation clusters (df = g - 1):
 * delta +/- t_{1 - alpha/2, g - 1} * SE_cluster. Returns null with fewer than 2 clusters
 * or a non-finite cluster SE (fail-closed).
 */
export function studentTClusterCi(
  paired: Pick<PairedDelta, 'n_clusters' | 'delta' | 'se_cluster'>,
  alpha = 0.05,
): StudentTClusterInterval | null {
  if (!(alpha > 0 && alpha < 1)) throw new Error(`alpha must be in (0, 1), got ${alpha}`);
  if (!Number.isInteger(paired.n_clusters) || paired.n_clusters < 2) return null;
  if (paired.se_cluster === null || !Number.isFinite(paired.se_cluster) || !Number.isFinite(paired.delta)) return null;
  const df = paired.n_clusters - 1;
  const tCrit = studentTQuantile(1 - alpha / 2, df);
  const half = tCrit * paired.se_cluster;
  return {
    method: 'student-t-cluster',
    df,
    alpha,
    t_crit: tCrit,
    ci95: [paired.delta - half, paired.delta + half],
  };
}

export interface WildBootstrapTInterval {
  method: 'wild-cluster-bootstrap-t-webb';
  draws: number;
  seed: number;
  alpha: number;
  ci95: [number, number];
}

/** Restricted wild cluster bootstrap-t interval (Webb 6-point weights) over conversation clusters. */
export function wildBootstrapTClusterCi(
  pairs: readonly PairedItem[],
  opts: { seed?: number; draws?: number; alpha?: number } = {},
): WildBootstrapTInterval | null {
  const byCluster = new Map<string, { n: number; sum: number }>();
  for (const p of pairs) {
    const cur = byCluster.get(p.cluster) ?? { n: 0, sum: 0 };
    cur.n += 1;
    cur.sum += p.b - p.a;
    byCluster.set(p.cluster, cur);
  }
  if (byCluster.size < 2) return null;
  const rows: ClusterRow[] = [...byCluster.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([id, c]) => ({ id, stratum: 's1', n: c.n, sum: c.sum }));
  const draws = opts.draws ?? BN10_AGENT_CI_DRAWS;
  const seed = opts.seed ?? BN10_AGENT_CI_SEED;
  const alpha = opts.alpha ?? 0.05;
  const ci95 = wildRestrictedInterval(prepare(rows), { draws, seed, weights: 'webb', alpha });
  return { method: 'wild-cluster-bootstrap-t-webb', draws, seed, alpha, ci95 };
}

export type PrimaryDecisionVerdict = 'win' | 'non_inferior' | 'unresolved' | 'loss' | 'incomplete';

export interface PrimaryDecisionResult {
  verdict: PrimaryDecisionVerdict;
  n_pairs: number;
  n_clusters: number;
  min_pairs_required: number;
  ni_margin: number;
  delta: number;
  se_cluster: number | null;
  primary_ci: StudentTClusterInterval | null;
  percentile_bootstrap_ci95: [number, number] | null;
  wild_bootstrap_t_ci: WildBootstrapTInterval | null;
  p_two_sided_sign_flip: number;
  reasons: string[];
}

/**
 * Evaluates the BEAM-10M 40-turn gbrain-agent primary paired contrast (whole-agent minus
 * baseline-file-agent) using Amendment A1's exact df = g - 1 Student-t 95% cluster interval.
 */
export function evaluateBn10AgentPrimaryDecision(
  pairs: readonly PairedItem[],
  opts: {
    minPairs?: number;
    minClusters?: number;
    expectedQuestionIds?: ReadonlySet<string>;
    niMargin?: number;
    alpha?: number;
    seed?: number;
    draws?: number;
    includeWildSensitivity?: boolean;
  } = {},
): PrimaryDecisionResult {
  const minPairs = opts.minPairs ?? BN10_AGENT_MIN_SCORED_PAIRS;
  const minClusters = opts.minClusters ?? 10;
  const niMargin = opts.niMargin ?? BN10_AGENT_NI_MARGIN;
  const alpha = opts.alpha ?? 0.05;
  const seed = opts.seed ?? BN10_AGENT_CI_SEED;
  const draws = opts.draws ?? BN10_AGENT_CI_DRAWS;
  const paired = clusteredPairedDelta(pairs, { seed, draws });
  const primaryCi = studentTClusterCi(paired, alpha);
  const wildCi = opts.includeWildSensitivity ? wildBootstrapTClusterCi(pairs, { seed, draws, alpha }) : null;
  const reasons: string[] = [];
  const seenIds = new Set<string>();
  let duplicateIds = 0;
  let unexpectedIds = 0;
  for (const p of pairs) {
    if (seenIds.has(p.id)) duplicateIds++;
    else seenIds.add(p.id);
    if (opts.expectedQuestionIds && !opts.expectedQuestionIds.has(p.id)) unexpectedIds++;
  }
  if (duplicateIds > 0) {
    reasons.push(`duplicate question_id rows in paired input (${duplicateIds} duplicate(s) across ${pairs.length} rows)`);
  }
  if (unexpectedIds > 0) {
    reasons.push(`unexpected question_id rows outside schedule (${unexpectedIds} unexpected)`);
  }
  if (seenIds.size < minPairs) {
    reasons.push(`unique scored pairs ${seenIds.size} < required minimum ${minPairs} of ${BN10_AGENT_SCHEDULED_QUESTIONS}`);
  }
  if (paired.n_clusters < minClusters) {
    reasons.push(`distinct conversation clusters ${paired.n_clusters} < required minimum ${minClusters}`);
  }
  if (!primaryCi) {
    reasons.push(`exact Student-t cluster CI unavailable (n_clusters=${paired.n_clusters}, se_cluster=${paired.se_cluster})`);
  }
  let verdict: PrimaryDecisionVerdict;
  if (reasons.length > 0 || !primaryCi) {
    verdict = 'incomplete';
  } else {
    const [lo, hi] = primaryCi.ci95;
    if (lo > 0) verdict = 'win';
    else if (hi < 0) verdict = 'loss';
    else if (lo > niMargin) verdict = 'non_inferior';
    else verdict = 'unresolved';
  }
  return {
    verdict,
    n_pairs: paired.n_pairs,
    n_clusters: paired.n_clusters,
    min_pairs_required: minPairs,
    ni_margin: niMargin,
    delta: paired.delta,
    se_cluster: paired.se_cluster,
    primary_ci: primaryCi,
    percentile_bootstrap_ci95: paired.ci95,
    wild_bootstrap_t_ci: wildCi,
    p_two_sided_sign_flip: paired.p_two_sided,
    reasons,
  };
}

// ─── 2. R111 10-Q pilot completeness (separate from <$25 Stage-0) ────

export const STAGE0_RECOMMENDED_LIMIT = 6;
export const R111_PILOT_EXPECTED_QUESTIONS = 10;
const GBRAIN_TOOL_SET = new Set<string>(GBRAIN_AGENT_F6_TOOLS);

function readNdjsonChecked<T>(path: string): { rows: T[]; corruptLines: number } {
  if (!existsSync(path)) return { rows: [], corruptLines: 0 };
  const rows: T[] = [];
  let corruptLines = 0;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try { rows.push(JSON.parse(trimmed) as T); } catch { corruptLines++; }
  }
  return { rows, corruptLines };
}

function hasSucceededGbrainTool(a: AnswerRecord): boolean {
  return Object.entries(a.tool_calls ?? {}).some(([name, c]) => GBRAIN_TOOL_SET.has(name) && c.calls > (c.failed ?? 0));
}

export interface R111PilotOptions {
  expectedReaders: readonly string[];
  expectedQuestions?: number;
  requireGbrainTools: boolean;
  minToolActivation?: number;
  requireDescriptiveViewOff?: boolean;
  requireSnapshotReuse?: boolean;
  expectedSourceCellId?: string;
  expectedSnapshotSha256?: string;
}

export interface R111PilotReport {
  passes: boolean;
  verdict: 'PASS' | 'FAIL';
  expected_questions: number;
  expected_readers: string[];
  gates: {
    all_receipts_complete: boolean;
    descriptive_view_off: boolean;
    per_reader_complete: boolean;
    f6_build_ok: boolean | null;
    tool_activation_ge_min: boolean | null;
    snapshot_reuse_verified: boolean | null;
  };
  per_reader: Record<string, {
    answers: number;
    scored: number;
    gating_judged: number;
    with_gbrain_tool_call: number;
    unforced_tool_activation_rate: number | null;
  }>;
  f6_build: Record<string, unknown> | null;
  brain_snapshot: BrainSnapshotProvenance | null;
  reasons: string[];
}

/**
 * Evaluates a 10-question R111 per-arm pilot produced by `cell.ts run` cleanly apart from the
 * <$25 R139 Stage-0 smoke runner (`stage0-smoke.ts --limit 6`). Fails closed on incomplete
 * receipts, coupled canonical judging, missing gating judgments, failed F6 build, low tool
 * activation, or missing/mismatched read-only brain-snapshot provenance.
 */
export function evaluateR111Pilot(cellOutDir: string, opts: R111PilotOptions): R111PilotReport {
  const root = resolve(cellOutDir);
  const expectedQuestions = opts.expectedQuestions ?? R111_PILOT_EXPECTED_QUESTIONS;
  const minActivation = opts.minToolActivation ?? 0.5;
  const requireDescOff = opts.requireDescriptiveViewOff ?? true;
  const expectedReaders = [...opts.expectedReaders];
  const reasons: string[] = [];

  const cellsDir = join(root, 'cells');
  const answers: AnswerRecord[] = [];
  const judgments: JudgmentRecord[] = [];
  const runCellIds = new Set<string>();
  let cellDirs = 0;
  let corruptLines = 0;
  let allReceiptsComplete = true;
  let descriptiveViewOff = true;

  if (!existsSync(cellsDir)) {
    allReceiptsComplete = false;
    reasons.push(`cells directory missing at ${cellsDir}`);
  } else {
    const entries = readdirSync(cellsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    if (!entries.length) {
      allReceiptsComplete = false;
      reasons.push('no arm directories found under cells/');
    }
    for (const d of entries) {
      cellDirs++;
      const a = readNdjsonChecked<AnswerRecord>(join(cellsDir, d, 'answers.ndjson'));
      const j = readNdjsonChecked<JudgmentRecord>(join(cellsDir, d, 'judgments.ndjson'));
      answers.push(...a.rows);
      judgments.push(...j.rows);
      corruptLines += a.corruptLines + j.corruptLines;
      const receiptPath = join(cellsDir, d, 'receipt.json');
      if (!existsSync(receiptPath)) {
        allReceiptsComplete = false;
        reasons.push(`missing receipt.json in cells/${d}`);
        continue;
      }
      try {
        const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
          run_cell?: string;
          run_status?: string;
          stopped?: string | null;
          instrument?: { judge?: string | null };
        };
        if (typeof receipt.run_cell === 'string' && receipt.run_cell) runCellIds.add(receipt.run_cell);
        if (receipt.run_status !== 'complete') {
          allReceiptsComplete = false;
          reasons.push(`cells/${d} run_status=${JSON.stringify(receipt.run_status)} (expected "complete")`);
        }
        if (receipt.stopped) {
          allReceiptsComplete = false;
          reasons.push(`cells/${d} stopped: ${receipt.stopped}`);
        }
        if (requireDescOff && receipt.instrument?.judge !== null) {
          descriptiveViewOff = false;
          reasons.push(`cells/${d} coupled canonical judge ${JSON.stringify(receipt.instrument?.judge)} (expected descriptive_view: false)`);
        }
      } catch {
        allReceiptsComplete = false;
        reasons.push(`unreadable receipt.json in cells/${d}`);
      }
    }
  }
  if (corruptLines > 0) {
    allReceiptsComplete = false;
    reasons.push(`${corruptLines} corrupt NDJSON line(s) in pilot output`);
  }
  if (cellDirs === 0) allReceiptsComplete = false;

  let f6Build: Record<string, unknown> | null = null;
  let brainSnapshot: BrainSnapshotProvenance | null = null;
  const runsDir = join(root, 'runs');
  if (existsSync(runsDir)) {
    const runDirs = readdirSync(runsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
    const scopedDirs = runCellIds.size ? runDirs.filter(d => runCellIds.has(d)) : runDirs;
    for (const d of scopedDirs) {
      const ev = readNdjsonChecked<{
        event?: string;
        ingest?: { finish?: { f6_build?: Record<string, unknown> } };
        brain_snapshot?: BrainSnapshotProvenance;
      }>(join(runsDir, d, 'realizations.ndjson'));
      corruptLines += ev.corruptLines;
      if (ev.corruptLines > 0) {
        allReceiptsComplete = false;
        reasons.push(`${ev.corruptLines} corrupt line(s) in runs/${d}/realizations.ndjson`);
      }
      for (const e of ev.rows) {
        if (e.event === 'ingested') {
          if (e.ingest?.finish?.f6_build) f6Build = e.ingest.finish.f6_build;
          if (e.brain_snapshot) brainSnapshot = e.brain_snapshot;
        }
      }
    }
  }

  let perReaderComplete = expectedReaders.length > 0;
  let toolActivationOk: boolean | null = opts.requireGbrainTools ? true : null;
  if (!expectedReaders.length) reasons.push('expectedReaders must be non-empty');

  const perReader: R111PilotReport['per_reader'] = {};
  for (const r of expectedReaders) {
    // Deduplicate by question_id (taking the latest record per question) so duplicate rows never inflate completeness.
    const latestByQuestion = new Map<string, AnswerRecord>();
    for (const a of answers) {
      if (a.reader !== r) continue;
      latestByQuestion.set(a.question_id ?? a.answer_id, a);
    }
    const sub = [...latestByQuestion.values()];
    const scored = sub.filter(a => a.outcome === 'scored');
    const scoredIds = new Set(scored.map(a => a.answer_id));
    const judgedIds = new Set(
      judgments
        .filter(j => scoredIds.has(j.answer_id) && j.outcome === 'scored' && typeof j.score === 'number' && j.view === 'gating')
        .map(j => j.answer_id),
    );
    const used = sub.filter(hasSucceededGbrainTool).length;
    const rate = sub.length ? Math.round((used / sub.length) * 10000) / 10000 : null;
    perReader[r] = {
      answers: sub.length,
      scored: scored.length,
      gating_judged: judgedIds.size,
      with_gbrain_tool_call: used,
      unforced_tool_activation_rate: rate,
    };
    if (sub.length === 0) {
      perReaderComplete = false;
      reasons.push(`reader ${r} recorded 0 answers`);
    } else {
      if (scored.length < expectedQuestions || scored.length < sub.length) {
        perReaderComplete = false;
        reasons.push(`reader ${r} scored ${scored.length}/${sub.length} (expected ${expectedQuestions} complete answers)`);
      }
      if (judgedIds.size < scored.length) {
        perReaderComplete = false;
        reasons.push(`reader ${r} has ${judgedIds.size}/${scored.length} scored gating judgments`);
      }
      if (opts.requireGbrainTools && (rate === null || rate < minActivation)) {
        toolActivationOk = false;
        reasons.push(`reader ${r} unforced gbrain tool activation ${rate ?? 'n/a'} < ${minActivation}`);
      }
    }
  }

  let f6BuildOk: boolean | null = null;
  if (opts.requireGbrainTools) {
    const factsInserted = Number((f6Build?.totals as { facts_inserted?: unknown } | undefined)?.facts_inserted ?? 0);
    f6BuildOk = f6Build?.ok === true && Number.isFinite(factsInserted) && factsInserted > 0;
    if (!f6BuildOk) {
      reasons.push(`F6 build did not verify ok=true with facts_inserted > 0 (ok=${String(f6Build?.ok)}, facts_inserted=${factsInserted})`);
    }
  }

  let snapshotReuseVerified: boolean | null = null;
  if (opts.requireSnapshotReuse) {
    snapshotReuseVerified = true;
    if (!brainSnapshot || brainSnapshot.mode !== 'read-only-reuse') {
      snapshotReuseVerified = false;
      reasons.push('missing read-only-reuse brain_snapshot provenance on realization');
    } else {
      if (f6Build?.reused_snapshot !== true) {
        snapshotReuseVerified = false;
        reasons.push('f6_build.reused_snapshot is not true on snapshot-reusing pilot');
      }
      if (opts.expectedSourceCellId && brainSnapshot.source_cell_id !== opts.expectedSourceCellId) {
        snapshotReuseVerified = false;
        reasons.push(`brain_snapshot source_cell_id ${brainSnapshot.source_cell_id} != expected ${opts.expectedSourceCellId}`);
      }
      if (opts.expectedSnapshotSha256 && brainSnapshot.snapshot_sha256 !== opts.expectedSnapshotSha256) {
        snapshotReuseVerified = false;
        reasons.push(`brain_snapshot sha256 ${brainSnapshot.snapshot_sha256.slice(0, 12)} != expected ${opts.expectedSnapshotSha256.slice(0, 12)}`);
      }
    }
  }

  const passes = reasons.length === 0;
  return {
    passes,
    verdict: passes ? 'PASS' : 'FAIL',
    expected_questions: expectedQuestions,
    expected_readers: expectedReaders,
    gates: {
      all_receipts_complete: allReceiptsComplete,
      descriptive_view_off: descriptiveViewOff,
      per_reader_complete: perReaderComplete,
      f6_build_ok: f6BuildOk,
      tool_activation_ge_min: toolActivationOk,
      snapshot_reuse_verified: snapshotReuseVerified,
    },
    per_reader: perReader,
    f6_build: f6Build,
    brain_snapshot: brainSnapshot,
    reasons,
  };
}

// ─── 3. Exact non-inferiority power at true parity (delta = 0) ───────

function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-a * a);
  return sign * y;
}

function normalCdf(z: number): number {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}

function logGamma(z: number): number {
  const c = [
    76.18009172947146, -86.50532032941677, 24.01409824083091,
    -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5,
  ];
  let x = z, y = z, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (let j = 0; j < c.length; j++) ser += c[j] / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}

/** Exact survival P(T > crit) for noncentral-t(df, ncp) via Simpson integration over chi-square(df). */
function noncentralTSurvival(crit: number, df: number, ncp: number): number {
  const k = df / 2;
  const logG = logGamma(k);
  const a = 1e-6;
  const b = Math.max(60, df * 6);
  const steps = 4000;
  const h = (b - a) / steps;
  const f = (u: number) => {
    const v = 2 * u;
    const pdf = Math.exp((k - 1) * Math.log(u) - u - logG);
    return pdf * (1 - normalCdf(crit * Math.sqrt(v / df) - ncp));
  };
  let sum = f(a) + f(b);
  for (let i = 1; i < steps; i++) sum += (i % 2 === 1 ? 4 : 2) * f(a + i * h);
  return Math.max(0, Math.min(1, (sum * h) / 3));
}

export interface NonInferiorityPowerResult {
  df: number;
  se_pp: number;
  margin_pp: number;
  alpha: number;
  t_crit: number;
  ncp_at_parity: number;
  power_noncentral_t: number;
  power_fixed_se_t: number;
  power_normal_z: number;
  delta_for_80pct_power_pp: number;
}

/**
 * Exact non-inferiority power at true parity (delta = 0) for declaring non-inferiority via the
 * two-sided (1 - alpha) Student-t cluster interval lower bound > -margin_pp (Opus Round-2 note 3).
 */
export function nonInferiorityPowerAtParity(opts: {
  df?: number;
  sePp?: number;
  marginPp?: number;
  alpha?: number;
} = {}): NonInferiorityPowerResult {
  const df = opts.df ?? 9;
  const sePp = opts.sePp ?? 3.18;
  const marginPp = opts.marginPp ?? 5.0;
  const alpha = opts.alpha ?? 0.05;
  if (!(df >= 1) || !(sePp > 0) || !(marginPp > 0) || !(alpha > 0 && alpha < 1)) {
    throw new Error('nonInferiorityPowerAtParity requires positive df, sePp, marginPp and alpha in (0, 1)');
  }
  const tCrit = studentTQuantile(1 - alpha / 2, df);
  const ncp = marginPp / sePp;
  const powerNoncentralT = noncentralTSurvival(tCrit, df, ncp);
  const powerFixedSeT = 1 - normalCdf(tCrit - ncp);
  const powerNormalZ = 1 - normalCdf(1.959964 - ncp);
  let lo = 0;
  let hi = sePp * 10;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (noncentralTSurvival(tCrit, df, (marginPp + mid) / sePp) < 0.8) lo = mid;
    else hi = mid;
  }
  return {
    df,
    se_pp: sePp,
    margin_pp: marginPp,
    alpha,
    t_crit: tCrit,
    ncp_at_parity: ncp,
    power_noncentral_t: powerNoncentralT,
    power_fixed_se_t: powerFixedSeT,
    power_normal_z: powerNormalZ,
    delta_for_80pct_power_pp: (lo + hi) / 2,
  };
}

// ─── 4. Fail-closed binary kappa gate for event_ordering equivalence ─

export const EVENT_ORDERING_EQUIVALENCE_LABELS = ['yes', 'no'] as const;
export type EquivalenceLabel = (typeof EVENT_ORDERING_EQUIVALENCE_LABELS)[number];
export const EVENT_ORDERING_EQUIVALENCE_MIN_PER_CLASS = 5;
export const EVENT_ORDERING_EQUIVALENCE_MIN_DECIDED = 20;

export const EVENT_ORDERING_EQUIVALENCE_TASK: PanelTask = {
  instructions: [
    'Decide whether the two event snippets describe the SAME event or fact.',
    'Label "yes" if both snippets refer to the same event or fact (allowing paraphrases and equivalent dates/numbers), "no" if they refer to different events or facts.',
  ].join('\n'),
  labels: EVENT_ORDERING_EQUIVALENCE_LABELS,
};

export interface EventOrderingEquivalenceCheck {
  judge: string;
  voters: string[];
  families: number;
  items: number;
  decided: number;
  counted: number;
  cant_tell: number;
  drop_rate: number;
  no_verdict: number;
  failed_votes: Record<string, number>;
  kappa: KappaResult<string>;
  passes: boolean;
  failures: string[];
  sample_limited: boolean;
  limitation_note: string | null;
  disclosure: typeof PANEL_DISCLOSURE;
}

/**
 * Fail-closed binary Cohen's kappa gate for BEAM `event_ordering` equivalence calls
 * (`yes` / `no`) under R138 3-family blind model-panel voting (Opus Round-2 note 4).
 *
 * Fails closed on <3 provider families, kappa < 0.60, class_below_minimum (<5 per class),
 * single-class collapse, cant_tell drop rate > 15%, excessive failed votes/missing verdicts,
 * tampered majority labels, or fewer than minDecided (default 20) decided pairs. When decided
 * public dev equivalence pairs pass the binary kappa gate but fall below the 100-item R78
 * full-calibration floor, records an explicit `sample_limited: true` limitation note.
 */
export function checkEventOrderingEquivalence(input: {
  judge: string;
  voters: readonly PanelMember[];
  labels: readonly PanelLabel[];
  verdicts: ReadonlyMap<string, EquivalenceLabel>;
  minPerClass?: number;
  kappaMin?: number;
  minDecided?: number;
  fullCalibrationFloor?: number;
  maxDropShare?: number;
  maxFailedShare?: number;
  panelOptions?: PanelForOptions;
}): EventOrderingEquivalenceCheck {
  const minPerClass = input.minPerClass ?? EVENT_ORDERING_EQUIVALENCE_MIN_PER_CLASS;
  const kappaMin = input.kappaMin ?? PANEL_KAPPA_MIN;
  const minDecided = input.minDecided ?? EVENT_ORDERING_EQUIVALENCE_MIN_DECIDED;
  const fullFloor = input.fullCalibrationFloor ?? PANEL_MIN_LABELS;
  const maxDropShare = input.maxDropShare ?? PANEL_MAX_DROP_SHARE;
  const maxFailedShare = input.maxFailedShare ?? PANEL_MAX_FAILED_SHARE;
  const panelOptions: PanelForOptions = input.panelOptions ?? { minFamilies: 3 };
  if (!Number.isInteger(minPerClass) || minPerClass < 1) {
    throw new Error(`minPerClass must be a positive integer, got ${minPerClass}`);
  }

  const failures: string[] = [];
  let eligible: string[] = [];
  try {
    eligible = panelFor(input.judge, 'family', panelOptions).map(m => m.model);
  } catch (e) {
    failures.push(e instanceof Error ? e.message : String(e));
  }
  const seated = new Set(input.voters.map(m => m.model));
  const families = new Set(input.voters.map(m => m.family)).size;
  if (families < (panelOptions.minFamilies ?? 3)) {
    failures.push(`${families} provider family(ies) seated; R138 requires at least ${panelOptions.minFamilies ?? 3}`);
  }
  for (const m of input.voters) {
    if (!eligible.includes(m.model)) failures.push(`${m.model} is not eligible to check ${input.judge}`);
  }
  for (const model of eligible) {
    if (!seated.has(model)) failures.push(`${model} is required for ${input.judge}'s R138 panel but not seated`);
  }
  for (const model of seated) {
    if (input.voters.filter(m => m.model === model).length > 1) failures.push(`${model} is seated more than once`);
  }
  for (const model of new Set(input.labels.flatMap(l => l.votes.map(v => v.model)))) {
    if (!seated.has(model)) failures.push(`labels contain vote from unseated voter ${model}`);
  }

  let majorityMismatches = 0;
  for (const l of input.labels) {
    try {
      const expected = majority(l.votes, input.voters);
      if (l.label !== expected) majorityMismatches++;
    } catch (e) {
      failures.push(`invalid votes on item ${l.id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (majorityMismatches > 0) {
    failures.push(`${majorityMismatches} item label(s) disagree with R138 family-weighted majority`);
  }

  const failedVotes = Object.fromEntries(
    input.voters.map(m => [m.model, input.labels.filter(l => l.votes.find(v => v.model === m.model)?.label == null).length]),
  );
  for (const [model, count] of Object.entries(failedVotes)) {
    if (input.labels.length > 0 && count / input.labels.length > maxFailedShare + 1e-9) {
      failures.push(`${model} failed ${count} of ${input.labels.length} votes (above ${maxFailedShare * 100}%)`);
    }
  }

  const decided = input.labels.filter(l => l.label !== CANT_TELL);
  const cantTell = input.labels.length - decided.length;
  const dropRate = panelDropRate(input.labels);
  if (input.labels.length === 0) failures.push('no event_ordering equivalence items supplied');
  if (dropRate > maxDropShare + 1e-9) {
    failures.push(`cant_tell drop rate ${(dropRate * 100).toFixed(1)}% (${cantTell}/${input.labels.length}) exceeds ${maxDropShare * 100}%`);
  }

  const counted = decided.filter(l => input.verdicts.has(l.id));
  const noVerdict = decided.length - counted.length;
  if (decided.length > 0 && noVerdict / decided.length > maxFailedShare + 1e-9) {
    failures.push(`${input.judge} missing verdicts on ${noVerdict} of ${decided.length} decided items (above ${maxFailedShare * 100}%)`);
  }
  if (counted.length < minDecided) {
    failures.push(`${counted.length} decided equivalence pair(s) with judge verdicts; gate requires at least ${minDecided}`);
  }

  const kappa = cohenKappa(
    counted.map(l => l.label),
    counted.map(l => input.verdicts.get(l.id)!),
    { classes: EVENT_ORDERING_EQUIVALENCE_LABELS, minPerClass },
  );
  if (!passesKappa(kappa, kappaMin)) {
    failures.push(kappa.refusal ? `binary kappa refused (${kappa.refusal}): ${kappa.reason}` : `binary kappa ${kappa.kappa!.toFixed(3)} < ${kappaMin}`);
  }

  const sampleLimited = counted.length < fullFloor;
  const limitationNote = sampleLimited
    ? `event_ordering equivalence binary kappa audited on ${counted.length} decided public BEAM-1M dev pairs (below the ${fullFloor}-item R78 full-calibration floor; event_ordering is 20 of 199 S1 questions, 10.1%, so the 179-question rubric-only sensitivity row is reported beside the 199-question primary score).`
    : null;

  return {
    judge: input.judge,
    voters: input.voters.map(m => m.model),
    families,
    items: input.labels.length,
    decided: decided.length,
    counted: counted.length,
    cant_tell: cantTell,
    drop_rate: dropRate,
    no_verdict: noVerdict,
    failed_votes: failedVotes,
    kappa,
    passes: failures.length === 0,
    failures,
    sample_limited: sampleLimited,
    limitation_note: limitationNote,
    disclosure: PANEL_DISCLOSURE,
  };
}
