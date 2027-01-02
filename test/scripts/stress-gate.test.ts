/**
 * scripts/stress/gate.ts: the PR stress gate and race-hunt planner and
 * reporter (docs/TESTING.md#stress-gate, docs/TESTING.md#race-hunt).
 * GitHub calls go through a recorded fake client.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubClient } from '../../scripts/lib/gh-issue.ts';
import {
  GATE_MAX_SHARDS, RACE_FLOOR_MAX_SHARDS, RACE_MAX_SHARDS, RACE_MIN_ITERATIONS, RACE_SHARD_BUDGET_MS, buildReport, loadExemptions, matchExemption, missingWork,
  parseExemptionBlocks, planGate, planRaceHunt, shardTimings, type GhIssue, type Plan, type StressFailure, shardMatrix,
} from '../../scripts/stress/gate.ts';
import type { Weights } from '../../scripts/stress/plan.ts';

const REPO = join(import.meta.dir, '..', '..');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function repo(files: Record<string, string>): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-stress-gate-'));
  dirs.push(root);
  const git = (...args: string[]) => spawnSync('git', args, { cwd: root, encoding: 'utf8' }).stdout.trim();
  git('init', '-q', '-b', 'master'); git('config', 'user.email', 's@example.invalid'); git('config', 'user.name', 's'); git('config', 'commit.gpgsign', 'false');
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  git('add', '-A'); git('commit', '-qm', 'base');
  return { root, base: git('rev-parse', 'HEAD') };
}
const commit = (root: string, files: Record<string, string>) => {
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  spawnSync('git', ['add', '-A'], { cwd: root }); spawnSync('git', ['commit', '-qm', 'pr'], { cwd: root });
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).stdout.trim();
};
const weights = (arms: Record<string, number> = {}): Weights => ({ unit: new Map(), serialSeconds: new Map(), e2e: new Map(), arms: new Map(Object.entries(arms)) });
const isPlan = (p: Plan | { error: string }): Plan => { if ('error' in p) throw new Error(p.error); return p; };

describe('gate plan', () => {
  test('outside pull_request and merge_group the gate succeeds with "not a PR event"', () => {
    for (const event of ['push', 'schedule', 'workflow_dispatch']) {
      const plan = isPlan(planGate(REPO, { event }, weights()));
      expect(plan).toMatchObject({ run: false, reason: 'not a PR event' });
      const report = buildReport({ plan, planResult: 'success', shardsResult: 'skipped', manifests: [], exemptions: { exemptions: [], openIssues: [] }, today: '2026-10-05', artifact: '' });
      expect(report.exit).toBe(0);
      expect(report.summary).toContain('**Passed:** not a PR event.');
    }
  });

  test('a merge group plans every changed test file at 10 iterations, and lists paid-provider files as not stressed', () => {
    const { root, base } = repo({ 'test/a.test.ts': "test('a', () => {});\n", 'test/b.test.ts': "test('b', () => {});\n" });
    const head = commit(root, { 'test/a.test.ts': "test('a2', () => {});\n", 'test/e2e/x.live.test.ts': "test('paid', () => {});\n", 'test/c.serial.test.ts': "test('c', () => {});\n" });
    const plan = isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, weights()));
    expect(plan.run).toBe(true);
    expect(plan.files.map(f => [f.file, f.profile, f.iterations])).toEqual([['test/a.test.ts', 'unit', 10], ['test/c.serial.test.ts', 'serial', 10]]);
    expect(plan.notStressed).toEqual([{ file: 'test/e2e/x.live.test.ts', reason: expect.stringContaining('paid-provider') }]);
    expect(plan.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(20);
  });

  test('a sampled importer of a wide helper carries its replacements to the shard; a changed test file carries none', () => {
    const imp = (i: number) => `test/imp-${String(i).padStart(2, '0')}.test.ts`;
    const body = "import { h } from './helpers/wide.ts';\n";
    const { root, base } = repo({ 'test/helpers/wide.ts': '', ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [imp(i), body])) });
    const head = commit(root, { 'test/helpers/wide.ts': 'export const h = 1;\n', 'test/changed.test.ts': body });
    const plan = isPlan(planGate(root, { event: 'pull_request', baseSha: base, headSha: head }, { ...weights(), unit: new Map(Array.from({ length: 40 }, (_, i) => [imp(i), i ? 1000 : 600_000] as [string, number])) }));
    const work = shardMatrix(plan).flatMap(s => JSON.parse(s.work) as Array<{ file: string; spares?: string[] }>);
    const { sample, spares } = plan.helpers[0]!;
    expect(new Set(work.map(w => w.file))).toEqual(new Set([...sample, 'test/changed.test.ts']));
    for (const w of work) expect([...(w.spares ?? [])].sort()).toEqual(w.file === 'test/changed.test.ts' ? [] : spares.filter(f => f !== imp(0) && f !== 'test/changed.test.ts').sort());
  });

  test('a pull-request push runs each changed test file once, and says so when one fails', () => {
    const { root, base } = repo({ 'test/a.test.ts': "test('a', () => {});\n" });
    const head = commit(root, { 'test/a.test.ts': "test('a2', () => {});\n", 'test/c.serial.test.ts': "test('c', () => {});\n" });
    const plan = isPlan(planGate(root, { event: 'pull_request', baseSha: base, headSha: head }, weights()));
    expect(plan.reason).toBe('2 file(s) × 1 iteration');
    expect(plan.files.map(f => [f.file, f.iterations])).toEqual([['test/a.test.ts', 1], ['test/c.serial.test.ts', 1]]);
    const files = plan.files.map(f => f.file);
    const report = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [manifest(files, [failure({ iteration: 1 })])], exemptions: { exemptions: [], openIssues: [] }, today: '2026-12-23', artifact: '' });
    expect(report.exit).toBe(1);
    expect(report.errors[0]).toContain('stress gate: failed. Find the cause before this change lands. Why: the file does not pass with this change.');
  });

  test('a changed file with no measured weight is planned at its lane p95 and split under the 12-minute budget', () => {
    const { root, base } = repo({ 'test/a.test.ts': "test('a', () => {});\n" });
    const head = commit(root, { 'test/new.test.ts': "test('new', () => {});\n" });
    const unit = new Map(Array.from({ length: 20 }, (_, i) => [`test/w${i}.test.ts`, (i + 1) * 10_000] as [string, number]));
    const plan = isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, { ...weights(), unit }));
    expect(plan.files).toEqual([{ file: 'test/new.test.ts', profile: 'unit', iterations: 10, estimateMs: 10 * (190_000 + 3000) }]);
    expect(plan.shards.map(s => s.items.reduce((n, i) => n + i.count, 0)).sort()).toEqual([1, 3, 3, 3]);
    expect(plan.shards.every(s => s.estimateMs <= 12 * 60_000)).toBe(true);
    expect(plan.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(10);
  });

  test('a plan past 256 shards at 12 minutes is re-planned at 25 minutes so GitHub accepts the matrix', () => {
    const { root, base } = repo({ 'test/a.test.ts': "test('a', () => {});\n" });
    const files = Array.from({ length: 130 }, (_, i) => `test/n${i}.test.ts`);
    const head = commit(root, Object.fromEntries(files.map(f => [f, "test('n', () => {});\n"])));
    const unit = new Map(files.map(f => [f, 100_000] as [string, number]));
    const plan = isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, { ...weights(), unit }));
    expect(plan.shards.length).toBeLessThanOrEqual(256);
    expect(plan.shards.some(s => s.estimateMs > 12 * 60_000)).toBe(true);
    expect(plan.shards.every(s => s.estimateMs <= 25 * 60_000)).toBe(true);
    expect(plan.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(1300);
  });

  test('a plan still past 256 shards at 25 minutes fails with a named error instead of a matrix GitHub refuses', () => {
    const { root, base } = repo({ 'test/a.test.ts': "test('a', () => {});\n" });
    const files = Array.from({ length: 257 }, (_, i) => `test/n${i}.test.ts`);
    const head = commit(root, Object.fromEntries(files.map(f => [f, "test('n', () => {});\n"])));
    const unit = new Map(files.map(f => [f, 100_000] as [string, number]));
    const result = planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, { ...weights(), unit });
    const { error, why } = result as { error: string; why?: string };
    expect(error).toContain("GitHub's 256-job matrix limit");
    expect(error).toContain('Next: split the PR so each part plans 256 shards or fewer');
    expect(error).not.toContain('stress_files');
    expect(why).toContain('would let the rest land untested');
  });

  test('a missing merge base fails the plan with the fetch next step', () => {
    const { root } = repo({ 'test/a.test.ts': '' });
    const result = planGate(root, { event: 'merge_group', baseSha: 'f'.repeat(40), headSha: 'HEAD' }, weights());
    expect('error' in result && result.error).toContain('Next: git fetch');
    const report = buildReport({ plan: undefined, planResult: 'failure', shardsResult: 'skipped', manifests: [], exemptions: { exemptions: [], openIssues: [] }, today: '2026-10-05', artifact: '' });
    expect(report.exit).toBe(1);
    expect(report.summary).toContain('fetch it (`git fetch --no-tags origin master`)');
  });

  test('dispatch inputs are validated before use and the run is labeled diagnostic', () => {
    expect(planGate(REPO, { event: 'workflow_dispatch', stressFiles: 'test/a.test.ts $(curl x)' }, weights())).toMatchObject({ error: expect.stringContaining('not repo-relative test files') });
    expect(planGate(REPO, { event: 'workflow_dispatch', stressBase: 'master;id' }, weights())).toMatchObject({ error: expect.stringContaining('must be 40-hex SHAs or valid ref names') });
    const plan = isPlan(planGate(REPO, { event: 'workflow_dispatch', stressFiles: 'test/scripts/stress-plan.test.ts' }, weights()));
    expect(plan).toMatchObject({ run: true, diagnostic: true });
    const workflow = readFileSync(join(REPO, '.github/workflows/stress.yml'), 'utf8');
    expect(workflow).not.toMatch(/run:[^\n]*\$\{\{\s*inputs\./);
  });

  test('Stress plan uses treeless partial clone: a pull request fetches the history of its own two commits, every other event all of it', () => {
    type Wf = { jobs: { plan: { steps: Array<{ name?: string; if?: string; run?: string; uses?: string; with?: Record<string, unknown> }> } } };
    const parsed = parseYaml(readFileSync(join(REPO, '.github/workflows/stress.yml'), 'utf8')) as Wf;
    const checkouts = parsed.jobs.plan.steps.filter(s => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts.length).toBe(2);
    for (const s of checkouts) {
      expect(s.with).toEqual({ ref: '${{ inputs.ref }}', 'fetch-depth': "${{ github.event_name == 'pull_request' && 1 || 0 }}", filter: "${{ github.event_name != 'pull_request' && 'tree:0' || '' }}" });
    }
    const history = parsed.jobs.plan.steps.find(s => s.name?.startsWith('Fetch the history'))!;
    expect(history.if).toBe("github.event_name == 'pull_request'");
    expect(history.run).toContain('--filter=tree:0 --unshallow origin "$BASE_SHA" "$HEAD_SHA"');
  });
});

describe('the gate answers within 120 seconds of a pull-request push', () => {
  type Step = { name?: string; run?: string; uses?: string; with?: Record<string, string>; env?: Record<string, string> };
  const jobs = (parseYaml(readFileSync(join(REPO, '.github/workflows/stress.yml'), 'utf8')) as { jobs: Record<string, { env?: Record<string, string>; steps: Step[] }> }).jobs;

  test('a pull-request shard holds 6 minutes of tests and runs eight files at a time; the merge queue keeps 12 minutes, one at a time', () => {
    const files = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`test/slow-${i}.test.ts`, "import { test } from 'bun:test';\ntest('a', () => {});\n"]));
    const { root, base } = repo({ 'src/a.ts': '1\n' });
    const head = commit(root, files);
    const slow = weights(); for (const f of Object.keys(files)) slow.unit.set(f, 100_000);
    const push = isPlan(planGate(root, { event: 'pull_request', baseSha: base, headSha: head }, slow));
    expect(push.budgetMs).toBe(6 * 60_000);
    expect(push.shards.flatMap(s => s.items.map(w => w.file)).sort()).toEqual(Object.keys(files).sort());
    expect(isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, slow)).budgetMs).toBe(12 * 60_000);
    const run = jobs.shards!.steps.find(s => s.name === 'Run planned iterations')!;
    expect(jobs.shards!.env!.STRESS_WORKERS).toBe("${{ inputs.mode == 'gate' && github.event_name == 'pull_request' && 8 || 1 }}");
    expect(run.run).toContain('--workers "$STRESS_WORKERS"');
    for (const script of [jobs.shards!.steps.find(s => s.name === 'Start Postgres')!.run, run.run]) expect(script).toContain('for (( n = 1; n <= STRESS_WORKERS; n++ )); do');
  });

  test('the result job installs no package: the files it checks out hold everything its programs import', () => {
    const steps = jobs.result!.steps;
    expect(steps.filter(s => s.run?.includes('install'))).toEqual([]);
    const lists = steps.filter(s => s.uses?.startsWith('actions/checkout@')).map(s => s.with!['sparse-checkout']!.trim().split('\n'));
    expect(lists).toHaveLength(2);
    expect(lists[1]).toEqual(lists[0]!);
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-stress-result-'));
    dirs.push(dir);
    for (const path of lists[0]!) cpSync(join(REPO, path), join(dir, path), { recursive: true });
    for (const program of ['scripts/stress/report.ts', 'scripts/ci-shard-weights.ts']) {
      expect(steps.some(s => s.run?.includes(`bun ${program} `)), program).toBe(true);
      const r = spawnSync(process.execPath, ['-e', `await import(${JSON.stringify(join(dir, program))}); console.log('loaded');`], { cwd: dir, encoding: 'utf8' });
      expect(r.stdout.trim(), `${program}: ${r.stderr}`).toBe('loaded');
    }
  });
});

describe('PostgreSQL arm routing', () => {
  // A wrapper-laned arm (registerPostgresTests) never runs with DATABASE_URL
  // alone; the #5927 replay flagged it "never connected" 10 of 10 times.
  test('a file whose arm runs through a test/e2e wrapper is stressed with that wrapper', () => {
    const plan = isPlan(planGate(REPO, { event: 'workflow_dispatch', stressFiles: 'test/autopilot-auto-drain-dispatch.test.ts' }, weights()));
    expect(plan.files.map(f => [f.file, f.profile])).toEqual([['test/autopilot-auto-drain-dispatch.test.ts', 'unit'], ['test/e2e/autopilot-auto-drain-dispatch.test.ts', 'e2e']]);
  });

  test('a listed unit-lane arm runs both arms against a fresh database', () => {
    const plan = isPlan(planGate(REPO, { event: 'workflow_dispatch', stressFiles: 'test/managed-lint.test.ts' }, weights()));
    expect(plan.files.map(f => [f.file, f.profile])).toEqual([['test/managed-lint.test.ts', 'postgres-arm']]);
  });
});

describe('race hunt plan', () => {
  const list = (n: number) => Array.from({ length: n }, (_, i) => `test/arm-${String(i).padStart(2, '0')}.test.ts`);
  function armsRepo(n: number) {
    const files: Record<string, string> = { 'test/postgres-unit-arms.txt': `${list(n).join('\n')}\n` };
    for (const f of list(n)) files[f] = "for (const b of testBackends()) describe(b, () => { test('x', () => {}); });\n";
    return repo(files).root;
  }

  test('every listed file runs 10 iterations when the set fits 12 shards of 55 minutes', () => {
    const root = armsRepo(20);
    const plan = planRaceHunt(root, { day: 3 }, weights(Object.fromEntries(list(20).map(f => [f, 60_000]))));
    expect(plan.files.every(f => f.iterations === 10 && f.profile === 'postgres-arm')).toBe(true);
    expect(plan.unrun).toEqual([]);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_MAX_SHARDS);
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('past 12 shards depth drops to no fewer than 3 nightly and the spare capacity rotates by day', () => {
    const root = armsRepo(30);
    const w = weights(Object.fromEntries(list(30).map(f => [f, 4 * 60_000])));
    const monday = planRaceHunt(root, { day: 1 }, w);
    const tuesday = planRaceHunt(root, { day: 2 }, w);
    expect(monday.unrun).toEqual([]);
    expect(monday.files.every(f => f.iterations >= RACE_MIN_ITERATIONS && f.iterations <= 10)).toBe(true);
    expect(monday.files.length).toBe(30);
    const deep = (p: Plan) => p.files.filter(f => f.iterations > Math.min(...p.files.map(x => x.iterations))).map(f => f.file);
    expect(deep(monday)).not.toEqual(deep(tuesday));
    expect(monday.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('a 3-iteration floor past 12 shards runs every file in a second group of up to 24 shards', () => {
    const root = armsRepo(20);
    const plan = planRaceHunt(root, { day: 0 }, weights(Object.fromEntries(list(20).map(f => [f, 15 * 60_000]))));
    expect(plan.unrun).toEqual([]);
    expect(plan.files.map(f => f.file)).toEqual(list(20));
    expect(plan.files.every(f => f.iterations === RACE_MIN_ITERATIONS)).toBe(true);
    expect(plan.shards.length).toBeGreaterThan(RACE_MAX_SHARDS);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('a 3-iteration floor past 24 shards runs every file in a third group of up to 36 shards', () => {
    const root = armsRepo(30);
    const plan = planRaceHunt(root, { day: 0 }, weights(Object.fromEntries(list(30).map(f => [f, 15 * 60_000]))));
    expect(plan.unrun).toEqual([]);
    expect(plan.files.map(f => f.file)).toEqual(list(30));
    expect(plan.files.every(f => f.iterations === RACE_MIN_ITERATIONS)).toBe(true);
    expect(plan.shards.length).toBeGreaterThan(2 * RACE_MAX_SHARDS);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('a set that does not fit at 3 iterations fails "race hunt over budget" naming the unrun files', () => {
    const root = armsRepo(40);
    const plan = planRaceHunt(root, { day: 0 }, weights(Object.fromEntries(list(40).map(f => [f, 40 * 60_000]))));
    expect(plan.unrun.length).toBeGreaterThan(0);
    const report = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [], exemptions: { exemptions: [], openIssues: [] }, today: '2026-10-05', artifact: '' });
    expect(report.exit).toBe(1);
    expect(report.summary).toContain('### Race hunt over budget');
    expect(report.errors.join('\n')).toContain('race hunt over budget');
    for (const f of plan.unrun) expect(report.summary).toContain(f);
  });

  // Test run 44479724268: 1,078 importers of changed helpers joined the 837
  // listed arms, the floor filled alphabetically and 193 listed arms never ran.
  test('listed arms take the 3-iteration floor before helper importers that sort ahead of them', () => {
    const extras = Array.from({ length: 60 }, (_, i) => `test/aa-importer-${String(i).padStart(2, '0')}.test.ts`);
    const files: Record<string, string> = { 'test/postgres-unit-arms.txt': `${list(20).join('\n')}\n` };
    for (const f of [...list(20), ...extras]) files[f] = "for (const b of testBackends()) describe(b, () => { test('x', () => {}); });\n";
    const root = repo(files).root;
    const plan = planRaceHunt(root, { day: 0, extra: extras }, weights(Object.fromEntries([...list(20), ...extras].map(f => [f, 15 * 60_000]))));
    expect(plan.unrun.length).toBeGreaterThan(0);
    expect(plan.unrun.every(f => extras.includes(f))).toBe(true);
    for (const f of list(20)) expect(plan.files.map(x => x.file)).toContain(f);
  });

  function fastArmsDir(n: number): { root: string; names: string[] } {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-stress-race-'));
    dirs.push(root);
    const names = Array.from({ length: n }, (_, i) => `test/arm-${String(i).padStart(4, '0')}.test.ts`);
    mkdirSync(join(root, 'test'), { recursive: true });
    writeFileSync(join(root, 'test/postgres-unit-arms.txt'), `${names.join('\n')}\n`);
    const body = "for (const b of testBackends()) describe(b, () => { test('x', () => {}); });\n";
    for (const f of names) writeFileSync(join(root, f), body);
    return { root, names };
  }

  test('warm 1,250-arm nightly replay preserves slow-DC headroom below the 65-minute job cutoff (run 48736990463)', () => {
    const { root, names } = fastArmsDir(1250);
    const stress = new Map(names.map((f, i) => [f, 10_000 + (i % 15) * 1_000]));
    const plan = planRaceHunt(root, { day: 0 }, { ...weights(), stress });
    expect(plan.unrun).toEqual([]);
    expect(plan.files.length).toBe(1250);
    expect(plan.files.every(f => f.iterations === RACE_MIN_ITERATIONS)).toBe(true);
    expect(plan.shards.flatMap(s => s.items).every(it => it.count === RACE_MIN_ITERATIONS)).toBe(true);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    const shardOverhead = (s: Plan['shards'][number]) => s.items.reduce((a, it) => a + it.count, 0);
    const maxAt141x = Math.max(...plan.shards.map(s => (s.estimateMs - shardOverhead(s) * 3_000) * 1.41 + shardOverhead(s) * 3_000 + 2 * 60_000));
    const maxAt190x = Math.max(...plan.shards.map(s => (s.estimateMs - shardOverhead(s) * 3_000) * 1.9 + shardOverhead(s) * 250 + 2 * 60_000));
    // gstack-timing-ok: projected Dec 11 slow-DC (1.41x) with full 3s/iter planner overhead + 2m setup from planned weights, not elapsed time
    expect(maxAt141x).toBeLessThan(65 * 60_000);
    // gstack-timing-ok: projected worst observed slow-DC (1.90x) with 250ms/iter runner overhead + 2m setup from planned weights, not elapsed time
    expect(maxAt190x).toBeLessThan(65 * 60_000);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    // pregate-literal: RACE_FLOOR_MAX_SHARDS=36 36 is the 36-minute shard budget, not the old 36-shard ceiling
    expect(RACE_SHARD_BUDGET_MS).toBeLessThanOrEqual(36 * 60_000);
  });

  test('evicted stress cache with live pg-arms fallback fits the 96-shard floor with zero unrun files and intact 3-iteration items', () => {
    const { root, names } = fastArmsDir(1250);
    const arms = Object.fromEntries(names.map((f, i) => [f, 18_000 + (i % 15) * 1_000]));
    const plan = planRaceHunt(root, { day: 0 }, { ...weights(arms), stress: new Map() });
    expect(RACE_FLOOR_MAX_SHARDS * RACE_SHARD_BUDGET_MS).toBe(3456 * 60_000);
    expect(plan.unrun).toEqual([]);
    expect(plan.files.length).toBe(1250);
    expect(plan.files.every(f => f.iterations === RACE_MIN_ITERATIONS)).toBe(true);
    expect(plan.shards.flatMap(s => s.items).every(it => it.count === RACE_MIN_ITERATIONS)).toBe(true);
    expect(plan.shards.length).toBeGreaterThan(48);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('a nightly floor over 1,250 slower arms queues past 56 shards and still runs every file', () => {
    // Test schedule run 52074879974 failed "race hunt over budget": the 3-iteration floor needed more than 56 shards.
    const { root, names } = fastArmsDir(1250);
    const arms = Object.fromEntries(names.map((f, i) => [f, 24_000 + (i % 15) * 1_000]));
    const plan = planRaceHunt(root, { day: 0 }, { ...weights(arms), stress: new Map() });
    expect(plan.unrun).toEqual([]);
    expect(plan.files.length).toBe(1250);
    expect(plan.shards.length).toBeGreaterThan(56);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('27,500 ms partial pg-arms fallback keeps all 1,250 listed arms grouped with or without optional E2E importers', () => {
    const { root, names } = fastArmsDir(1250);
    const listed = names;
    const extras1000 = Array.from({ length: 1000 }, (_, i) => `test/e2e/aa-importer-${String(i).padStart(4, '0')}.test.ts`);
    mkdirSync(join(root, 'test/e2e'), { recursive: true });
    for (const f of extras1000) writeFileSync(join(root, f), "test('e2e', () => {});\n");
    const w: Weights = {
      unit: new Map(), serialSeconds: new Map(),
      e2e: new Map([['test/e2e/seed.test.ts', 27_500]]),
      arms: new Map([['test/seed.test.ts', 27_500]]),
      stress: new Map(),
    };

    const listedOnly = planRaceHunt(root, { day: 0 }, w);
    expect(listedOnly.unrun).toEqual([]);
    expect(listedOnly.files.length).toBe(1250);
    expect(listedOnly.shards.length).toBe(55);
    expect(listedOnly.shards.flatMap(s => s.items).every(it => it.count === RACE_MIN_ITERATIONS)).toBe(true);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(listedOnly.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);

    const with12Extras = planRaceHunt(root, { day: 0, extra: extras1000.slice(0, 12) }, w);
    expect(with12Extras.unrun).toEqual([]);
    expect(with12Extras.files.length).toBe(1262);
    expect(with12Extras.shards.length).toBe(55);
    expect(with12Extras.shards.flatMap(s => s.items).every(it => it.count === RACE_MIN_ITERATIONS)).toBe(true);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(with12Extras.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);

    const with1000Extras = planRaceHunt(root, { day: 0, extra: extras1000 }, w);
    expect(with1000Extras.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    expect(with1000Extras.unrun.length).toBeGreaterThan(0);
    expect(with1000Extras.unrun.every(f => extras1000.includes(f))).toBe(true);
    const scheduled = new Set(with1000Extras.files.map(f => f.file));
    for (const f of listed) expect(scheduled.has(f)).toBe(true);
    expect(with1000Extras.shards.flatMap(s => s.items).every(it => it.count === RACE_MIN_ITERATIONS)).toBe(true);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(with1000Extras.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
  });

  test('all weight caches empty stays explicitly over budget without dropping files silently', () => {
    const { root } = fastArmsDir(2300);
    const plan = planRaceHunt(root, { day: 0 }, { ...weights(), stress: new Map() });
    expect(plan.unrun.length).toBeGreaterThan(0);
    expect(plan.shards.length).toBeLessThanOrEqual(RACE_FLOOR_MAX_SHARDS);
    expect(plan.shards.flatMap(s => s.items).every(it => it.count === RACE_MIN_ITERATIONS)).toBe(true);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= RACE_SHARD_BUDGET_MS)).toBe(true);
    const report = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [], exemptions: { exemptions: [], openIssues: [] }, today: '2026-12-11', artifact: '' });
    expect(report.exit).toBe(1);
    expect(report.errors.join('\n')).toContain('race hunt over budget');
  });
});

const failure = (over: Partial<StressFailure> = {}): StressFailure => ({
  file: 'test/a.test.ts', iteration: 3, seed: 12, test: 'suite > counts', backend: 'pglite+postgres', signature: 'expect(received).toBe(expected) Expected: N Received: N',
  message: 'expect(received).toBe(expected)\n\nExpected: 7\nReceived: 6', reproduce: 'bun run test:stress test/a.test.ts --iterations 10 --first-iteration 3 --seed 10 --postgres',
  context: 'sha abc, Bun 1.4.2, backend pglite+postgres, profile postgres-arm (database), iteration 3, seed 12', ...over,
});
const gatePlan = (files: string[]): Plan => ({
  version: 1, mode: 'gate', run: true, reason: 'x', diagnostic: false, head: 'h', base: 'b', notStressed: [], helpers: [], unrun: [], iterations: 10, budgetMs: 1, estimateMs: 1,
  files: files.map(file => ({ file, profile: 'postgres-arm', iterations: 10, estimateMs: 1 })),
  shards: [{ index: 1, estimateMs: 1, items: files.map(file => ({ file, first: 1, count: 10, estimateMs: 1 })) }],
});
const manifest = (files: string[], failures: StressFailure[]) => ({
  sha: 'abc', bun: '1.4.2', run_id: '1', artifact: '', setup_ms: 0, run_ms: 0, failures,
  files: files.map(file => ({ file, status: failures.some(f => f.file === file) ? 'fail' : 'pass', firstIteration: 1, iterations: Array.from({ length: 10 }, (_, i) => ({ index: i + 1 })) })),
});

describe('report', () => {
  test('a failure fails the check with file, iteration, reproduce line and the root-cause rule; credentials never print', () => {
    const plan = gatePlan(['test/a.test.ts']);
    const report = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [manifest(['test/a.test.ts'], [failure({ message: 'connect postgres://gbrain_test:hunter2@127.0.0.1/gbrain_test refused' })])], exemptions: { exemptions: [], openIssues: [] }, today: '2026-10-05', artifact: 'https://example.invalid/run/1' });
    expect(report.exit).toBe(1);
    expect(report.summary).toContain('A flaky touched file must be root-caused in this PR');
    expect(report.summary).toContain('bun run test:stress test/a.test.ts --iterations 10 --first-iteration 3 --seed 10 --postgres');
    expect(report.summary).not.toContain('hunter2');
    expect(report.errors[0]).toMatch(/^file=test\/a\.test\.ts::stress gate: failed 1 of 10 iterations \(first: iteration 3\)/);
    expect(report.errors[0]).toContain('Docs: docs/TESTING.md#stress-gate');
  });

  test('more than three failing files are each listed', () => {
    const files = ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/d.test.ts', 'test/e.test.ts'];
    const report = buildReport({ plan: gatePlan(files), planResult: 'success', shardsResult: 'success', manifests: [manifest(files, files.map(file => failure({ file })))], exemptions: { exemptions: [], openIssues: [] }, today: '2026-10-05', artifact: '' });
    expect(report.errors).toHaveLength(5);
    for (const f of files) expect(report.summary).toContain(`\`${f}\``);
  });

  test('a matching unexpired exemption passes that failure only; a new signature still fails', () => {
    const plan = gatePlan(['test/a.test.ts']);
    const ex = { file: 'test/a.test.ts', test: 'suite > counts', backend: 'pglite+postgres', signature: failure().signature, owner: '@release-duty', expires: '2026-10-20', issue: 7, url: 'https://example.invalid/issues/7' };
    const known = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [manifest(['test/a.test.ts'], [failure()])], exemptions: { exemptions: [ex], openIssues: [] }, today: '2026-10-05', artifact: '' });
    expect(known.exit).toBe(0);
    expect(known.summary).toContain('matches the open issue https://example.invalid/issues/7');
    const fresh = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [manifest(['test/a.test.ts'], [failure(), failure({ signature: 'TypeError: x is undefined', iteration: 5 })])], exemptions: { exemptions: [ex], openIssues: [] }, today: '2026-10-05', artifact: '' });
    expect(fresh.exit).toBe(1);
    expect(matchExemption(failure(), [{ ...ex, expires: '2026-10-04' }], '2026-10-05')).toBeUndefined();
    expect(matchExemption(failure({ backend: 'pglite' }), [ex], '2026-10-05')).toBeUndefined();
  });

  test('an iteration without a receipt is incomplete and fails, never a pass', () => {
    const plan = gatePlan(['test/a.test.ts', 'test/b.test.ts']);
    const m = manifest(['test/a.test.ts'], []);
    expect(missingWork(plan, [m])).toEqual(['test/b.test.ts iterations 1-10 (shard 1)']);
    const report = buildReport({ plan, planResult: 'success', shardsResult: 'failure', manifests: [m], exemptions: { exemptions: [], openIssues: [] }, today: '2026-10-05', artifact: '' });
    expect(report.exit).toBe(1);
    expect(report.summary).toContain('### Incomplete');
  });

  test('a replacement on one shard does not cover the iterations another shard never ran', () => {
    const base = gatePlan(['test/a.test.ts']);
    const item = base.shards[0]!.items[0]!;
    const plan = { ...base, shards: [{ ...base.shards[0]!, items: [{ ...item, first: 1, count: 5 }] }, { ...base.shards[0]!, index: 2, items: [{ ...item, first: 6, count: 5 }] }] };
    const skipped = (first: number, replaced?: boolean) => ({ ...manifest([], []), files: [{ file: 'test/a.test.ts', status: 'not-stressed', firstIteration: first, iterations: [], reason: 'nothing ran', replaced }] });
    expect(missingWork(plan, [skipped(1, true)])).toEqual(['test/a.test.ts iterations 6-10 (shard 2)']);
    expect(missingWork(plan, [skipped(1, true), skipped(6, true)])).toEqual([]);
    expect(missingWork(plan, [skipped(1)])).toEqual([]);
  });

  test('p95 queue and completion come from the shard jobs only', () => {
    const t = (name: string, c: number, s: number, e: number) => ({ name, created_at: new Date(c * 60_000).toISOString(), started_at: new Date(s * 60_000).toISOString(), completed_at: new Date(e * 60_000).toISOString() });
    const timings = shardTimings([t('stress-changed-tests / Stress shard 1', 0, 1, 11), t('stress-changed-tests / Stress shard 2', 0, 3, 23), t('test (1)', 0, 0, 99), { ...t('race-hunt / Race hunt shard ${{ matrix.shard }}', 0, 0, 0), conclusion: 'skipped' }]);
    expect(timings).toEqual({ shards: 2, p95QueueMin: 3, p95CompletionMin: 23, runnerMin: 30 });
  });
});

describe('exemption trust', () => {
  const block = (row: Record<string, string>) => `<!-- gbrain-stress-exemption -->\n\`\`\`json\n${JSON.stringify(row)}\n\`\`\``;
  const row = { file: 'test/a.test.ts', test: 'suite > counts', backend: 'pglite+postgres', signature: 'sig', owner: '@duty', expires: '2026-10-20' };
  function client(issues: Record<string, GhIssue[]>, extras: Record<string, unknown> = {}): GitHubClient {
    return { async request<T>(_m: string, path: string): Promise<T> {
      const label = /labels=([^&]+)/.exec(path)?.[1];
      if (label) return (issues[decodeURIComponent(label)] ?? []) as T;
      for (const [k, v] of Object.entries(extras)) if (path.includes(k)) { if (v instanceof Error) throw v; return v as T; }
      return [] as T;
    } };
  }

  test('blocks parse from issue bodies; malformed or incomplete rows grant nothing', () => {
    expect(parseExemptionBlocks(`x\n${block(row)}\n${block({ ...row, expires: 'soon' })}\n<!-- gbrain-stress-exemption -->\n\`\`\`json\n{oops\n\`\`\``)).toEqual([row]);
  });

  test('bot- or maintainer-opened issues that predate the PR exempt; a forged flake issue from a non-maintainer does not', async () => {
    const issues: Record<string, GhIssue[]> = {
      flake: [
        { number: 1, created_at: '2026-10-01T00:00:00Z', user: { login: 'github-actions[bot]' }, author_association: 'NONE', body: block(row) },
        { number: 2, created_at: '2026-10-01T00:00:00Z', user: { login: 'drive-by' }, author_association: 'NONE', body: block({ ...row, test: 'forged' }) },
        { number: 3, created_at: '2026-10-09T00:00:00Z', user: { login: 'maintainer' }, author_association: 'MEMBER', body: block({ ...row, test: 'too new' }) },
      ],
    };
    const r = await loadExemptions(client(issues, { 'issues/2/events': [{ event: 'labeled', label: { name: 'flake' }, actor: { login: 'drive-by' } }], 'collaborators/drive-by/permission': { permission: 'read' } }), '2026-10-05T00:00:00Z');
    expect(r.incomplete).toBeUndefined();
    expect(r.exemptions.map(e => [e.issue, e.test])).toEqual([[1, 'suite > counts']]);
  });

  test('a maintainer label makes a contributor-opened issue count; a non-maintainer comment block is ignored', async () => {
    const issues: Record<string, GhIssue[]> = { 'master-red': [{ number: 4, created_at: '2026-10-01T00:00:00Z', user: { login: 'contrib' }, author_association: 'CONTRIBUTOR', body: '' }] };
    const r = await loadExemptions(client(issues, {
      'issues/4/events': [{ event: 'labeled', label: { name: 'master-red' }, actor: { login: 'lead' } }],
      'collaborators/lead/permission': { permission: 'admin' },
      'issues/4/comments': [{ user: { login: 'lead' }, author_association: 'OWNER', body: block(row) }, { user: { login: 'contrib' }, author_association: 'CONTRIBUTOR', body: block({ ...row, test: 'forged' }) }],
    }), '2026-10-05T00:00:00Z');
    expect(r.exemptions.map(e => e.test)).toEqual(['suite > counts']);
  });

  test('an API failure is incomplete evidence and grants no exemption', async () => {
    const failing: GitHubClient = { async request() { throw new Error('HTTP 502'); } };
    const r = await loadExemptions(failing, '2026-10-05T00:00:00Z');
    expect(r).toMatchObject({ exemptions: [], incomplete: 'HTTP 502' });
    const report = buildReport({ plan: gatePlan(['test/a.test.ts']), planResult: 'success', shardsResult: 'success', manifests: [manifest(['test/a.test.ts'], [failure()])], exemptions: r, today: '2026-10-05', artifact: '' });
    expect(report.exit).toBe(1);
    expect(report.summary).toContain('Exemption lookup incomplete');
  });
});

describe('gate parallel chunk splitting', () => {
  test('replays the #11807 workload without packing 9 sequential iterations of a slow file onto one shard', () => {
    const { root, base } = repo({
      'test/concurrent-facts-consistency.test.ts': "test('a', () => {});\n",
      'test/concept-rebuild-purge-9653.test.ts': "test('b', () => {});\n",
      'test/graduation-inventory.test.ts': "test('c', () => {});\n",
      'test/part7-exact21-caller-output-capture.test.ts': "test('d', () => {});\n",
      'test/part7-facts-caller-output-capture.test.ts': "test('e', () => {});\n",
    });
    const head = commit(root, {
      'test/concurrent-facts-consistency.test.ts': "test('a2', () => {});\n",
      'test/concept-rebuild-purge-9653.test.ts': "test('b2', () => {});\n",
      'test/graduation-inventory.test.ts': "test('c2', () => {});\n",
      'test/part7-exact21-caller-output-capture.test.ts': "test('d2', () => {});\n",
      'test/part7-facts-caller-output-capture.test.ts': "test('e2', () => {});\n",
    });
    const unit = new Map<string, number>([
      ['test/concurrent-facts-consistency.test.ts', 75_656],
      ['test/concept-rebuild-purge-9653.test.ts', 33_834],
      ['test/part7-facts-caller-output-capture.test.ts', 32_720],
      ['test/graduation-inventory.test.ts', 2_493],
      ['test/part7-exact21-caller-output-capture.test.ts', 6],
    ]);
    const plan = isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, { ...weights(), unit }));
    expect(plan.shards.length).toBe(4);
    expect(plan.shards.length).toBeLessThanOrEqual(GATE_MAX_SHARDS);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= 12 * 60_000)).toBe(true);

    const slowChunks = plan.shards.map(s => s.items.filter(i => i.file === 'test/concurrent-facts-consistency.test.ts'));
    expect(slowChunks.every(items => items.length === 1 && items[0]!.count <= 3)).toBe(true);
    expect(slowChunks.flatMap(items => items).map(i => i.count).sort()).toEqual([1, 3, 3, 3]);

    for (const file of unit.keys()) {
      const its = plan.shards
        .flatMap(s => s.items)
        .filter(i => i.file === file)
        .flatMap(i => Array.from({ length: i.count }, (_, k) => i.first + k))
        .sort((a, b) => a - b);
      expect(its).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }

    const shardManifests = plan.shards.map(s => ({
      sha: 'abc', bun: '1.4.4', run_id: '1', artifact: '', setup_ms: 0, run_ms: 0, failures: [] as StressFailure[],
      files: s.items.map(i => ({
        file: i.file, status: 'pass', firstIteration: i.first,
        iterations: Array.from({ length: i.count }, (_, k) => ({ index: i.first + k })),
      })),
    }));
    expect(missingWork(plan, shardManifests)).toEqual([]);
    const ok = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: shardManifests, exemptions: { exemptions: [], openIssues: [] }, today: '2026-12-15', artifact: '' });
    expect(ok.exit).toBe(0);
    expect(ok.summary).toContain('5 file(s), 50 iteration(s) across 4 shard(s)');

    expect(missingWork(plan, shardManifests.slice(1)).some(m => m.includes('test/concurrent-facts-consistency.test.ts'))).toBe(true);

    const failHigh = failure({ file: 'test/concurrent-facts-consistency.test.ts', iteration: 8, seed: 306786 });
    const failLow = failure({ file: 'test/concurrent-facts-consistency.test.ts', iteration: 2, seed: 306780 });
    const outOfOrder = [
      { ...shardManifests[2]!, failures: [failHigh] },
      { ...shardManifests[0]!, failures: [failLow] },
      shardManifests[1]!,
      shardManifests[3]!,
    ];
    const failed = buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: outOfOrder, exemptions: { exemptions: [], openIssues: [] }, today: '2026-12-15', artifact: '' });
    expect(failed.exit).toBe(1);
    expect(failed.errors[0]).toContain('failed 2 of 10 iterations (first: iteration 2)');
  });

  test('a single slow file splits across parallel shards while a single fast unit file stays on one shard', () => {
    const slowRepo = repo({ 'test/a.test.ts': "test('a', () => {});\n" });
    const slowHead = commit(slowRepo.root, { 'test/concurrent-facts-consistency.test.ts': "test('s', () => {});\n" });
    const slowPlan = isPlan(planGate(
      slowRepo.root,
      { event: 'merge_group', baseSha: slowRepo.base, headSha: slowHead },
      { ...weights(), unit: new Map([['test/concurrent-facts-consistency.test.ts', 75_656]]) },
    ));
    expect(slowPlan.shards).toHaveLength(4);
    expect(slowPlan.shards.every(s => s.items.length === 1 && s.items[0]!.count <= 3)).toBe(true);
    expect(slowPlan.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(10);

    const fastRepo = repo({ 'test/a.test.ts': "test('a', () => {});\n" });
    const fastHead = commit(fastRepo.root, { 'test/fast.test.ts': "test('f', () => {});\n" });
    const fastPlan = isPlan(planGate(
      fastRepo.root,
      { event: 'merge_group', baseSha: fastRepo.base, headSha: fastHead },
      { ...weights(), unit: new Map([['test/fast.test.ts', 1_000]]) },
    ));
    expect(fastPlan.shards).toHaveLength(1);
    expect(fastPlan.shards[0]!.items).toHaveLength(1);
    expect(fastPlan.shards[0]!.items[0]!.count).toBe(10);
  });

  test('multi-file mixed plans stay balanced, within GATE_MAX_SHARDS, and cover every iteration exactly once', () => {
    const { root, base } = repo({ 'test/base.test.ts': "test('b', () => {});\n" });
    const files = Array.from({ length: 20 }, (_, i) => `test/m${String(i).padStart(2, '0')}.test.ts`);
    const head = commit(root, Object.fromEntries(files.map(f => [f, "test('m', () => {});\n"])));
    const unit = new Map(files.map((f, i) => [f, i < 6 ? 70_000 : 2_000] as [string, number]));
    const plan = isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, { ...weights(), unit }));
    expect(plan.shards.length).toBeGreaterThanOrEqual(4);
    expect(plan.shards.length).toBeLessThanOrEqual(GATE_MAX_SHARDS);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= 12 * 60_000)).toBe(true);
    for (const s of plan.shards) {
      const seenFiles = new Set<string>();
      for (const item of s.items) {
        expect(seenFiles.has(item.file)).toBe(false);
        seenFiles.add(item.file);
      }
    }
    for (const f of files.slice(0, 6)) {
      const chunks = plan.shards.flatMap(s => s.items).filter(i => i.file === f);
      expect(chunks.every(c => c.count <= 3)).toBe(true);
    }
    const maxEst = Math.max(...plan.shards.map(s => s.estimateMs));
    const minEst = Math.min(...plan.shards.map(s => s.estimateMs));
    expect(maxEst - minEst).toBeLessThan(3 * 60_000);
    expect(plan.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(200);
  });

  test('falls back from split 12m to unsplit 12m when splitting crosses GATE_MAX_SHARDS but unsplit 12m fits', () => {
    const { root, base } = repo({ 'test/base.test.ts': "test('b', () => {});\n" });
    const files = Array.from({ length: 86 }, (_, i) => `test/f${String(i).padStart(3, '0')}.test.ts`);
    const head = commit(root, Object.fromEntries(files.map(f => [f, "test('f', () => {});\n"])));
    // 86 files × 130_000 ms/iter: split 12m needs 258 shards (> 256), while unsplit 12m fits in 172 shards <= 256.
    const unit = new Map(files.map(f => [f, 130_000] as [string, number]));
    const plan = isPlan(planGate(root, { event: 'merge_group', baseSha: base, headSha: head }, { ...weights(), unit }));
    expect(plan.budgetMs).toBe(12 * 60_000);
    expect(plan.shards.length).toBeLessThanOrEqual(GATE_MAX_SHARDS);
    // gstack-timing-ok: a planned estimate from the weights map, not elapsed time
    expect(plan.shards.every(s => s.estimateMs <= 12 * 60_000)).toBe(true);
    expect(plan.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(860);
  });

});

describe('docs anchors', () => {
  test('every anchor the runner and the gate print resolves', () => {
    const testing = readFileSync(join(REPO, 'docs/TESTING.md'), 'utf8');
    expect(testing).toContain('### Stress gate');
    expect(testing).toContain('### Race hunt');
    expect(testing).toContain('#### Postgres-arm lanes');
    expect(readFileSync(join(REPO, 'scripts/stress/README.md'), 'utf8')).toContain('## Race hunt');
  });
});
