/**
 * Planning half of `bun run test:stress` (scripts/stress/run.ts) and of the
 * CI stress gate and race hunt (scripts/stress/gate.ts): which files a diff
 * touches, which execution profile each file needs, what a run costs, how
 * work splits into shards, and the replayable reproduce line.
 *
 * Pure except for the git helpers, which take an explicit cwd.
 * Docs: docs/TESTING.md#stress-gate and docs/TESTING.md#race-hunt.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { postgresArm, postgresLanes } from '../check-postgres-lane-coverage.ts';
import { defaultWeightsPath } from '../sharding.ts';

export const STRESS_DOCS = 'docs/TESTING.md#stress-gate';
export const READY_DOCS = 'scripts/stress/README.md#ready-check';
export const RACE_HUNT_DOCS = 'docs/TESTING.md#race-hunt';
export const TEST_PATH_RE = /^test\/[\w./-]+\.test\.ts$/;
export const DEFAULT_ITERATIONS = 10;
/** Helpers with more direct test importers than this are sampled (Eng fan-in rule). */
export const HELPER_FAN_IN_LIMIT = 25;
export const HELPER_SAMPLE = 10;
/** Estimated per-iteration overhead beyond a file's measured time: Bun startup plus database creation. */
export const ITERATION_OVERHEAD_MS = 3000;

export type ProfileName = 'unit' | 'serial' | 'slow' | 'postgres-arm' | 'e2e';

export interface Profile {
  name: ProfileName;
  /** `database` runs get a fresh database per iteration; `no-database` runs have DATABASE_URL unset. */
  env: 'database' | 'no-database';
  /** Backend arm recorded in receipts and failure identities. */
  arm: 'pglite' | 'pglite+postgres' | 'postgres';
  timeoutMs: number;
  /** Extra environment, mirroring the workflow's pull-request values. */
  vars: Record<string, string>;
  /** A prerequisite the runner builds once before the first iteration. */
  prereq?: 'old-binary';
}

export interface NotStressed { file: string; reason: string }

/**
 * Per-file execution specifics that differ from the suffix default. Values
 * mirror test.yml / persistence-validation.yml on pull requests; a test pins
 * the export-scale and old-binary rows to the workflow.
 */
export const SPECIAL_FILES: Record<string, Partial<Profile>> = {
  'test/export-scale.slow.test.ts': { timeoutMs: 900_000, vars: { GBRAIN_TEST_EXPORT_SCALE_PAGES: '10001' } },
  'test/entity-resolve-perf.slow.test.ts': { timeoutMs: 300_000 },
  'test/entity-card-perf.slow.test.ts': { timeoutMs: 300_000 },
  'test/eval-brainbench-e2e.slow.test.ts': { timeoutMs: 300_000 },
  'test/persistence-skill-old-binary.slow.test.ts': { timeoutMs: 180_000, prereq: 'old-binary' },
  'test/reconcile-crash-unactivated-1.slow.test.ts': { timeoutMs: 180_000 },
  'test/reconcile-crash-unactivated-2.slow.test.ts': { timeoutMs: 180_000 },
  'test/reconcile-crash-activated-1.slow.test.ts': { timeoutMs: 180_000 },
  'test/reconcile-crash-activated-2.slow.test.ts': { timeoutMs: 180_000 },
  'test/persistence-crash-robot.slow.test.ts': { timeoutMs: 300_000 },
};

/** Files no stress run can execute here, with the reason the summary prints. */
export function notStressedReason(file: string, liveKeyOnly: Set<string>): string | null {
  if (/\.live\.test\.ts$/.test(file) || file.startsWith('test/live/')) return 'paid-provider test (needs live model keys); not stressed';
  if (liveKeyOnly.has(file)) return 'needs provider keys no CI job supplies (scripts/e2e-live-key-only.txt); not stressed';
  return null;
}

/**
 * The execution profile for one file. A file with a DATABASE_URL-gated arm
 * runs both arms against a fresh database when Postgres is available, exactly
 * like persistence-validation's unit-postgres-arms job; otherwise it runs its
 * suffix lane with DATABASE_URL unset.
 */
export function profileFor(file: string, opts: { armed: boolean; postgres: boolean }): Profile {
  const special = SPECIAL_FILES[file] ?? {};
  let base: Profile;
  if (file.startsWith('test/e2e/')) base = { name: 'e2e', env: 'database', arm: 'postgres', timeoutMs: 60_000, vars: {} };
  else if (opts.armed && opts.postgres) base = { name: 'postgres-arm', env: 'database', arm: 'pglite+postgres', timeoutMs: 120_000, vars: {} };
  else if (file.endsWith('.serial.test.ts')) base = { name: 'serial', env: 'no-database', arm: 'pglite', timeoutMs: 120_000, vars: {} };
  else if (file.endsWith('.slow.test.ts')) base = { name: 'slow', env: 'no-database', arm: 'pglite', timeoutMs: 120_000, vars: {} };
  else base = { name: 'unit', env: 'no-database', arm: 'pglite', timeoutMs: 60_000, vars: {} };
  return { ...base, ...special, vars: { ...base.vars, ...(special.vars ?? {}) }, name: base.name, env: base.env, arm: base.arm };
}

let lanes: Map<string, string> | undefined;

/**
 * How a file's DATABASE_URL-gated PostgreSQL arm runs. A file in
 * test/postgres-unit-arms.txt or a DATABASE_URL workflow step runs it with
 * DATABASE_URL set (`armed`); a file whose only lane is a test/e2e wrapper
 * (registerPostgresTests, GBRAIN_TEST_BACKEND=postgres) runs it only through
 * that wrapper, so the wrapper is stressed instead.
 */
export function armMode(root: string, file: string): { armed: boolean; wrapper?: string } {
  if (file.startsWith('test/e2e/') || !existsSync(join(root, file)) || !postgresArm(join(root, file))) return { armed: false };
  lanes ??= postgresLanes();
  const lane = lanes.get(file);
  return lane?.startsWith('test/e2e/') ? { armed: false, wrapper: lane } : { armed: true };
}

/** Database URLs and tokens never reach a printed line. */
export function redact(text: string): string {
  return text
    .replace(/\b(postgres(?:ql)?:\/\/[^:/@\s]+):[^@\s]*@/gi, '$1:***@')
    .replace(/\b(PGPASSWORD|[A-Z_]*(?:TOKEN|API_KEY|SECRET))=\S+/g, '$1=***');
}

export interface ReproduceInput {
  file: string; iterations: number; firstIteration: number; seed: number;
  postgres: boolean; randomize?: boolean;
}

/** The exact local command that replays a stress context. Never carries a credential. */
export function reproduceLine(r: ReproduceInput): string {
  const parts = ['bun run test:stress', r.file, '--iterations', String(r.iterations)];
  if (r.firstIteration !== 1) parts.push('--first-iteration', String(r.firstIteration));
  parts.push('--seed', String(r.seed));
  if (r.postgres) parts.push('--postgres');
  if (r.randomize) parts.push('--randomize');
  return redact(parts.join(' '));
}

/** Deterministic base seed for a file at a commit, so a replay without --seed repeats the CI seeds. */
export function defaultSeed(sha: string, file: string): number {
  return parseInt(createHash('sha256').update(`${sha}\0${file}`).digest('hex').slice(0, 8), 16) % 1_000_000;
}

/** A ref from a dispatch input: a 40-hex SHA or a name `git check-ref-format --allow-onelevel` accepts. */
export function validRef(ref: string): boolean {
  if (/^[0-9a-f]{40}$/.test(ref)) return true;
  if (!/^[\w./-]+$/.test(ref) || ref.startsWith('-')) return false;
  return spawnSync('git', ['check-ref-format', '--allow-onelevel', ref], { encoding: 'utf8' }).status === 0;
}

/** Split a dispatch `stress_files` value; every entry must be a repo-relative test path. */
export function parseFileList(value: string): { files: string[]; invalid: string[] } {
  const entries = value.split(/[\s,]+/).filter(Boolean);
  return { files: [...new Set(entries.filter(f => TEST_PATH_RE.test(f) && !f.includes('..')))], invalid: entries.filter(f => !TEST_PATH_RE.test(f) || f.includes('..')) };
}

function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? '', err: (r.stderr ?? '').trim() };
}

export interface ChangedFiles { tests: string[]; helpers: string[]; mergeBase: string; error?: string }

/**
 * Test files and test helpers added or modified versus the merge base of
 * `base` and `head` (renames at their new path, deletions skipped). Without
 * `head`, the working tree and untracked files count, for local runs.
 */
export function changedFiles(cwd: string, base: string, head?: string): ChangedFiles {
  const mb = git(cwd, ['merge-base', base, head ?? 'HEAD']);
  if (!mb.ok) {
    return { tests: [], helpers: [], mergeBase: '', error: `cannot compute the merge base of ${base} and ${head ?? 'HEAD'} (${mb.err || 'no common history'}). Next: git fetch --no-tags origin ${base.replace(/^origin\//, '')} and fetch enough history for both commits (actions/checkout fetch-depth: 0), then re-run` };
  }
  const mergeBase = mb.out.trim();
  const diff = git(cwd, ['diff', '--name-status', '-M', '--no-color', mergeBase, ...(head ? [head] : [])]);
  if (!diff.ok) return { tests: [], helpers: [], mergeBase, error: `git diff against ${mergeBase} failed (${diff.err}). Next: fetch both commits and re-run` };
  const paths: string[] = [];
  for (const line of diff.out.split('\n')) {
    const cols = line.split('\t');
    const status = cols[0] ?? '';
    if (!status || status.startsWith('D')) continue;
    paths.push(status.startsWith('R') || status.startsWith('C') ? cols[2]! : cols[1]!);
  }
  if (!head) {
    const untracked = git(cwd, ['ls-files', '--others', '--exclude-standard']);
    if (untracked.ok) paths.push(...untracked.out.split('\n').filter(Boolean));
  }
  const unique = [...new Set(paths)].sort();
  return {
    tests: unique.filter(p => TEST_PATH_RE.test(p) && !p.startsWith('test/fixtures/')),
    helpers: unique.filter(p => p.startsWith('test/helpers/') && /\.(ts|js|mjs)$/.test(p) && !p.endsWith('.test.ts')),
    mergeBase,
  };
}

/** Every `*.test.ts` under test/ (fixtures excluded), repo-relative and sorted. */
export function allTestFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const rel = relative(root, full).replace(/\\/g, '/');
      if (rel === 'test/fixtures' || entry === 'node_modules') continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (TEST_PATH_RE.test(rel)) out.push(rel);
    }
  };
  walk(join(root, 'test'));
  return out;
}

const IMPORT_RE = /(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"](\.{1,2}\/[^'"]+)['"]/gm;

/** Test files that import `helper` directly (relative specifiers, with or without the extension). */
export function directImporters(root: string, helper: string, tests: string[]): string[] {
  const target = helper.replace(/\.(ts|js|mjs)$/, '');
  return tests.filter(test => {
    const text = readFileSync(join(root, test), 'utf8');
    for (const [, spec] of text.matchAll(IMPORT_RE)) {
      const resolved = normalize(join(dirname(test), spec!)).replace(/\\/g, '/').replace(/\.(ts|js|mjs)$/, '').replace(/\/index$/, '');
      if (resolved === target) return true;
    }
    return false;
  });
}

/** Seeded Fisher-Yates over a sorted copy: the same head SHA always samples the same importers. */
export function seededSample<T>(items: T[], count: number, seed: string): T[] {
  let state = parseInt(createHash('sha256').update(seed).digest('hex').slice(0, 8), 16) || 1;
  const next = () => { state = (state + 0x6d2b79f5) | 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [copy[i], copy[j]] = [copy[j]!, copy[i]!]; }
  return copy.slice(0, count);
}

export interface HelperExpansion {
  helper: string;
  importers: number;
  /** Files the gate stresses because of this helper. */
  stressed: string[];
  /** Importers left out by the fan-in rule, listed in the summary. */
  listedOnly: string[];
  /** The part of `stressed` picked by the sample, and the next importers in the same seeded order. */
  sample: string[];
  spares: string[];
  mode: 'all-importers' | 'sampled';
}

/**
 * Eng fan-in rule: a changed helper with at most 25 direct test importers
 * stresses all of them; above 25, its own tests plus a deterministic sample of
 * 10 importers seeded by the head SHA, and the rest are listed. Changed test
 * files are added by the caller and are never sampled.
 */
export function expandHelper(root: string, helper: string, tests: string[], headSha: string): HelperExpansion {
  const importers = directImporters(root, helper, tests);
  if (importers.length <= HELPER_FAN_IN_LIMIT) return { helper, importers: importers.length, stressed: importers, listedOnly: [], sample: [], spares: [], mode: 'all-importers' };
  const stem = helper.split('/').pop()!.replace(/\.(ts|js|mjs)$/, '');
  const own = tests.filter(t => t.split('/').pop()!.replace(/(\.(serial|slow|unit))?\.test\.ts$/, '') === stem);
  const order = seededSample(importers.filter(f => !own.includes(f)), HELPER_SAMPLE * 2, `${headSha}\0${helper}`);
  const sample = order.slice(0, HELPER_SAMPLE);
  const stressed = [...new Set([...own, ...sample])].sort();
  return { helper, importers: importers.length, stressed, listedOnly: importers.filter(f => !stressed.includes(f)), sample, spares: order.slice(HELPER_SAMPLE), mode: 'sampled' };
}

/**
 * For each file that only a sample picked, the importers to stress in its place when nothing in it runs. A changed test
 * file, a helper's own test and an importer of a narrow helper get none: those have to run. Every replacement needs the
 * same setup as the file it stands in for, and `fits` can refuse one.
 */
export function replacementsFor(root: string, changedTests: string[], helpers: HelperExpansion[], fits: (file: string) => boolean = () => true): Map<string, string[]> {
  const stressed = new Set([...changedTests, ...helpers.flatMap(h => h.stressed)]);
  const required = new Set([...changedTests, ...helpers.flatMap(h => h.stressed.filter(f => !h.sample.includes(f)))]);
  const setup = (file: string) => profileFor(file, { armed: armMode(root, file).armed, postgres: true });
  const out = new Map<string, string[]>();
  for (const h of helpers) {
    const spares = h.spares.filter(f => !stressed.has(f) && !stressNeedsAddon(f) && !setup(f).prereq && fits(f));
    h.sample.forEach((file, i) => {
      if (required.has(file) || out.has(file)) return;
      const same = spares.filter(f => setup(f).env === setup(file).env);
      if (same.length) out.set(file, same.map((_, k) => same[(i + k) % same.length]!));
    });
  }
  return out;
}

/** Files whose stress coverage requires the compiled addon, not an incidental shard neighbour. */
export function stressNeedsAddon(file: string): boolean {
  return /^test\/e2e\/shadow-write-compare(?:-[\w-]+)?\.test\.ts$/.test(file) || new Set([
    'test/backup-rust-restore-format7-seed.test.ts', 'test/e2e/shadow-en-us-purge-readiness.test.ts',
    'test/e2e/shadow-owner-only-marks-lock.test.ts', 'test/e2e/shadow-seed-state.test.ts',
    'test/engine-parity/part7-seeded-embedding-withdrawal.test.ts',
    'test/rust-engine-shadow-reseed-refusal.test.ts', 'test/rust-engine-store.test.ts',
    'test/shadow-seed-command.test.ts', 'test/shadow-seed-pieces.test.ts', 'test/shadow-seed-state.test.ts',
    'test/shadow-seed.test.ts', 'test/shadow-store-admission-format7.test.ts',
    'test/shadow-store-admission.test.ts', 'test/shadow-write-compare.test.ts',
  ]).has(file);
}

/** CI run 48275478930 addon-enabled maxima, rounded up; stale no-addon cache values must not win. */
const ADDON_ITERATION_FLOORS: Record<string, number> = {
  'test/shadow-seed-pieces.test.ts': 111_000,
  'test/shadow-seed.test.ts': 53_000,
  'test/shadow-seed-command.test.ts': 32_000,
  'test/e2e/shadow-owner-only-marks-lock.test.ts': 47_000,
  'test/shadow-write-compare.test.ts': 96_000,
  'test/shadow-seed-state.test.ts': 10_000,
};

export interface WorkItem { file: string; first: number; count: number; estimateMs: number; spares?: string[] }
export interface Shard { index: number; items: WorkItem[]; estimateMs: number }
export interface PlanShardsOptions {
  /** Optional upper bound on iterations of one file placed in a single chunk (and therefore on one shard). */
  maxIterationsPerChunk?: number;
  /** Minimum full-file estimate (ms) before `maxIterationsPerChunk` splits a file. */
  minSplitFileMs?: number;
}

/**
 * Split files into work items (a file's iterations are chunked when they exceed
 * the budget, `f.maxIterations`, or `opts.maxIterationsPerChunk`) and pack them
 * into the fewest shards whose estimates stay within `budgetMs` while never
 * placing two chunks of the same file on the same shard. No shard-count cap:
 * runners queue. `f.runs` overrides `iterations` for one file.
 */
export function planShards(
  files: Array<{ file: string; perIterationMs: number; setupMs?: number; addon?: boolean; maxIterations?: number; runs?: number }>,
  iterations: number,
  budgetMs: number,
  firstIteration = 1,
  opts?: PlanShardsOptions,
): Shard[] {
  // Different addon availability means different coverage and timings. Never mix the two profiles.
  if (files.some(f => f.addon) && files.some(f => !f.addon)) {
    return [false, true].flatMap(addon => planShards(files.filter(f => !!f.addon === addon), iterations, budgetMs, firstIteration, opts))
      .map((shard, index) => ({ ...shard, index: index + 1 }));
  }
  const chunkCap = typeof opts?.maxIterationsPerChunk === 'number' && Number.isFinite(opts.maxIterationsPerChunk) && opts.maxIterationsPerChunk >= 1
    ? Math.floor(opts.maxIterationsPerChunk)
    : undefined;
  const minSplitFileMs = typeof opts?.minSplitFileMs === 'number' && Number.isFinite(opts.minSplitFileMs) && opts.minSplitFileMs > 0
    ? opts.minSplitFileMs
    : 0;
  const items: WorkItem[] = [];
  for (const f of files) {
    const per = f.perIterationMs + ITERATION_OVERHEAD_MS;
    const setupMs = f.setupMs ?? 0;
    const runs = f.runs ?? iterations;
    const fullEstimateMs = setupMs + per * runs;
    const optCap = chunkCap !== undefined && fullEstimateMs >= minSplitFileMs ? chunkCap : runs;
    const chunk = Math.max(1, Math.min(runs, f.maxIterations ?? runs, optCap, Math.floor((budgetMs - setupMs) / per)));
    for (let first = 0; first < runs; first += chunk) {
      const count = Math.min(chunk, runs - first);
      items.push({ file: f.file, first: firstIteration + first, count, estimateMs: setupMs + per * count });
    }
  }
  if (!items.length) return [];
  items.sort((a, b) => b.estimateMs - a.estimateMs || (a.file < b.file ? -1 : a.file > b.file ? 1 : a.first - b.first));
  const chunksByFile = new Map<string, number>();
  for (const item of items) chunksByFile.set(item.file, (chunksByFile.get(item.file) ?? 0) + 1);
  const maxChunksPerFile = Math.max(...chunksByFile.values());
  const splitFiles = new Set([...chunksByFile].filter(([, c]) => c > 1).map(([f]) => f));
  const total = items.reduce((s, i) => s + i.estimateMs, 0);
  const startShards = Math.min(items.length, Math.max(1, Math.ceil(total / budgetMs), maxChunksPerFile));
  for (let n = startShards; ; n++) {
    const shards: Shard[] = Array.from({ length: n }, (_, i) => ({ index: i + 1, items: [], estimateMs: 0 }));
    const shardFiles = splitFiles.size ? Array.from({ length: n }, () => new Set<string>()) : undefined;
    for (const item of items) {
      const checkFile = shardFiles !== undefined && splitFiles.has(item.file);
      let targetIdx = -1;
      for (let idx = 0; idx < shards.length; idx++) {
        if (checkFile && shardFiles[idx]!.has(item.file)) continue;
        if (targetIdx === -1 || shards[idx]!.estimateMs < shards[targetIdx]!.estimateMs) targetIdx = idx;
      }
      shards[targetIdx]!.items.push(item);
      shards[targetIdx]!.estimateMs += item.estimateMs;
      if (checkFile) shardFiles[targetIdx]!.add(item.file);
    }
    if (shards.every(s => s.estimateMs <= budgetMs || s.items.length === 1) || n >= items.length) {
      return shards.filter(s => s.items.length).map((s, index) => ({ ...s, index: index + 1 }));
    }
  }
}

export interface Weights { unit: Map<string, number>; serialSeconds: Map<string, number>; e2e: Map<string, number>; arms: Map<string, number>; stress?: Map<string, number> }

/** Measured stress iterations (milliseconds), stored in CI cache / .context/shard-weights and mined by `gate.ts mine-iterations`; read before the lane maps. */
export const STRESS_ITERATION_WEIGHTS = '.context/shard-weights/stress-iteration-weights.json';

const loadMap = (path: string): Map<string, number> => {
  if (!existsSync(path)) return new Map();
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return new Map();
    const out = new Map<string, number>();
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) out.set(k, v);
    }
    return out;
  } catch {
    return new Map();
  }
};

export function loadWeights(root: string): Weights {
  return {
    unit: loadMap(defaultWeightsPath('unit', root)),
    serialSeconds: loadMap(defaultWeightsPath('serial', root)),
    e2e: loadMap(defaultWeightsPath('e2e', root)),
    arms: loadMap(defaultWeightsPath('pg-arms', root)),
    stress: loadMap(defaultWeightsPath('stress', root)),
  };
}

const quantile = (values: number[], q: number, emptyDefault = 30_000) => { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)]! : emptyDefault; };

/**
 * Per-file median of the stress iterations in `logs` (stress shard job logs: `✓|✗ <file> iteration N (seed S) 12.3s`), in
 * milliseconds. A stress iteration can cost more than the file's lane run (a fresh database per iteration).
 */
export function mineStressIterations(logs: string[]): Map<string, number> {
  const samples = new Map<string, number[]>();
  for (const log of logs) {
    for (const m of log.matchAll(/[✓✗] (test\/[\w./-]+\.test\.ts) iteration \d+ \(seed \d+\) ([\d.]+)s/g)) {
      samples.set(m[1]!, [...(samples.get(m[1]!) ?? []), Math.round(Number(m[2]) * 1000)]);
    }
  }
  return new Map([...samples].map(([file, ms]) => {
    const sorted = [...ms].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return [file, sorted.length % 2 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)];
  }));
}

/**
 * Measured milliseconds for one iteration of `file` in `profile`: a measured stress iteration first, else the lane's
 * weight, else the lane's `unmeasured` quantile (p75 unless the caller asks for a more conservative one).
 */
export function iterationEstimateMs(file: string, profile: ProfileName, w: Weights, unmeasured = 0.75): number {
  if (stressNeedsAddon(file)) {
    // Split E2E suites retain the 180-second file bound. Reserve that bound until measured separately.
    const floor = ADDON_ITERATION_FLOORS[file] ?? (file.startsWith('test/e2e/shadow-write-compare') ? 180_000 : 0);
    const cached = w.stress?.get(file) ?? (profile === 'e2e' ? w.e2e.get(file) : w.unit.get(file)) ?? 30_000;
    return Math.max(floor, cached);
  }
  const stressed = w.stress?.get(file);
  if (stressed !== undefined) return stressed;
  switch (profile) {
    case 'postgres-arm': return w.arms.get(file) ?? quantile([...w.arms.values()], unmeasured);
    case 'e2e': return w.e2e.get(file) ?? quantile([...w.e2e.values()], unmeasured);
    case 'serial': return (w.serialSeconds.get(file) ?? quantile([...w.serialSeconds.values()], unmeasured, 30)) * 1000;
    case 'slow': return w.unit.get(file) ?? 120_000;
    default: return w.unit.get(file) ?? quantile([...w.unit.values()], unmeasured);
  }
}
