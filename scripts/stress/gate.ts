#!/usr/bin/env bun
/**
 * CI planner for the PR stress gate (`stress-changed-tests`), the
 * READY check (`ready-check.yml`) and the nightly race hunt (`race-hunt`), all
 * run by .github/workflows/stress.yml through `bun run test:stress`.
 *
 *   bun scripts/stress/gate.ts plan   --mode gate|ready|race-hunt   (env inputs below; writes GITHUB_OUTPUT + plan.json)
 *   bun scripts/stress/gate.ts report …   the report (scripts/stress/report.ts)
 *
 * Plan env: EVENT, BASE_SHA/HEAD_SHA (pull_request, merge_group),
 * STRESS_FILES or STRESS_BASE/STRESS_HEAD (workflow_dispatch, validated:
 * paths match ^test/[\w./-]+\.test\.ts$, refs pass git check-ref-format or are
 * 40-hex SHAs), GBRAIN_RACE_HUNT_DAY (rotation override, tests only).
 *
 * The gate's conclusion is always success or failure: outside pull_request
 * and merge_group it succeeds with "not a PR event"; a plan that cannot list
 * the changed files fails with the next step. Docs: docs/TESTING.md#stress-gate,
 * scripts/stress/README.md#ready-check, docs/TESTING.md#race-hunt.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { postgresArm } from '../check-postgres-lane-coverage.ts';
import { armMode } from './plan.ts';
import { readArmsList } from '../postgres-unit-arms.ts';
import { rankAffected } from './affected.ts';
import { arg, RACE_FLOOR_MAX_SHARDS, RACE_MIN_ITERATIONS, RACE_SHARD_BUDGET_MS, reportCommand } from './report.ts';
import { defaultWeightsPath } from '../sharding.ts';
import {
  DEFAULT_ITERATIONS, ITERATION_OVERHEAD_MS, READY_DOCS, STRESS_DOCS, allTestFiles, changedFiles, expandHelper, iterationEstimateMs,
  loadWeights, replacementsFor, mineStressIterations, notStressedReason, STRESS_ITERATION_WEIGHTS, parseFileList, planShards, profileFor, validRef,
  type HelperExpansion, type NotStressed, type ProfileName, type Shard, type Weights,
} from './plan.ts';

export * from './report.ts';

const ROOT = resolve(import.meta.dir, '..', '..');
export const GATE_SHARD_BUDGET_MS = 12 * 60_000;
export const GATE_UNMEASURED_QUANTILE = 0.95;
/** Cap per-shard iterations for slow PR stress files so stale master weights cannot push one shard past stress.yml's 35m cap. */
export const GATE_MAX_CHUNK_ITERATIONS = 3;
export const GATE_SPLIT_MIN_FILE_MS = 3 * 60_000;
/** GitHub refuses a job matrix over 256 entries; past it the gate re-plans at the old 25-minute budget. */
export const GATE_MAX_SHARDS = 256;
export const GATE_FALLBACK_SHARD_BUDGET_MS = 25 * 60_000;
/** A pull-request push runs each changed test file once; the ten iterations are the READY check's. */
export const PUSH_ITERATIONS = 1;
/** Tests one pull-request shard holds: eight files run at once there, so this is about 45 seconds, or the longest file. */
export const PUSH_SHARD_BUDGET_MS = 6 * 60_000;
/** Test minutes the READY check spends on the files most related to a change. */
export const READY_RELATED_BUDGET_MS = 60 * 60_000;
export const RACE_BASE_SHARDS = 6;
export const RACE_MAX_SHARDS = 12;

export type Mode = 'gate' | 'ready' | 'race-hunt';
const MODES: Mode[] = ['gate', 'ready', 'race-hunt'];

export interface PlanFile { file: string; profile: ProfileName; iterations: number; estimateMs: number }
export interface Plan {
  version: 1; mode: Mode; run: boolean; reason: string; diagnostic: boolean; head: string; base: string;
  files: PlanFile[]; notStressed: NotStressed[]; helpers: HelperExpansion[]; shards: Shard[];
  unrun: string[]; iterations: number; budgetMs: number; estimateMs: number;
}

const emptyPlan = (mode: Mode, reason: string, extra: Partial<Plan> = {}): Plan => ({
  version: 1, mode, run: false, reason, diagnostic: false, head: '', base: '', files: [], notStressed: [], helpers: [], shards: [], unrun: [],
  iterations: DEFAULT_ITERATIONS, budgetMs: mode === 'race-hunt' ? RACE_SHARD_BUDGET_MS : GATE_SHARD_BUDGET_MS, estimateMs: 0, ...extra,
});

function liveKeyOnly(root: string): Set<string> {
  const path = join(root, 'scripts/e2e-live-key-only.txt');
  return new Set(existsSync(path) ? readFileSync(path, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#')) : []);
}

function classify(root: string, files: string[], weights: Weights, unmeasured = 0.75): { stress: Array<PlanFile & { perIterationMs: number; setupMs: number }>; notStressed: NotStressed[] } {
  const live = liveKeyOnly(root);
  const stress: Array<PlanFile & { perIterationMs: number; setupMs: number }> = [];
  const notStressed: NotStressed[] = [];
  for (const file of files) {
    if (!existsSync(join(root, file))) { notStressed.push({ file, reason: 'no such file at the head commit' }); continue; }
    const reason = notStressedReason(file, live);
    if (reason) { notStressed.push({ file, reason }); continue; }
    const profile = profileFor(file, { armed: armMode(root, file).armed, postgres: true });
    const perIterationMs = iterationEstimateMs(file, profile.name, weights, unmeasured);
    stress.push({ file, profile: profile.name, iterations: DEFAULT_ITERATIONS, estimateMs: 0, perIterationMs, setupMs: profile.prereq ? 180_000 : 0 });
  }
  return { stress, notStressed };
}

export interface GatePlanInput { event: string; baseSha?: string; headSha?: string; stressFiles?: string; stressBase?: string; stressHead?: string }

/** The PR gate: every changed test file plus helper importers, once on a pull request and ten times elsewhere, shards under the budget. */
export function planGate(root: string, input: GatePlanInput, weights = loadWeights(root)): Plan | { error: string; why?: string } {
  let files: string[];
  let helpers: HelperExpansion[] = [];
  let base = input.baseSha ?? '';
  let head = input.headSha ?? '';
  let diagnostic = false;
  let changedTests: string[] = [];
  const iterations = input.event === 'pull_request' ? PUSH_ITERATIONS : DEFAULT_ITERATIONS;
  if (input.event === 'workflow_dispatch' && (input.stressFiles || input.stressBase)) {
    diagnostic = true;
    if (input.stressFiles) {
      const parsed = parseFileList(input.stressFiles);
      if (parsed.invalid.length) return { error: `stress_files has entries that are not repo-relative test files: ${parsed.invalid.map(f => JSON.stringify(f.slice(0, 80))).join(', ')}. Next: pass space- or comma-separated paths matching ^test/[\\w./-]+\\.test\\.ts$` };
      files = parsed.files;
      head = 'HEAD';
    } else {
      base = input.stressBase!;
      head = input.stressHead || 'HEAD';
      if (!validRef(base) || !validRef(head)) return { error: `stress_base/stress_head must be 40-hex SHAs or valid ref names (got ${JSON.stringify(base.slice(0, 80))}, ${JSON.stringify(head.slice(0, 80))}). Next: re-dispatch with e.g. stress_base=origin/master` };
      const changed = changedFiles(root, base, head);
      if (changed.error) return { error: changed.error };
      const tests = changed.helpers.length ? allTestFiles(root) : [];
      helpers = changed.helpers.map(h => expandHelper(root, h, tests, resolveSha(root, head)));
      changedTests = changed.tests;
      files = [...new Set([...changed.tests, ...helpers.flatMap(h => h.stressed)])].sort();
    }
  } else if (input.event === 'pull_request' || input.event === 'merge_group') {
    if (!input.baseSha || !input.headSha) return { error: `the ${input.event} payload carried no base/head SHA. Next: re-run the job; if it repeats, report the event payload` };
    const changed = changedFiles(root, input.baseSha, input.headSha);
    if (changed.error) return { error: changed.error };
    const tests = changed.helpers.length ? allTestFiles(root) : [];
    helpers = changed.helpers.map(h => expandHelper(root, h, tests, input.headSha!));
    changedTests = changed.tests;
    files = [...new Set([...changed.tests, ...helpers.flatMap(h => h.stressed)])].sort();
  } else {
    return emptyPlan('gate', 'not a PR event');
  }
  files = withWrappers(root, files);
  const { stress, notStressed } = classify(root, files, weights, GATE_UNMEASURED_QUANTILE);
  const packed = packShards(stress, iterations, input.event === 'pull_request' ? PUSH_SHARD_BUDGET_MS : GATE_SHARD_BUDGET_MS);
  if ('error' in packed) return packed;
  const { shards, budgetMs } = packed;
  const live = liveKeyOnly(root);
  const spares = replacementsFor(root, changedTests, helpers, f => !notStressedReason(f, live)
    && iterationEstimateMs(f, profileFor(f, { armed: armMode(root, f).armed, postgres: true }).name, weights, GATE_UNMEASURED_QUANTILE) * DEFAULT_ITERATIONS <= GATE_SHARD_BUDGET_MS);
  for (const item of shards.flatMap(s => s.items)) if (spares.has(item.file)) item.spares = spares.get(item.file);
  return {
    ...emptyPlan('gate', stress.length ? `${stress.length} file(s) × ${iterations} iteration${iterations === 1 ? '' : 's'}` : 'no changed test files to stress'),
    run: stress.length > 0, diagnostic, base, head, helpers, notStressed, shards, budgetMs, iterations,
    files: stress.map(({ file, profile }) => ({ file, profile, iterations, estimateMs: estimateOf(shards, file) })),
    estimateMs: shards.reduce((s, x) => s + x.estimateMs, 0),
  };
}

/** Shards under the budget, falling back to 25 minutes when it would pass GitHub's matrix limit. */
function packShards(files: Parameters<typeof planShards>[0], iterations: number, budgetMs = GATE_SHARD_BUDGET_MS): { shards: Shard[]; budgetMs: number } | { error: string; why: string } {
  let shards = planShards(files, iterations, budgetMs);
  if (shards.length <= GATE_MAX_SHARDS) {
    const split = planShards(files, iterations, budgetMs, 1, {
      maxIterationsPerChunk: GATE_MAX_CHUNK_ITERATIONS,
      minSplitFileMs: GATE_SPLIT_MIN_FILE_MS,
    });
    if (split.length <= GATE_MAX_SHARDS) shards = split;
  } else {
    budgetMs = GATE_FALLBACK_SHARD_BUDGET_MS;
    shards = planShards(files, iterations, GATE_FALLBACK_SHARD_BUDGET_MS);
  }
  if (shards.length > GATE_MAX_SHARDS) return { error: `the plan needs ${shards.length} shards of up to ${GATE_FALLBACK_SHARD_BUDGET_MS / 60_000} minutes, past GitHub's ${GATE_MAX_SHARDS}-job matrix limit. Next: split the PR so each part plans ${GATE_MAX_SHARDS} shards or fewer; this head's stress check stays red until then`,
    why: `GitHub refuses a matrix over ${GATE_MAX_SHARDS} jobs, and stressing only part of the changed files would let the rest land untested` };
  return { shards, budgetMs };
}

/**
 * The READY check, on a checkout of master with the change merged into it:
 * every changed test file ten times, then the test files most
 * related to the change once each, best first, until they fill the budget.
 */
export function planReady(root: string, input: { base?: string; mergeHead?: string }, weights = loadWeights(root), budgetMs = READY_RELATED_BUDGET_MS): Plan | { error: string; why?: string } {
  const { base = '', mergeHead = '' } = input;
  if (!validRef(base)) return { error: `the master commit is not a 40-hex SHA or valid ref name (got ${JSON.stringify(base.slice(0, 80))}). Next: start the check through ready-check.yml` };
  const changed = changedFiles(root, base, 'HEAD');
  if (changed.error) return { error: changed.error };
  const ranked = rankAffected(root, changed.mergeBase, 'HEAD');
  if ('error' in ranked) return ranked;
  const own = classify(root, withWrappers(root, changed.tests), weights, GATE_UNMEASURED_QUANTILE);
  const taken = new Set([...own.stress, ...own.notStressed].map(f => f.file));
  const candidates = ranked.filter(r => !taken.has(r.file)).map(r => r.file);
  const related: typeof own.stress = [];
  let spent = 0;
  for (const f of classify(root, candidates, weights).stress) {
    const cost = f.perIterationMs + f.setupMs + ITERATION_OVERHEAD_MS;
    if (spent + cost <= budgetMs) { related.push(f); spent += cost; }
  }
  const files = [...own.stress.map(f => ({ ...f, runs: DEFAULT_ITERATIONS })), ...related.map(f => ({ ...f, runs: 1 }))];
  const packed = packShards(files, DEFAULT_ITERATIONS);
  if ('error' in packed) return packed;
  return {
    ...emptyPlan('ready', files.length ? `${own.stress.length} changed test file(s) × ${DEFAULT_ITERATIONS} and the ${related.length} most related once (${(spent / 60_000).toFixed(0)} test minutes)` : 'no test file is related to this change'),
    run: files.length > 0, base, head: mergeHead, notStressed: own.notStressed, ...packed,
    files: files.map(({ file, profile, runs }) => ({ file, profile, iterations: runs, estimateMs: estimateOf(packed.shards, file) })),
    estimateMs: packed.shards.reduce((s, x) => s + x.estimateMs, 0),
  };
}

/** Add the test/e2e wrapper that owns each file's PostgreSQL arm. */
function withWrappers(root: string, files: string[]): string[] {
  return [...new Set([...files, ...files.map(f => armMode(root, f).wrapper).filter((w): w is string => !!w && existsSync(join(root, w)))])].sort();
}

const estimateOf = (shards: Shard[], file: string) => shards.flatMap(s => s.items).filter(i => i.file === file).reduce((s, i) => s + i.estimateMs, 0);

function resolveSha(root: string, ref: string): string {
  return spawnSync('git', ['rev-parse', ref], { cwd: root, encoding: 'utf8' }).stdout.trim() || ref;
}

/** Postgres-arm and E2E importers of helpers changed on master since the last night (the gate sampled them out). */
export function raceHuntHelperImporters(root: string, since = '26 hours ago'): { helpers: string[]; files: string[] } {
  const r = spawnSync('git', ['log', `--since=${since}`, '--name-only', '--format=', 'HEAD', '--', 'test/helpers'], { cwd: root, encoding: 'utf8' });
  const helpers = [...new Set((r.stdout ?? '').split('\n').filter(p => p && !p.endsWith('.test.ts') && existsSync(join(root, p))))].sort();
  if (!helpers.length) return { helpers, files: [] };
  const tests = allTestFiles(root);
  const files = new Set<string>();
  for (const h of helpers) {
    const exp = expandHelper(root, h, tests, 'race-hunt');
    for (const f of exp.listedOnly) if (f.startsWith('test/e2e/') || postgresArm(join(root, f))) files.add(f);
  }
  return { helpers, files: [...files].sort() };
}

/**
 * The race hunt targets 10 iterations per listed Postgres arm. It starts
 * with 6 shards and grows to 12, budgeting 36 minutes per 65-minute job.
 * If 10 iterations do not fit, spare capacity above the 3-iteration floor
 * rotates by day. When even the floor does not fit 12 shards, the planner
 * queues up to RACE_FLOOR_MAX_SHARDS (96) shards in at most 8 waves
 * (stress.yml max-parallel: 12).
 * Listed files take the floor before helper importers, so a widely
 * imported helper can never push a listed arm out. Files are never dropped:
 * what does not fit is `unrun` and the job fails "race hunt over budget".
 */
export function planRaceHunt(root: string, opts: { day: number; extra?: string[]; diagnostic?: boolean }, weights = loadWeights(root)): Plan {
  const list = readArmsList(root);
  const files = [...new Set([...list.files, ...(opts.extra ?? [])])].sort();
  const { stress, notStressed } = classify(root, files, weights);
  const capacity = RACE_MAX_SHARDS * RACE_SHARD_BUDGET_MS;
  const per = (f: { perIterationMs: number }) => f.perIterationMs + 3000;
  const onePass = stress.reduce((s, f) => s + per(f), 0);
  let depth = new Map(stress.map(f => [f.file, DEFAULT_ITERATIONS]));
  const unrun: string[] = [];
  if (onePass * DEFAULT_ITERATIONS > capacity) {
    const floor = Math.floor(capacity / Math.max(1, onePass));
    if (floor >= RACE_MIN_ITERATIONS) {
      depth = new Map(stress.map(f => [f.file, Math.min(DEFAULT_ITERATIONS, floor)]));
      let spare = capacity - onePass * Math.min(DEFAULT_ITERATIONS, floor);
      const order = stress.map(f => f.file);
      const offset = order.length ? (opts.day * 7) % order.length : 0;
      for (let k = 0; k < order.length && spare > 0; k++) {
        const f = stress.find(x => x.file === order[(offset + k) % order.length])!;
        const add = Math.min(DEFAULT_ITERATIONS - depth.get(f.file)!, Math.floor(spare / per(f)));
        if (add > 0) { depth.set(f.file, depth.get(f.file)! + add); spare -= add * per(f); }
      }
    } else {
      depth = new Map();
      const floor: typeof stress = [];
      const listed = new Set(list.files);
      for (const f of [...stress].sort((a, b) => Number(!listed.has(a.file)) - Number(!listed.has(b.file)))) {
        if (planShards([...floor, f], RACE_MIN_ITERATIONS, RACE_SHARD_BUDGET_MS).length <= RACE_FLOOR_MAX_SHARDS) { floor.push(f); depth.set(f.file, RACE_MIN_ITERATIONS); } else unrun.push(f.file);
      }
    }
  }
  const scheduled = stress.filter(f => depth.has(f.file));
  const shards: Shard[] = [];
  for (const iterations of [...new Set(depth.values())]) {
    const group = scheduled.filter(f => depth.get(f.file) === iterations);
    shards.push(...planShards(group, iterations, RACE_SHARD_BUDGET_MS));
  }
  shards.forEach((s, i) => { s.index = i + 1; });
  return {
    ...emptyPlan('race-hunt', `${scheduled.length} Postgres-arm file(s), ${shards.length} shard(s)`),
    run: scheduled.length > 0, diagnostic: !!opts.diagnostic, notStressed, shards, unrun,
    files: scheduled.map(f => ({ file: f.file, profile: f.profile, iterations: depth.get(f.file)!, estimateMs: estimateOf(shards, f.file) })),
    estimateMs: shards.reduce((s, x) => s + x.estimateMs, 0),
  };
}

// ── CLI ───────────────────────────────────────────────────────────────────────


/** One row per shard job; `work` is what the shard passes to `test:stress --work`. */
export const shardMatrix = (plan: Plan) => plan.shards.map(s => ({ shard: s.index, work: JSON.stringify(s.items.map(({ file, first, count, spares }) => ({ file, first, count, spares }))) }));

function writeOutputs(plan: Plan) {
  const out = process.env.GITHUB_OUTPUT;
  const matrix = { include: shardMatrix(plan) };
  const lines = [`run=${plan.run}`, `count=${plan.shards.length}`, `matrix=${JSON.stringify(matrix)}`, `reason=${plan.reason.replace(/\n/g, ' ')}`];
  if (out) appendFileSync(out, `${lines.join('\n')}\n`);
}

async function main(argv: string[]): Promise<number> {
  const [command] = argv;
  const mode = (arg(argv, '--mode') ?? 'gate') as Mode;
  if (command !== 'mine-iterations' && !MODES.includes(mode)) { console.error(`usage: scripts/stress/gate.ts plan|report --mode ${MODES.join('|')}`); return 2; }
  if (command === 'plan') {
    const env = process.env;
    let plan: Plan;
    if (mode !== 'race-hunt') {
      const result = mode === 'ready' ? planReady(ROOT, { base: env.STRESS_BASE, mergeHead: env.MERGE_HEAD }) : planGate(ROOT, { event: env.EVENT ?? '', baseSha: env.BASE_SHA, headSha: env.HEAD_SHA, stressFiles: env.STRESS_FILES, stressBase: env.STRESS_BASE, stressHead: env.STRESS_HEAD });
      if ('error' in result) {
        console.error(`::error::${mode === 'ready' ? 'READY check' : 'stress gate'}: the plan could not be computed: ${result.error}. Why: ${result.why ?? 'the gate stresses every test file the diff touches, so a guessed list could skip one'}. Docs: ${mode === 'ready' ? READY_DOCS : STRESS_DOCS}`);
        return 1;
      }
      plan = result;
    } else {
      const day = Number(env.GBRAIN_RACE_HUNT_DAY ?? Math.floor((Date.now() - Date.UTC(new Date().getUTCFullYear(), 0, 1)) / 86_400_000));
      const extra = raceHuntHelperImporters(ROOT);
      plan = planRaceHunt(ROOT, { day, extra: extra.files, diagnostic: env.EVENT === 'workflow_dispatch' });
      if (extra.files.length) console.log(`race hunt: added ${extra.files.length} Postgres-arm importer(s) of ${extra.helpers.join(', ')} (changed on master since the last night)`);
    }
    const dir = join(env.RUNNER_TEMP ?? join(ROOT, '.context'), 'stress-plan');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'plan.json'), `${JSON.stringify(plan, null, 2)}\n`);
    writeOutputs(plan);
    console.log(`${mode}: ${plan.reason}; ${plan.shards.length} shard(s), estimate ${(plan.estimateMs / 60_000).toFixed(1)} runner-minutes of tests${plan.unrun.length ? `; ${plan.unrun.length} file(s) over budget` : ''}`);
    for (const s of plan.shards) console.log(`  shard ${s.index}: ${(s.estimateMs / 60_000).toFixed(1)} min, ${s.items.map(i => `${i.file}[${i.first}..${i.first + i.count - 1}]`).join(' ')}`);
    return 0;
  }
  if (command === 'report') return reportCommand(argv, mode);
  if (command === 'mine-iterations') {
    const logs = argv.slice(1);
    const mined = mineStressIterations(logs.map(path => readFileSync(path, 'utf8')));
    if (!mined.size) { console.error('mine-iterations: no stress iterations in the given logs'); return 1; }
    const path = defaultWeightsPath('stress', ROOT);
    mkdirSync(dirname(path), { recursive: true });
    const merged = new Map([...(existsSync(path) ? Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, number>) : []), ...mined]);
    writeFileSync(path, `${JSON.stringify(Object.fromEntries([...merged].sort(([a], [b]) => (a < b ? -1 : 1))), null, 2)}\n`);
    console.log(`stress iteration weights: ${mined.size} file(s) mined from ${logs.length} log(s) into ${path} (${merged.size} total)`);
    return 0;
  }
  console.error('usage: bun scripts/stress/gate.ts plan|report --mode gate|ready|race-hunt [--plan <plan.json>] [--manifests <dir>] [--json <out>] | mine-iterations <stress-shard.log>…');
  return 2;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
