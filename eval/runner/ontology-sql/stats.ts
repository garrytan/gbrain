/**
 * Preregistered analysis for the ontology-sql category (docs/benchmarks/2026-11-29-ontology-sql-preregistration.md).
 *
 * Reads ScoredRow[] from score.py and produces every number the plan names, in one place so the results page
 * cannot pick its statistics after seeing the data:
 *
 *   (a) The analysis set, per model and evidence condition. A question leaves the set for every arm of that cell
 *       when any arm's latest attempt is unscored (a persistent transport or harness error, a budget refusal), has
 *       no row at all, or its gold query failed. Each drop is reported against the arm that caused it.
 *   (b) Paired differences per contrast (treatment minus control, in proportion units), pooled over datasets
 *       weighted by question, with a 10,000-resample bootstrap stratified by dataset (seeded) and exact McNemar.
 *   (c) Holm step-down across the confirmatory family on claude-opus-5-5 with evidence (P1 AO-C1, P2 AO-C2,
 *       P3a GBPLUS-C2, P3b GB-AO), always with m = 4 even when a contrast is missing; every other row (gpt-6.2-sol,
 *       particle-1, the no-evidence run) is descriptive with an unadjusted 95% interval.
 *   (d) The verdict wording, from the interval the row is read at: "helps" when the lower bound is above 0,
 *       "hurts" when the upper bound is below 0, "matches" when the whole interval lies strictly inside plus or
 *       minus 5 points (TOST at the same level), otherwise "no measurable difference at this sample size".
 *   (e) The one interim look at half the units: O'Brien-Fleming bounds |z| >= 2.80 at the look and 1.98 at the
 *       final analysis. Stop for efficacy only when every confirmatory contrast crosses 2.80, stop for futility only
 *       when conditional power under the planned effect is below 10% for every one, and nothing else. After a look
 *       the final alpha is the one the 1.98 bound spends (about 0.0477), not 0.05.
 *   (f) A cluster bootstrap by conversation for the BEAM lane's overall score (20 conversations), same wording.
 *   (g) FIXED and BROKE question lists per contrast.
 *   (h) The health gate: more than 5% no_output in an arm fails it; provider refusals are counted on their own.
 *   (i) Cost per correct answer per arm, model and evidence condition, from the metering proxy's spend records
 *       (spend.json beside each run's predictions: every attempt and every label, gbrain's Voyage requests included),
 *       with an Auto-Ontology ontology build spread evenly over the matched AO rows of every reader model that reused
 *       it on that dataset. Spend over correct answers among every scored question the spend paid for (WWI's leaked
 *       questions included, BEAVER apart). Without spend records it falls back to the usage usd fields, and says so.
 *   (j) The frozen manifest. A counted verdict needs `--manifest`: the planned confirmatory questions per dataset, the
 *       planned cells (model, evidence condition, arms, datasets) and the stratified interim schedule, written once
 *       before the counted runs by `stats.ts manifest` and committed. With it, a row outside the plan refuses
 *       (OSQL_STATS_UNPLANNED) and a planned question or arm with no row refuses the final analysis
 *       (OSQL_STATS_INCOMPLETE). The interim look reads exactly the scheduled half (OSQL_STATS_OFF_SCHEDULE otherwise)
 *       against the manifest's full size, and never runs without a manifest. Without one the report is marked
 *       "not a counted verdict". Auto-Ontology's as-shipped variant (NVIDIA's helper models) is kept out of every
 *       cell and reported apart.
 *
 * CLI (prints Markdown; refusals are typed and print a fix line):
 *   bun eval/runner/ontology-sql/stats.ts --scored <dir> [--manifest <manifest.json>] [--seed N] [--draws N]
 *       [--after-interim] [--interim --planned-effect <points>] [--beam <beam-pairs.jsonl>] [--json]
 *   bun eval/runner/ontology-sql/stats.ts manifest --tasks <tasks.jsonl> [--tasks ...] --cells <cells.json> --out <manifest.json>
 *       [--seed N] [--task-ids-dir <dir>]
 * It reads every file under <dir> whose name ends in scored.jsonl or spend.json, recursively. `manifest` writes the
 * manifest and, with --task-ids-dir, each dataset's planned and interim id lists for run.ts --task-ids and ao-arm.sh.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { clusteredPairedDelta, exactMcNemar, type PairedItem, seededRandom } from '../stats/paired.ts';
import { WWI_LEAKED_TASK_IDS } from './datasets.ts';
import { CONFIRMATORY_MODEL, MODELS_UNDER_TEST } from './models.ts';
import type { SpendRecord } from './spend.ts';
import { ARMS, type ArmId, type EvidenceCondition, type OsqlTask, type ScoredRow, type UnitOutcome } from './types.ts';

export const BOOTSTRAP_DRAWS = 10_000;
export const DEFAULT_SEED = 20261201;
export const ALPHA = 0.05;
/** Equivalence margin for "matches", in proportion units (5 points). */
export const EQUIVALENCE_MARGIN = 0.05;
export const OBF_INTERIM_Z = 2.8;
export const OBF_FINAL_Z = 1.98;
export const FUTILITY_CONDITIONAL_POWER = 0.1;
/** An arm fails the health gate when more than this share of its units ended with no output. */
export const NO_OUTPUT_LIMIT = 0.05;
export const BEAM_CONVERSATIONS = 20;

export interface Contrast { id: 'P1' | 'P2' | 'P3a' | 'P3b'; treatment: ArmId; control: ArmId }
export const CONTRASTS: readonly Contrast[] = [
  { id: 'P1', treatment: 'AO', control: 'C1' },
  { id: 'P2', treatment: 'AO', control: 'C2' },
  { id: 'P3a', treatment: 'GBPLUS', control: 'C2' },
  { id: 'P3b', treatment: 'GB', control: 'AO' },
];
export const CONFIRMATORY_EVIDENCE: EvidenceCondition = 'with-evidence';

export type StatsErrorCode = 'OSQL_STATS_BAD_ROW' | 'OSQL_STATS_DUPLICATE_ROW' | 'OSQL_STATS_NO_ROWS' | 'OSQL_STATS_BAD_OPTION' | 'OSQL_STATS_BEAM_CLUSTERS'
  | 'OSQL_STATS_NO_MANIFEST' | 'OSQL_STATS_BAD_MANIFEST' | 'OSQL_STATS_UNPLANNED' | 'OSQL_STATS_INCOMPLETE' | 'OSQL_STATS_OFF_SCHEDULE' | 'OSQL_STATS_BAD_SPEND';

export class OsqlStatsError extends Error {
  constructor(readonly code: StatsErrorCode, readonly detail: string, readonly fix: string) {
    super(code + ': ' + detail);
    this.name = 'OsqlStatsError';
  }
}

export type Verdict = 'helps' | 'hurts' | 'matches' | 'no measurable difference at this sample size';

/** The plan's wording for an interval on treatment minus control. */
export function verdictFor(ci: readonly [number, number], margin = EQUIVALENCE_MARGIN): Verdict {
  if (ci[0] > 0) return 'helps';
  if (ci[1] < 0) return 'hurts';
  if (ci[0] > -margin && ci[1] < margin) return 'matches';
  return 'no measurable difference at this sample size';
}

/** Standard normal CDF (W. J. Cody's erfc rational approximation via Numerical Recipes' erfcc, relative error < 1.2e-7). */
export function normalCdf(x: number): number {
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.5 * z);
  const erfc = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? 1 - erfc / 2 : erfc / 2;
}

/** Two-sided alpha the final O'Brien-Fleming bound spends, used for the final analysis after the interim look. */
export const OBF_FINAL_ALPHA = 2 * (1 - normalCdf(OBF_FINAL_Z));

/**
 * Holm step-down with a fixed family size m (missing members count as untested). Returns each p-value's adjusted
 * value and the confidence level its interval is read at: a contrast rejected at step k (0-based, by ascending p)
 * gets 1 - alpha/(m - k); the first contrast not rejected, and every one after it, gets the level of that step.
 */
export function holmStepDown(ps: readonly number[], m: number, alpha = ALPHA): { adjusted: number[]; level: number[]; rejected: boolean[] } {
  if (m < ps.length || !ps.every(p => Number.isFinite(p) && p >= 0 && p <= 1)) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'Holm needs p-values in [0, 1] and m at least their count', 'pass the full family size');
  const order = ps.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p || a.i - b.i);
  const adjusted = new Array<number>(ps.length), level = new Array<number>(ps.length), rejected = new Array<boolean>(ps.length);
  let running = 0, stopped: number | null = null;
  order.forEach(({ p, i }, k) => {
    running = Math.max(running, Math.min(1, p * (m - k)));
    adjusted[i] = running;
    if (stopped === null && running > alpha) stopped = 1 - alpha / (m - k);
    rejected[i] = stopped === null;
    level[i] = stopped ?? 1 - alpha / (m - k);
  });
  return { adjusted, level, rejected };
}

const qkey = (r: Pick<ScoredRow, 'dataset' | 'task_id'>) => r.dataset + '/' + r.task_id;
const cellKey = (model: string, ev: EvidenceCondition) => model + '|' + ev;

const variantOf = (r: Pick<ScoredRow, 'variant'>) => r.variant ?? 'matched';

/** Keep the highest attempt per unit; two rows for one attempt is a refusal. */
export function latestAttempts(rows: readonly ScoredRow[]): ScoredRow[] {
  const best = new Map<string, ScoredRow>();
  for (const r of rows) {
    const k = [r.dataset, r.task_id, r.arm, r.model, r.evidence_condition, variantOf(r)].join('|');
    const prev = best.get(k);
    if (prev && prev.attempt === r.attempt) throw new OsqlStatsError('OSQL_STATS_DUPLICATE_ROW', 'two rows for ' + k + ' attempt ' + r.attempt, 'keep one scored row per unit and attempt (rescore into a fresh directory)');
    if (!prev || r.attempt > prev.attempt) best.set(k, r);
  }
  return [...best.values()];
}

export type DropReason = 'transport_error' | 'harness_error' | 'budget_refused' | 'gold_failed' | 'missing' | 'unscored';
export const DROP_REASONS: readonly DropReason[] = ['gold_failed', 'transport_error', 'harness_error', 'budget_refused', 'missing', 'unscored'];

export interface ArmSetReport { units: number; dropped_by_this_arm: Record<DropReason, number> }

export interface Cell {
  model: string;
  evidence_condition: EvidenceCondition;
  arms: ArmId[];
  /** Questions in the analysis set: every arm of the cell has a scored row. */
  kept: Array<{ question: string; dataset: string; byArm: Partial<Record<ArmId, ScoredRow>> }>;
  dropped: Array<{ question: string; reasons: Array<{ arm: ArmId; reason: DropReason }> }>;
  per_arm: Partial<Record<ArmId, ArmSetReport>>;
}

function dropReason(row: ScoredRow | undefined): DropReason | null {
  if (!row) return 'missing';
  if (row.gold_failed) return 'gold_failed';
  if (row.correct !== null) return null;
  const o: UnitOutcome = row.outcome;
  return o === 'transport_error' || o === 'harness_error' || o === 'budget_refused' ? o : 'unscored';
}

const isLeaked = (r: Pick<ScoredRow, 'dataset' | 'task_id'>) => r.dataset === 'wwi' && WWI_LEAKED_TASK_IDS.has(r.task_id);
const pooled = (r: Pick<ScoredRow, 'dataset' | 'task_id'>) => r.dataset !== 'beaver-dw' && !isLeaked(r);
const isAsShipped = (r: Pick<ScoredRow, 'variant'>) => variantOf(r) === 'as-shipped';

/** The frozen plan a counted analysis is checked against (`stats.ts manifest` writes it before the counted runs). */
export interface Manifest {
  kind: 'ontology-sql-manifest';
  seed: number;
  /** Planned pooled (confirmatory) question ids per dataset: WWI's leaked questions and BEAVER are not in it. */
  datasets: Record<string, string[]>;
  /** The stratified half each dataset runs first, in the seeded order; the interim look reads exactly these. */
  interim: Record<string, string[]>;
  cells: Array<{ model: string; evidence_condition: EvidenceCondition; arms: ArmId[]; datasets: string[] }>;
}

export const manifestSha256 = (m: Manifest) => createHash('sha256').update(JSON.stringify(m)).digest('hex');

/** Seeded Fisher-Yates over ids sorted first, so the schedule depends only on the id set and the seed. */
function seededShuffle(ids: readonly string[], seed: number): string[] {
  const rnd = seededRandom(seed);
  const out = [...ids].sort();
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
  return out;
}

/** (j) Build the manifest from the datasets' task lists: pooled ids per dataset and the first half of each in seeded order. */
export function buildManifest(tasks: readonly Pick<OsqlTask, 'id' | 'dataset'>[], cells: Manifest['cells'], seed = 1): Manifest {
  const datasets: Record<string, string[]> = {};
  for (const t of tasks) if (pooled({ dataset: t.dataset, task_id: t.id })) (datasets[t.dataset] ??= []).push(t.id);
  for (const [d, ids] of Object.entries(datasets)) {
    if (new Set(ids).size !== ids.length) throw new OsqlStatsError('OSQL_STATS_BAD_MANIFEST', d + ' lists a task id twice', 'pass each dataset\'s tasks.jsonl once');
    datasets[d] = [...ids].sort();
  }
  const interim = Object.fromEntries(Object.entries(datasets).sort(([a], [b]) => a.localeCompare(b)).map(([d, ids]) => [d, seededShuffle(ids, seed).slice(0, Math.floor(ids.length / 2))]));
  for (const c of cells) for (const d of c.datasets) if (!datasets[d]) throw new OsqlStatsError('OSQL_STATS_BAD_MANIFEST', 'cell ' + c.model + ' ' + c.evidence_condition + ' names dataset ' + d + ', which has no tasks', 'pass that dataset\'s tasks.jsonl');
  return { kind: 'ontology-sql-manifest', seed, datasets: Object.fromEntries(Object.entries(datasets).sort(([a], [b]) => a.localeCompare(b))), interim, cells };
}

/** Check a manifest's shape; it is read as data a person committed, so every field is checked. */
export function parseManifest(value: unknown): Manifest {
  const m = value as Manifest;
  const ok = m && m.kind === 'ontology-sql-manifest' && Number.isSafeInteger(m.seed) && m.datasets && m.interim && Array.isArray(m.cells)
    && Object.entries(m.datasets).every(([d, ids]) => Array.isArray(ids) && ids.length > 0 && Array.isArray(m.interim[d]) && m.interim[d]!.every(id => ids.includes(id)))
    && m.cells.every(c => typeof c.model === 'string' && (c.evidence_condition === 'with-evidence' || c.evidence_condition === 'no-evidence')
      && Array.isArray(c.arms) && c.arms.every(a => (ARMS as readonly string[]).includes(a)) && Array.isArray(c.datasets) && c.datasets.every(d => Array.isArray(m.datasets[d])))
    && new Set(m.cells.map(c => cellKey(c.model, c.evidence_condition))).size === m.cells.length;
  if (!ok) throw new OsqlStatsError('OSQL_STATS_BAD_MANIFEST', 'the manifest is not an ontology-sql manifest (stats.ts Manifest)', 'regenerate it with bun eval/runner/ontology-sql/stats.ts manifest');
  return m;
}

/**
 * (j) Check pooled rows against the manifest and return the planned question keys per cell. `look` is 'final' (every
 * planned question and arm needs a row) or 'interim' (the confirmatory cell holds exactly the scheduled half, no more
 * and no fewer; other cells are checked only for being planned, since the look reads the confirmatory family alone).
 */
export function checkAgainstManifest(rows: readonly ScoredRow[], m: Manifest, look: 'final' | 'interim'): Map<string, Set<string>> {
  const planned = new Map<string, Set<string>>();
  const scheduled = (c: Manifest['cells'][number]) => look === 'final' || (c.model === CONFIRMATORY_MODEL && c.evidence_condition === CONFIRMATORY_EVIDENCE);
  for (const c of m.cells) {
    const ids = new Set(c.datasets.flatMap(d => (look === 'interim' && scheduled(c) ? m.interim[d]! : m.datasets[d]!).map(id => d + '/' + id)));
    planned.set(cellKey(c.model, c.evidence_condition), ids);
  }
  const latest = latestAttempts(rows).filter(r => pooled(r) && !isAsShipped(r));
  const seen = new Set<string>();
  const offSchedule: string[] = [];
  for (const r of latest) {
    const cell = m.cells.find(c => c.model === r.model && c.evidence_condition === r.evidence_condition);
    if (!cell || !cell.arms.includes(r.arm) || !cell.datasets.includes(r.dataset)) throw new OsqlStatsError('OSQL_STATS_UNPLANNED', r.arm + ' ' + r.model + ' ' + r.evidence_condition + ' on ' + r.dataset + ' is not a planned cell, arm or dataset of the manifest', 'score only the runs the manifest plans, or regenerate the manifest before the counted runs');
    const q = qkey(r);
    if (!(m.datasets[r.dataset] ?? []).includes(r.task_id)) throw new OsqlStatsError('OSQL_STATS_UNPLANNED', q + ' is not a planned question of the manifest', 'score only the planned questions');
    if (!planned.get(cellKey(r.model, r.evidence_condition))!.has(q)) { offSchedule.push(q); continue; }
    seen.add([cellKey(r.model, r.evidence_condition), r.arm, q].join('|'));
  }
  if (offSchedule.length) throw new OsqlStatsError('OSQL_STATS_OFF_SCHEDULE', offSchedule.length + ' scored questions are outside the interim schedule (first: ' + offSchedule[0] + ')', 'take the interim look on exactly the manifest\'s interim lists, before any other question is scored');
  let missing = 0, example = '';
  for (const c of m.cells.filter(scheduled)) for (const q of planned.get(cellKey(c.model, c.evidence_condition))!) for (const a of c.arms) {
    if (!seen.has([cellKey(c.model, c.evidence_condition), a, q].join('|'))) { missing++; example ||= a + ' ' + c.model + ' ' + q; }
  }
  if (missing) throw new OsqlStatsError('OSQL_STATS_INCOMPLETE', missing + ' planned units have no scored row (first: ' + example + ')', look === 'interim' ? 'finish every unit of the interim schedule before the look' : 'finish (or resume) every planned run before the final analysis; a persistent failure still writes a row');
  return planned;
}

/**
 * (a) The analysis set per model and evidence condition, from latest attempts. The pooled set leaves out WWI's 11
 * leaked questions and BEAVER, which are reported apart; includeApart keeps every row given, for those tables.
 */
export function analysisSet(rows: readonly ScoredRow[], o: { includeApart?: boolean } = {}): Cell[] {
  const latest = latestAttempts(rows).filter(r => !isAsShipped(r) && (o.includeApart || pooled(r)));
  const cells = new Map<string, { model: string; ev: EvidenceCondition; rows: ScoredRow[] }>();
  for (const r of latest) {
    const k = cellKey(r.model, r.evidence_condition);
    const c = cells.get(k) ?? { model: r.model, ev: r.evidence_condition, rows: [] };
    c.rows.push(r);
    cells.set(k, c);
  }
  return [...cells.values()].sort((a, b) => modelOrder(a.model) - modelOrder(b.model) || a.ev.localeCompare(b.ev)).map(({ model, ev, rows: cellRows }) => {
    const arms = ARMS.filter(a => cellRows.some(r => r.arm === a));
    const questions = new Map<string, { dataset: string; byArm: Partial<Record<ArmId, ScoredRow>> }>();
    for (const r of cellRows) {
      const q = questions.get(qkey(r)) ?? { dataset: r.dataset, byArm: {} };
      q.byArm[r.arm] = r;
      questions.set(qkey(r), q);
    }
    const blank = (): Record<DropReason, number> => Object.fromEntries(DROP_REASONS.map(d => [d, 0])) as Record<DropReason, number>;
    const per_arm: Partial<Record<ArmId, ArmSetReport>> = Object.fromEntries(arms.map(a => [a, { units: cellRows.filter(r => r.arm === a).length, dropped_by_this_arm: blank() }]));
    const kept: Cell['kept'] = [], dropped: Cell['dropped'] = [];
    for (const [question, q] of [...questions.entries()].sort(([x], [y]) => x.localeCompare(y))) {
      const reasons = arms.flatMap(arm => { const reason = dropReason(q.byArm[arm]); return reason ? [{ arm, reason }] : []; });
      if (!reasons.length) { kept.push({ question, ...q }); continue; }
      dropped.push({ question, reasons });
      for (const { arm, reason } of reasons) per_arm[arm]!.dropped_by_this_arm[reason]++;
    }
    return { model, evidence_condition: ev, arms, kept, dropped, per_arm };
  });
}

function modelOrder(model: string): number {
  const i = (MODELS_UNDER_TEST as readonly string[]).indexOf(model);
  return i < 0 ? MODELS_UNDER_TEST.length : i;
}

export interface StratifiedBootstrap { draws: number[]; seed: number }

/** Stratified percentile bootstrap of a pooled mean: each draw resamples every dataset's questions within that dataset. */
export function stratifiedBootstrap(strata: ReadonlyArray<readonly number[]>, o: { seed: number; draws: number }): number[] {
  const n = strata.reduce((s, x) => s + x.length, 0);
  if (!n) return [];
  const rnd = seededRandom(o.seed);
  const out = new Array<number>(o.draws);
  for (let d = 0; d < o.draws; d++) {
    let sum = 0;
    for (const s of strata) for (let i = 0; i < s.length; i++) sum += s[Math.floor(rnd() * s.length)];
    out[d] = sum / n;
  }
  return out.sort((a, b) => a - b);
}

/** Percentile interval at a two-sided level from sorted draws. */
export function percentileInterval(sorted: readonly number[], level: number): [number, number] {
  const tail = (1 - level) / 2, D = sorted.length;
  return [sorted[Math.max(0, Math.floor(D * tail))], sorted[Math.min(D - 1, Math.ceil(D * (1 - tail)) - 1)]];
}

export interface ContrastResult {
  id: Contrast['id'];
  model: string;
  evidence_condition: EvidenceCondition;
  treatment: ArmId;
  control: ArmId;
  family: 'confirmatory' | 'descriptive';
  n: number;
  n_by_dataset: Record<string, number>;
  rate_treatment: number;
  rate_control: number;
  /** Treatment minus control, proportion units. */
  delta: number;
  /** Treatment right where control was wrong (FIXED) and the reverse (BROKE). */
  wins: number;
  losses: number;
  mcnemar_p: number;
  holm_p: number | null;
  /** McNemar's normal statistic (wins - losses) / sqrt(wins + losses); 0 with no discordant pair. */
  z: number;
  /** Two-sided level the interval is read at (Holm-adjusted for the confirmatory family). */
  level: number;
  ci: [number, number];
  verdict: Verdict;
  fixed: string[];
  broke: string[];
  /** Sample variance of the per-question difference, for conditional power. */
  diff_variance: number;
}

export interface AnalyzeOptions { seed?: number; draws?: number; afterInterim?: boolean }

/** (b)-(d), (g): every contrast whose two arms ran in a cell, with Holm across the confirmatory family. */
export function contrasts(cells: readonly Cell[], o: AnalyzeOptions = {}): ContrastResult[] {
  const seed = o.seed ?? DEFAULT_SEED, draws = o.draws ?? BOOTSTRAP_DRAWS;
  if (!Number.isSafeInteger(draws) || draws < 1000) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'draws must be an integer of at least 1000', 'pass --draws 10000 (the plan) or omit it');
  const alpha = o.afterInterim ? OBF_FINAL_ALPHA : ALPHA;
  const out: Array<ContrastResult & { boot: number[] }> = [];
  for (const cell of cells) {
    for (const c of CONTRASTS) {
      if (!cell.arms.includes(c.treatment) || !cell.arms.includes(c.control) || !cell.kept.length) continue;
      const strata = new Map<string, number[]>();
      const fixed: string[] = [], broke: string[] = [];
      const pairs: PairedItem[] = [];
      for (const q of cell.kept) {
        const a = q.byArm[c.control]!.correct ? 1 : 0, b = q.byArm[c.treatment]!.correct ? 1 : 0;
        pairs.push({ id: q.question, cluster: q.dataset, a, b });
        const s = strata.get(q.dataset) ?? [];
        s.push(b - a);
        strata.set(q.dataset, s);
        if (b > a) fixed.push(q.question);
        if (a > b) broke.push(q.question);
      }
      const n = pairs.length;
      const mc = exactMcNemar(pairs);
      const delta = (mc.wins - mc.losses) / n;
      const boot = stratifiedBootstrap([...strata.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([, s]) => s), { seed, draws });
      const confirmatory = cell.model === CONFIRMATORY_MODEL && cell.evidence_condition === CONFIRMATORY_EVIDENCE;
      const meanSq = (mc.wins + mc.losses) / n;
      out.push({
        id: c.id, model: cell.model, evidence_condition: cell.evidence_condition, treatment: c.treatment, control: c.control,
        family: confirmatory ? 'confirmatory' : 'descriptive', n,
        n_by_dataset: Object.fromEntries([...strata.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([d, s]) => [d, s.length])),
        rate_treatment: pairs.reduce((s, p) => s + p.b, 0) / n, rate_control: pairs.reduce((s, p) => s + p.a, 0) / n, delta,
        wins: mc.wins, losses: mc.losses, mcnemar_p: mc.p_two_sided, holm_p: null,
        z: mc.discordant ? (mc.wins - mc.losses) / Math.sqrt(mc.discordant) : 0,
        level: 1 - ALPHA, ci: [0, 0], verdict: 'no measurable difference at this sample size', fixed, broke,
        diff_variance: n > 1 ? (meanSq - delta * delta) * n / (n - 1) : 0, boot,
      });
    }
  }
  const family = out.filter(r => r.family === 'confirmatory');
  const holm = holmStepDown(family.map(r => r.mcnemar_p), CONTRASTS.length, alpha);
  family.forEach((r, i) => { r.holm_p = holm.adjusted[i]; r.level = holm.level[i]; });
  return out.map(({ boot, ...r }) => {
    const ci = percentileInterval(boot, r.level);
    return { ...r, ci, verdict: verdictFor(ci) };
  });
}

/**
 * Conditional power of crossing the final bound in the planned direction, given the interim z at information
 * fraction t (Brownian-motion B-value form): CP = 1 - Phi((c - z_t sqrt(t) - theta (1 - t)) / sqrt(1 - t)), with
 * theta = |planned effect| sqrt(N_final) / sigma the expected final z under the planned effect and z_t oriented so
 * that the planned direction is positive.
 */
export function conditionalPower(o: { z: number; t: number; plannedEffect: number; sigma: number; finalN: number; bound?: number }): number {
  if (!(o.t > 0 && o.t < 1) || !(o.finalN > 0) || o.plannedEffect === 0) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'conditional power needs 0 < t < 1, a final size and a non-zero planned effect', 'pass --planned-effect from the plan and --manifest, which sets the final size');
  if (!(o.sigma > 0)) return 1;
  const dir = Math.sign(o.plannedEffect), c = o.bound ?? OBF_FINAL_Z;
  const theta = Math.abs(o.plannedEffect) * Math.sqrt(o.finalN) / o.sigma;
  return 1 - normalCdf((c - dir * o.z * Math.sqrt(o.t) - theta * (1 - o.t)) / Math.sqrt(1 - o.t));
}

export type InterimDecision = 'stop for efficacy' | 'stop for futility' | 'continue';

export interface InterimRow { id: string; n: number; final_n: number; z: number; crosses: boolean; conditional_power: number }
export interface InterimResult { decision: InterimDecision; rows: InterimRow[]; missing: string[] }

/**
 * (e) The single interim look. Efficacy needs every confirmatory contrast at |z| >= 2.80; futility needs every one
 * below 10% conditional power under its planned effect (proportion units, positive when the treatment is planned to
 * win). A missing contrast blocks both stops.
 */
export function interimLook(results: readonly ContrastResult[], o: { plannedEffect: Partial<Record<Contrast['id'], number>>; finalN: Partial<Record<Contrast['id'], number>> }): InterimResult {
  const family = results.filter(r => r.family === 'confirmatory');
  const missing = CONTRASTS.map(c => c.id).filter(id => !family.some(r => r.id === id));
  const rows = family.map(r => {
    const planned = o.plannedEffect[r.id];
    if (planned === undefined || planned === 0) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'no planned effect for ' + r.id, 'pass --planned-effect <points> as preregistered');
    const finalN = o.finalN?.[r.id];
    if (finalN === undefined) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'no planned final size for ' + r.id, 'take the interim look through analyze with the frozen manifest, which sets it');
    if (!(finalN > r.n)) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', r.id + ' has ' + r.n + ' questions, not fewer than the planned ' + finalN, 'take the interim look on the manifest\'s interim half, before the rest is scored');
    return { id: r.id, n: r.n, final_n: finalN, z: r.z, crosses: Math.abs(r.z) >= OBF_INTERIM_Z,
      conditional_power: conditionalPower({ z: r.z, t: r.n / finalN, plannedEffect: planned, sigma: Math.sqrt(r.diff_variance), finalN }) };
  });
  const complete = !missing.length && rows.length > 0;
  const decision: InterimDecision = complete && rows.every(r => r.crosses) ? 'stop for efficacy'
    : complete && rows.every(r => r.conditional_power < FUTILITY_CONDITIONAL_POWER) ? 'stop for futility' : 'continue';
  return { decision, rows, missing };
}

export interface BeamPair { conversation: string; question: string; control: number; treatment: number }
export interface BeamResult { n_questions: number; n_conversations: number; mean_control: number; mean_treatment: number; delta: number; ci: [number, number] | null; verdict: Verdict | null }

/** (f) BEAM lane: overall score difference with a percentile bootstrap that resamples whole conversations. */
export function beamClusterContrast(pairs: readonly BeamPair[], o: { seed?: number; draws?: number; conversations?: number } = {}): BeamResult {
  const expected = o.conversations ?? BEAM_CONVERSATIONS;
  const got = new Set(pairs.map(p => p.conversation)).size;
  if (got !== expected) throw new OsqlStatsError('OSQL_STATS_BEAM_CLUSTERS', 'BEAM pairs cover ' + got + ' conversations, not ' + expected, 'pass every conversation of the BEAM lane, with both systems scored on each question');
  const d = clusteredPairedDelta(pairs.map(p => ({ id: p.conversation + '/' + p.question, cluster: p.conversation, a: p.control, b: p.treatment })), { seed: o.seed ?? DEFAULT_SEED, draws: o.draws ?? BOOTSTRAP_DRAWS });
  return { n_questions: d.n_pairs, n_conversations: d.n_clusters, mean_control: d.mean_a, mean_treatment: d.mean_b, delta: d.delta, ci: d.ci95, verdict: d.ci95 ? verdictFor(d.ci95) : null };
}

export interface HealthRow { arm: ArmId; model: string; evidence_condition: EvidenceCondition; units: number; no_output: number; model_refusal: number; transport_error: number; harness_error: number; no_output_rate: number; pass: boolean }

/** (h) Health gate over each arm's latest attempts: more than 5% no_output fails; refusals are their own count. */
export function healthGate(rows: readonly ScoredRow[]): HealthRow[] {
  const groups = new Map<string, ScoredRow[]>();
  for (const r of latestAttempts(rows)) {
    const k = [r.arm, r.model, r.evidence_condition].join('|');
    const g = groups.get(k) ?? [];
    g.push(r);
    groups.set(k, g);
  }
  return [...groups.values()].map(g => {
    const count = (o: UnitOutcome) => g.filter(r => r.outcome === o).length;
    const no_output = count('no_output');
    return { arm: g[0].arm, model: g[0].model, evidence_condition: g[0].evidence_condition, units: g.length, no_output,
      model_refusal: count('model_refusal'), transport_error: count('transport_error'), harness_error: count('harness_error'),
      no_output_rate: no_output / g.length, pass: no_output / g.length <= NO_OUTPUT_LIMIT };
  }).sort(sortArmRows);
}

export interface CostRow { arm: ArmId; model: string; evidence_condition: EvidenceCondition; usd_total: number; rows_without_usd: number; correct: number; scored: number; accuracy: number | null; usd_per_correct: number | null; build_usd?: number }

/**
 * (i) Spend over every attempt (a retried unit was paid for twice) divided by correct answers in the analysis set.
 * Unknown when any row lacks a usd figure or nothing was correct.
 */
export function costPerCorrect(rows: readonly ScoredRow[], cells: readonly Cell[]): CostRow[] {
  const spend = new Map<string, { usd: number; missing: number }>();
  for (const r of rows) {
    const k = [r.arm, r.model, r.evidence_condition].join('|');
    const s = spend.get(k) ?? { usd: 0, missing: 0 };
    if (typeof r.usage?.usd === 'number' && Number.isFinite(r.usage.usd)) s.usd += r.usage.usd; else s.missing++;
    spend.set(k, s);
  }
  return cells.flatMap(cell => cell.arms.map(arm => {
    const s = spend.get([arm, cell.model, cell.evidence_condition].join('|')) ?? { usd: 0, missing: 0 };
    const correct = cell.kept.filter(q => q.byArm[arm]!.correct === true).length;
    const scored = cell.kept.length;
    return { arm, model: cell.model, evidence_condition: cell.evidence_condition, usd_total: s.usd, rows_without_usd: s.missing, correct, scored,
      accuracy: scored ? correct / scored : null, usd_per_correct: s.missing || !correct ? null : s.usd / correct };
  })).sort(sortArmRows);
}

/**
 * (i) Cost per correct answer from the metering proxy's spend records, for one variant. Per arm, model and evidence
 * condition: the spend of every run (every attempt and label) plus, for AO, its share of each dataset's ontology build,
 * spread evenly over the AO rows of every reader model and evidence condition on that dataset; divided by correct
 * answers among every scored question those runs paid for (WWI's leaked questions included, BEAVER apart).
 * `rows_without_usd` counts rows on a dataset with no spend record, which makes the cost unknown.
 */
export function spendPerCorrect(rows: readonly ScoredRow[], spends: readonly SpendRecord[], variant: 'matched' | 'as-shipped'): CostRow[] {
  const rs = latestAttempts(rows).filter(r => variantOf(r) === variant && r.dataset !== 'beaver-dw');
  const ss = spends.filter(s => s.variant === variant && s.dataset !== 'beaver-dw');
  const gk = (arm: ArmId, model: string, ev: EvidenceCondition) => [arm, model, ev].join('|');
  const groups = new Map<string, { arm: ArmId; model: string; evidence_condition: EvidenceCondition; rows: ScoredRow[]; usd: number; datasets: Set<string> }>();
  const group = (arm: ArmId, model: string, ev: EvidenceCondition) => {
    const k = gk(arm, model, ev);
    let g = groups.get(k);
    if (!g) groups.set(k, g = { arm, model, evidence_condition: ev, rows: [], usd: 0, datasets: new Set() });
    return g;
  };
  for (const r of rs) group(r.arm, r.model, r.evidence_condition).rows.push(r);
  const build = new Map<string, number>();
  for (const s of ss) {
    const g = group(s.arms[0]!, s.model, s.evidence_condition);
    g.usd += s.usd;
    g.datasets.add(s.dataset);
    if (s.ontology_build) build.set(s.dataset, (build.get(s.dataset) ?? 0) + s.ontology_build.usd);
  }
  const aoRows = new Map<string, number>();
  for (const r of rs) if (r.arm === 'AO') aoRows.set(r.dataset, (aoRows.get(r.dataset) ?? 0) + 1);
  return [...groups.values()].map(g => {
    let build_usd = 0;
    if (g.arm === 'AO') for (const [d, usd] of build) build_usd += usd * g.rows.filter(r => r.dataset === d).length / (aoRows.get(d) ?? 1);
    const correct = g.rows.filter(r => r.correct === true).length;
    const scored = g.rows.filter(r => r.correct !== null).length;
    const rows_without_usd = g.rows.filter(r => !g.datasets.has(r.dataset)).length;
    const usd_total = g.usd + build_usd;
    return { arm: g.arm, model: g.model, evidence_condition: g.evidence_condition, usd_total, rows_without_usd, correct, scored,
      accuracy: scored ? correct / scored : null, usd_per_correct: rows_without_usd || !correct ? null : usd_total / correct, build_usd };
  }).sort(sortArmRows);
}

function sortArmRows(a: { model: string; evidence_condition: string; arm: ArmId }, b: { model: string; evidence_condition: string; arm: ArmId }) {
  return modelOrder(a.model) - modelOrder(b.model) || a.evidence_condition.localeCompare(b.evidence_condition) || ARMS.indexOf(a.arm) - ARMS.indexOf(b.arm);
}

export interface Report {
  cells: Cell[]; contrasts: ContrastResult[]; health: HealthRow[]; cost: CostRow[]; cost_source: 'proxy' | 'usage'; wwi_all: CostRow[] | null; beaver: CostRow[] | null;
  as_shipped: CostRow[] | null; interim: InterimResult | null; beam: BeamResult | null; alpha: number; seed: number; draws: number;
  /** True only when the rows were checked against a frozen manifest. */
  counted: boolean; manifest_sha256: string | null;
}

export function analyze(rows: readonly ScoredRow[], o: AnalyzeOptions & { interim?: { plannedEffect: number }; beam?: readonly BeamPair[]; manifest?: Manifest; spends?: readonly SpendRecord[] } = {}): Report {
  if (!rows.length) throw new OsqlStatsError('OSQL_STATS_NO_ROWS', 'no scored rows', 'point --scored at the directory score.py wrote');
  if (o.interim && !o.manifest) throw new OsqlStatsError('OSQL_STATS_NO_MANIFEST', 'the interim look reads the frozen stratified schedule, and no manifest was given', 'pass --manifest <manifest.json>, the one committed before the counted runs');
  const planned = o.manifest ? checkAgainstManifest(rows, o.manifest, o.interim ? 'interim' : 'final') : null;
  const cells = analysisSet(rows);
  const results = contrasts(cells, o);
  const confirmatoryN = planned?.get(cellKey(CONFIRMATORY_MODEL, CONFIRMATORY_EVIDENCE));
  const fullN = o.manifest?.cells.find(c => c.model === CONFIRMATORY_MODEL && c.evidence_condition === CONFIRMATORY_EVIDENCE)?.datasets.reduce((n, d) => n + o.manifest!.datasets[d]!.length, 0);
  if (o.interim && (!confirmatoryN || !fullN)) throw new OsqlStatsError('OSQL_STATS_BAD_MANIFEST', 'the manifest plans no ' + CONFIRMATORY_MODEL + ' ' + CONFIRMATORY_EVIDENCE + ' cell, so there is no confirmatory family to look at', 'regenerate the manifest with the confirmatory cell');
  const interim = o.interim ? interimLook(results, {
    plannedEffect: Object.fromEntries(CONTRASTS.map(c => [c.id, o.interim!.plannedEffect])),
    finalN: Object.fromEntries(CONTRASTS.map(c => [c.id, fullN!])),
  }) : null;
  const spends = o.spends ?? [];
  const useSpend = spends.length > 0;
  const apart = (dataset: string) => { const d = rows.filter(r => r.dataset === dataset && !isAsShipped(r)); return d.length ? costPerCorrect(d, analysisSet(d, { includeApart: true })) : null; };
  const shipped = rows.filter(isAsShipped);
  return {
    cells, contrasts: results, health: healthGate(rows.filter(r => !isAsShipped(r))),
    cost: useSpend ? spendPerCorrect(rows, spends, 'matched') : costPerCorrect(rows.filter(r => pooled(r) && !isAsShipped(r)), cells), cost_source: useSpend ? 'proxy' : 'usage',
    wwi_all: apart('wwi'), beaver: apart('beaver-dw'), as_shipped: shipped.length ? spendPerCorrect(shipped, spends, 'as-shipped') : null, interim,
    beam: o.beam ? beamClusterContrast(o.beam, o) : null, alpha: o.afterInterim ? OBF_FINAL_ALPHA : ALPHA, seed: o.seed ?? DEFAULT_SEED, draws: o.draws ?? BOOTSTRAP_DRAWS,
    counted: !!o.manifest, manifest_sha256: o.manifest ? manifestSha256(o.manifest) : null,
  };
}

const pts = (x: number) => (x * 100).toFixed(1);
const pct = (x: number | null) => x === null ? 'n/a' : (x * 100).toFixed(1) + '%';
const pval = (p: number | null) => p === null ? '' : p < 0.0001 ? '<0.0001' : p.toFixed(4);
const table = (head: string[], body: Array<Array<string | number>>) => ['| ' + head.join(' | ') + ' |', '|' + head.map(() => '---').join('|') + '|', ...body.map(r => '| ' + r.join(' | ') + ' |')].join('\n');

export function renderMarkdown(r: Report): string {
  const out: string[] = [];
  out.push('## Accuracy and cost per correct answer\n');
  if (!r.counted) out.push('**Not a counted verdict:** no frozen manifest was given, so these rows were not checked against the planned questions and arms.\n');
  const costTable = (rows: CostRow[]) => table(['Model', 'Evidence', 'Arm', 'Correct', 'Questions', 'Accuracy', 'Spend (usd)', 'Usd per correct', 'Rows without usd'],
    rows.map(c => [c.model, c.evidence_condition, c.arm, c.correct, c.scored, pct(c.accuracy), c.usd_total.toFixed(4), c.usd_per_correct === null ? 'unknown' : c.usd_per_correct.toFixed(4), c.rows_without_usd]));
  out.push(costTable(r.cost));
  out.push(r.cost_source === 'proxy'
    ? '\nSpend is the metering proxy\'s, every attempt and label, with each Auto-Ontology build spread evenly over the AO rows that reused it; correct answers and questions count every scored question the spend paid for (WWI\'s leaked questions included, BEAVER apart).'
    : '\nSpend is from the rows\' usage fields (no spend.json records were found), not the metering proxy; correct answers and questions are the analysis set\'s.');
  if (r.manifest_sha256) out.push('\nChecked against the frozen manifest, sha256 ' + r.manifest_sha256 + '.');
  const rowsOf = (family: ContrastResult['family']) => r.contrasts.filter(c => c.family === family).map(c => [
    c.id, c.model, c.evidence_condition, c.treatment + ' - ' + c.control, c.n, pct(c.rate_treatment), pct(c.rate_control), pts(c.delta),
    (c.level * 100).toFixed(2) + '%', '[' + pts(c.ci[0]) + ', ' + pts(c.ci[1]) + ']', c.wins + '/' + c.losses, pval(c.mcnemar_p), pval(c.holm_p), c.verdict]);
  const head = ['Id', 'Model', 'Evidence', 'Contrast', 'n', 'Treatment', 'Control', 'Difference (points)', 'Level', 'Interval (points)', 'Fixed/broke', 'McNemar p', 'Holm p', 'Verdict'];
  out.push('\n## Confirmatory family (' + CONFIRMATORY_MODEL + ', ' + CONFIRMATORY_EVIDENCE + '; Holm, m = ' + CONTRASTS.length + ', alpha ' + r.alpha.toFixed(4) + ')\n');
  out.push(table(head, rowsOf('confirmatory')));
  out.push('\n## Descriptive rows (unadjusted 95% intervals)\n');
  out.push(table(head, rowsOf('descriptive')));
  out.push('\n## Analysis set\n');
  out.push(table(['Model', 'Evidence', 'Arm', 'Units', 'In analysis set', ...DROP_REASONS.map(d => 'Dropped: ' + d)],
    r.cells.flatMap(c => c.arms.map(a => [c.model, c.evidence_condition, a, c.per_arm[a]!.units, c.kept.length, ...DROP_REASONS.map(d => c.per_arm[a]!.dropped_by_this_arm[d])]))));
  out.push('\nA dropped question leaves the set for every arm of its cell; each drop is counted against the arm that caused it. WWI\'s 11 leaked questions and BEAVER are left out of the analysis set and reported apart.');
  const apartTable = (title: string, rows: CostRow[] | null) => {
    if (!rows) return;
    out.push('\n## ' + title + '\n');
    out.push(table(['Model', 'Evidence', 'Arm', 'Correct', 'Questions', 'Accuracy'], rows.map(c => [c.model, c.evidence_condition, c.arm, c.correct, c.scored, pct(c.accuracy)])));
  };
  apartTable('WWI, all 41 questions (descriptive; the 11 leaked questions included)', r.wwi_all);
  apartTable('BEAVER (descriptive; outside the pooled endpoint)', r.beaver);
  if (r.as_shipped) {
    out.push('\n## Auto-Ontology as shipped (descriptive; NVIDIA\'s helper models; outside every contrast)\n');
    out.push(costTable(r.as_shipped));
  }
  out.push('\n## Health gate (more than ' + NO_OUTPUT_LIMIT * 100 + '% no_output fails)\n');
  out.push(table(['Model', 'Evidence', 'Arm', 'Units', 'No output', 'No-output rate', 'Provider refusals', 'Transport errors', 'Harness errors', 'Gate'],
    r.health.map(h => [h.model, h.evidence_condition, h.arm, h.units, h.no_output, pct(h.no_output_rate), h.model_refusal, h.transport_error, h.harness_error, h.pass ? 'pass' : 'FAIL'])));
  if (r.interim) {
    out.push('\n## Interim look (O\'Brien-Fleming |z| >= ' + OBF_INTERIM_Z + '; futility below ' + FUTILITY_CONDITIONAL_POWER * 100 + '% conditional power)\n');
    out.push(table(['Id', 'n', 'Planned n', 'z', 'Crosses', 'Conditional power'], r.interim.rows.map(x => [x.id, x.n, x.final_n, x.z.toFixed(3), x.crosses ? 'yes' : 'no', pct(x.conditional_power)])));
    out.push('\nDecision: ' + r.interim.decision + (r.interim.missing.length ? ' (missing: ' + r.interim.missing.join(', ') + ')' : ''));
  }
  if (r.beam) {
    out.push('\n## BEAM lane (cluster bootstrap by conversation)\n');
    out.push(table(['Conversations', 'Questions', 'Treatment', 'Control', 'Difference (points)', '95% interval (points)', 'Verdict'],
      [[r.beam.n_conversations, r.beam.n_questions, pct(r.beam.mean_treatment), pct(r.beam.mean_control), pts(r.beam.delta), r.beam.ci ? '[' + pts(r.beam.ci[0]) + ', ' + pts(r.beam.ci[1]) + ']' : 'n/a', r.beam.verdict ?? 'n/a']]));
  }
  out.push('\n## Fixed and broke questions\n');
  for (const c of r.contrasts) {
    out.push('- ' + c.id + ' ' + c.model + ' ' + c.evidence_condition + ' (' + c.treatment + ' - ' + c.control + '): FIXED ' + (c.fixed.join(', ') || 'none') + '; BROKE ' + (c.broke.join(', ') || 'none'));
  }
  out.push('\nBootstrap: ' + r.draws + ' resamples stratified by dataset, seed ' + r.seed + '.');
  return out.join('\n') + '\n';
}

const OUTCOME_SET = new Set<string>(['answered', 'no_output', 'model_refusal', 'transport_error', 'harness_error', 'budget_refused']);

/** Parse and check scored rows; file and line in every refusal. */
export function parseScoredJsonl(text: string, source: string): ScoredRow[] {
  return text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    const where = source + ':' + (i + 1);
    let r: ScoredRow;
    try { r = JSON.parse(line); } catch { throw new OsqlStatsError('OSQL_STATS_BAD_ROW', where + ' is not JSON', 'rescore with score.py; do not edit scored files by hand'); }
    const ok = r && typeof r.task_id === 'string' && typeof r.dataset === 'string' && (ARMS as readonly string[]).includes(r.arm) && typeof r.model === 'string'
      && (r.evidence_condition === 'with-evidence' || r.evidence_condition === 'no-evidence') && OUTCOME_SET.has(r.outcome)
      && Number.isSafeInteger(r.attempt) && (r.correct === null || typeof r.correct === 'boolean') && typeof r.gold_failed === 'boolean';
    if (!ok) throw new OsqlStatsError('OSQL_STATS_BAD_ROW', where + ' is not a ScoredRow (types.ts)', 'rescore with score.py; do not edit scored files by hand');
    return [r];
  });
}

/** Check spend.json records; a paid record covering more than one arm can't be split by arm, so it refuses. */
export function parseSpend(text: string, source: string): SpendRecord {
  let s: SpendRecord;
  try { s = JSON.parse(text); } catch { throw new OsqlStatsError('OSQL_STATS_BAD_SPEND', source + ' is not JSON', 'rewrite it with bun eval/runner/ontology-sql/spend.ts write'); }
  const money = (x: unknown) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  const ok = s && s.kind === 'ontology-sql-spend' && typeof s.dataset === 'string' && Array.isArray(s.arms) && s.arms.length > 0 && s.arms.every(a => (ARMS as readonly string[]).includes(a))
    && typeof s.model === 'string' && (s.evidence_condition === 'with-evidence' || s.evidence_condition === 'no-evidence') && (s.variant === 'matched' || s.variant === 'as-shipped')
    && typeof s.hermetic === 'boolean' && money(s.usd) && (s.ontology_build === null || (s.ontology_build && money(s.ontology_build.usd)));
  if (!ok) throw new OsqlStatsError('OSQL_STATS_BAD_SPEND', source + ' is not a spend record (spend.ts SpendRecord)', 'rewrite it with bun eval/runner/ontology-sql/spend.ts write');
  if (s.arms.length > 1 && !s.hermetic) throw new OsqlStatsError('OSQL_STATS_BAD_SPEND', source + ' covers ' + s.arms.join('+') + ', and one proxy log cannot be split by arm', 'run one arm per paid run');
  return s;
}

function walkFiles(dir: string, keep: (name: string) => boolean): string[] {
  const files: string[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (keep(name)) files.push(p);
    }
  };
  walk(dir);
  return files;
}

/** Every spend.json under dir; a hermetic record covering several arms becomes one zero record per arm. */
export function readSpendDir(dir: string): SpendRecord[] {
  return walkFiles(dir, n => n.endsWith('spend.json')).flatMap(f => {
    const s = parseSpend(readFileSync(f, 'utf8'), f);
    return s.arms.map(arm => ({ ...s, arms: [arm] }));
  });
}

export function readScoredDir(dir: string): ScoredRow[] {
  const files = walkFiles(dir, n => n.endsWith('scored.jsonl'));
  if (!files.length) throw new OsqlStatsError('OSQL_STATS_NO_ROWS', 'no file ending in scored.jsonl under ' + dir, 'point --scored at the directory score.py wrote');
  return files.flatMap(f => parseScoredJsonl(readFileSync(f, 'utf8'), f));
}

function parseArgs(argv: string[]) {
  const o: { scored?: string; manifest?: string; seed?: number; draws?: number; afterInterim: boolean; interim: boolean; plannedEffect?: number; beam?: string; json: boolean } = { afterInterim: false, interim: false, json: false };
  const num = (flag: string, v: string | undefined) => {
    const x = Number(v);
    if (v === undefined || !Number.isFinite(x)) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', flag + ' needs a number', 'pass ' + flag + ' <number>');
    return x;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--scored') o.scored = argv[++i];
    else if (a === '--seed') o.seed = num(a, argv[++i]);
    else if (a === '--draws') o.draws = num(a, argv[++i]);
    else if (a === '--after-interim') o.afterInterim = true;
    else if (a === '--interim') o.interim = true;
    else if (a === '--planned-effect') o.plannedEffect = num(a, argv[++i]);
    else if (a === '--manifest') o.manifest = argv[++i];
    else if (a === '--beam') o.beam = argv[++i];
    else if (a === '--json') o.json = true;
    else throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'unknown flag ' + a, 'see the usage in the header of eval/runner/ontology-sql/stats.ts');
  }
  if (!o.scored) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', '--scored <dir> is required', 'pass the directory of scored.jsonl files');
  if (o.interim && o.plannedEffect === undefined) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', '--interim needs --planned-effect <points>', 'pass the planned effect the preregistration names');
  if (o.interim && o.afterInterim) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', '--interim and --after-interim are different analyses', 'pass --interim at the half look, --after-interim at the final analysis');
  if (o.interim && !o.manifest) throw new OsqlStatsError('OSQL_STATS_NO_MANIFEST', 'the interim look reads the frozen stratified schedule, and no manifest was given', 'pass --manifest <manifest.json>, the one committed before the counted runs');
  return o;
}

function readJsonFile(path: string, code: StatsErrorCode, fix: string): unknown {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { throw new OsqlStatsError(code, path + ' is missing or not JSON', fix); }
}

/**
 * `stats.ts manifest`: write the frozen manifest, and with --task-ids-dir each dataset's interim and remaining id lists,
 * plus <dataset>.apart.txt for the questions reported apart (WWI's leaked questions), which run too but count in no contrast.
 */
export function manifestMain(argv: string[]): string {
  const tasksFiles: string[] = [];
  let cells: string | undefined, out: string | undefined, idsDir: string | undefined, seed = 1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tasks') tasksFiles.push(argv[++i]!);
    else if (a === '--cells') cells = argv[++i];
    else if (a === '--out') out = argv[++i];
    else if (a === '--task-ids-dir') idsDir = argv[++i];
    else if (a === '--seed') { seed = Number(argv[++i]); if (!Number.isSafeInteger(seed)) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', '--seed needs an integer', 'pass --seed <integer>'); }
    else throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'unknown flag ' + a, 'see the usage in the header of eval/runner/ontology-sql/stats.ts');
  }
  if (!tasksFiles.length || !cells || !out) throw new OsqlStatsError('OSQL_STATS_BAD_OPTION', 'manifest needs --tasks <tasks.jsonl> (one or more), --cells <cells.json> and --out <manifest.json>', 'write each dataset\'s tasks with bun eval/runner/ontology-sql/datasets.ts tasks');
  const tasks = tasksFiles.flatMap(f => readFileSync(f, 'utf8').split('\n').filter(l => l.trim()).map((l, i) => {
    let t: Pick<OsqlTask, 'id' | 'dataset'>;
    try { t = JSON.parse(l); } catch { throw new OsqlStatsError('OSQL_STATS_BAD_MANIFEST', f + ':' + (i + 1) + ' is not JSON', 'write it with bun eval/runner/ontology-sql/datasets.ts tasks'); }
    if (typeof t?.id !== 'string' || typeof t.dataset !== 'string') throw new OsqlStatsError('OSQL_STATS_BAD_MANIFEST', f + ':' + (i + 1) + ' has no string id and dataset', 'write it with bun eval/runner/ontology-sql/datasets.ts tasks');
    return t;
  }));
  const parsedCells = readJsonFile(cells, 'OSQL_STATS_BAD_MANIFEST', 'write the planned cells as a JSON array of { model, evidence_condition, arms, datasets }');
  const m = parseManifest(buildManifest(tasks, parsedCells as Manifest['cells'], seed));
  writeFileSync(out, JSON.stringify(m, null, 2) + '\n');
  if (idsDir) {
    mkdirSync(idsDir, { recursive: true });
    for (const [d, ids] of Object.entries(m.datasets)) {
      const first = new Set(m.interim[d]);
      writeFileSync(join(idsDir, d + '.interim.txt'), m.interim[d]!.join('\n') + '\n');
      writeFileSync(join(idsDir, d + '.rest.txt'), ids.filter(id => !first.has(id)).join('\n') + '\n');
    }
    const apart = new Map<string, string[]>();
    for (const t of tasks) if (!pooled({ dataset: t.dataset, task_id: t.id })) apart.set(t.dataset, [...(apart.get(t.dataset) ?? []), t.id]);
    for (const [d, ids] of apart) writeFileSync(join(idsDir, d + '.apart.txt'), [...new Set(ids)].sort().join('\n') + '\n');
  }
  return 'manifest ' + out + ' sha256 ' + manifestSha256(m) + ': ' + Object.entries(m.datasets).map(([d, ids]) => d + ' ' + ids.length + ' planned, ' + m.interim[d]!.length + ' at the interim look').join('; ') + '\n';
}

export function main(argv: string[]): string {
  if (argv[0] === 'manifest') return manifestMain(argv.slice(1));
  const o = parseArgs(argv);
  const beam = o.beam ? readFileSync(o.beam, 'utf8').split('\n').filter(l => l.trim()).map(l => JSON.parse(l) as BeamPair) : undefined;
  const manifest = o.manifest ? parseManifest(readJsonFile(o.manifest, 'OSQL_STATS_BAD_MANIFEST', 'pass the manifest stats.ts manifest wrote')) : undefined;
  const report = analyze(readScoredDir(o.scored!), {
    seed: o.seed, draws: o.draws, afterInterim: o.afterInterim, beam, manifest, spends: readSpendDir(o.scored!),
    interim: o.interim ? { plannedEffect: o.plannedEffect! / 100 } : undefined,
  });
  return o.json ? JSON.stringify(report, (k, v) => k === 'byArm' ? undefined : v, 2) + '\n' : renderMarkdown(report);
}

if (import.meta.main) {
  try {
    process.stdout.write(main(process.argv.slice(2)));
  } catch (e) {
    if (!(e instanceof OsqlStatsError)) throw e;
    process.stderr.write('stats.ts: ' + e.code + ': ' + e.detail + '\n  fix: ' + e.fix + '\n');
    process.exit(2);
  }
}
