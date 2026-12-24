/**
 * The READY check (scripts/stress/README.md#ready-check): which test files it
 * picks for a change, how it merges the change into master, and how it tells a
 * broken change from a broken master.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GitHubClient } from '../../scripts/lib/gh-issue.ts';
import { rankAffected, type Affected } from '../../scripts/stress/affected.ts';
import { buildReport, loadManifests, planReady, type Plan, type StressFailure } from '../../scripts/stress/gate.ts';
import type { Weights } from '../../scripts/stress/plan.ts';
import { failsOnMaster, loadMasterRuns, readyTarget, runOnMaster } from '../../scripts/stress/ready.ts';

const REPO = join(import.meta.dir, '..', '..');
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), 'gbrain-ready-')); dirs.push(d); return d; };

const git = (root: string, ...args: string[]) => {
  const r = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
};
function commit(root: string, files: Record<string, string>): string {
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); }
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'c');
  return git(root, 'rev-parse', 'HEAD');
}
function repo(files: Record<string, string>): { root: string; base: string } {
  const root = scratch();
  git(root, 'init', '-q', '-b', 'master'); git(root, 'config', 'user.email', 's@example.invalid'); git(root, 'config', 'user.name', 's'); git(root, 'config', 'commit.gpgsign', 'false');
  return { root, base: commit(root, files) };
}
const ok = <T extends object>(r: T | { error: string }): T => { if ('error' in r) throw new Error((r as { error: string }).error); return r as T; };
const weights = (unit: Record<string, number> = {}): Weights => ({ unit: new Map(Object.entries(unit)), serialSeconds: new Map(), e2e: new Map(), arms: new Map() });

/** 40 unrelated tests, so that a rare word or name counts as rare. */
const filler = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`test/zz-filler-${i}.test.ts`, `test('filler ${i}', () => { expect(${i}).toBe(${i}); });\n`]));
const tree = {
  ...filler,
  'src/core/pricing.ts': 'export type Money = number;\nexport const price = 1;\n',
  'src/core/invoice.ts': "import { price } from './pricing.ts';\nexport const invoice = price;\n",
  'test/direct.test.ts': "import { price } from '../src/core/pricing.ts';\ntest('direct', () => { price; });\n",
  'test/far.test.ts': "import { invoice } from '../src/core/invoice.ts';\ntest('far', () => { invoice; });\n",
  'test/types-only.test.ts': "import type { Money } from '../src/core/pricing.ts';\ntest('types', () => {});\n",
  'test/reads-golden.test.ts': "test('golden', () => { read('test/fixtures/tariff-list.json'); });\n",
  'test/spawned.test.ts': "test('through the command line', () => { run('--surchargeRounding'); });\n",
  'test/fixtures/tariff-list.json': '{}\n',
};

describe('ranking', () => {
  test('near importers, fixture readers and tests sharing a rare changed word are related; type-only importers and strangers are not', () => {
    const { root, base } = repo(tree);
    const head = commit(root, { 'src/core/pricing.ts': 'export type Money = number;\nexport const price = 2;\nexport const surchargeRounding = 3;\n', 'test/fixtures/tariff-list.json': '{"a":1}\n' });
    const ranked = ok(rankAffected(root, base, head)) as Affected[];
    expect(ranked.map(r => r.file).sort()).toEqual(['test/direct.test.ts', 'test/far.test.ts', 'test/reads-golden.test.ts', 'test/spawned.test.ts']);
    expect(ranked.findIndex(r => r.file === 'test/direct.test.ts')).toBeLessThan(ranked.findIndex(r => r.file === 'test/far.test.ts'));
  });

  test('a commit git does not have is a named error', () => {
    const { root } = repo(tree);
    expect(rankAffected(root, '0'.repeat(40), 'HEAD')).toEqual({ error: expect.stringContaining('Next: fetch both commits') });
  });
});

describe('plan', () => {
  test('changed test files run ten times, related ones once and best first until the minutes are used', () => {
    const { root, base } = repo(tree);
    commit(root, { 'src/core/pricing.ts': 'export type Money = number;\nexport const price = 2;\n', 'test/changed.test.ts': "test('new', () => {});\n" });
    const w = weights({ 'test/changed.test.ts': 1_000, 'test/direct.test.ts': 20_000, 'test/far.test.ts': 20_000 });
    const all = ok(planReady(root, { base, mergeHead: 'f'.repeat(40) }, w)) as Plan;
    expect(all).toMatchObject({ mode: 'ready', run: true, base, head: 'f'.repeat(40) });
    expect(all.files.map(f => [f.file, f.iterations])).toEqual([['test/changed.test.ts', 10], ['test/direct.test.ts', 1], ['test/far.test.ts', 1]]);
    expect(all.shards.flatMap(s => s.items).reduce((n, i) => n + i.count, 0)).toBe(12);
    const short = ok(planReady(root, { base }, w, 30_000)) as Plan;
    expect(short.files.map(f => f.file)).toEqual(['test/changed.test.ts', 'test/direct.test.ts']);
  });

  test('a change related to no test passes without a run', () => {
    const { root, base } = repo(tree);
    commit(root, { 'docs/x.md': 'x\n' });
    const plan = ok(planReady(root, { base }, weights())) as Plan;
    expect(plan).toMatchObject({ run: false, reason: 'no test file is related to this change' });
  });
});

describe('target', () => {
  const head = 'a'.repeat(40);
  const pull = (over: Record<string, unknown> = {}) => ({ state: 'open', created_at: '2026-12-01T00:00:00Z', head: { sha: head, repo: { full_name: 'o/r' } }, base: { ref: 'master', repo: { full_name: 'o/r' } }, ...over });
  const client = (p: unknown): GitHubClient => ({ async request<T>(_m: string, path: string) { return (path.includes('/pulls/') ? p : { object: { sha: 'b'.repeat(40) } }) as T; } });

  test('an open pull request of this repository is merged into the current master', async () => {
    expect(await readyTarget(client(pull()), '12', head)).toEqual({ base: 'b'.repeat(40), since: '2026-12-01T00:00:00Z' });
  });

  test('forks, deleted forks, closed pull requests, other commits and malformed input are refused', async () => {
    const fork = { sha: head, repo: { full_name: 'stranger/r' } };
    for (const [p, message] of [[pull({ head: fork }), 'comes from a fork'], [pull({ head: { sha: head, repo: null } }), 'comes from a fork'], [pull({ state: 'closed' }), 'is closed'], [pull({ head: { ...fork, sha: 'c'.repeat(40), repo: { full_name: 'o/r' } } }), 'start the check for the new commit']] as const) {
      expect(await readyTarget(client(p), '12', head)).toEqual({ error: expect.stringContaining(message) });
    }
    expect(await readyTarget(client(pull()), '12; id', head)).toEqual({ error: expect.stringContaining('must be a number') });
    expect(await readyTarget(client(pull()), '12', 'master')).toEqual({ error: expect.stringContaining('full 40-character commit') });
  });
});

describe('merge into master', () => {
  const script = (cwd: string, ...args: string[]) => spawnSync('bash', [join(REPO, 'scripts/stress/merge-head.sh'), ...args], { cwd, encoding: 'utf8' });
  function origin(change: Record<string, string>, later: Record<string, string>) {
    const { root } = repo({ 'a.txt': 'one\n', 'b.txt': 'one\n', 'moved.txt': 'line 1\nline 2\nline 3\nline 4\n' });
    git(root, 'config', 'uploadpack.allowFilter', 'true'); git(root, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    git(root, 'checkout', '-qb', 'change'); const head = commit(root, change);
    git(root, 'checkout', '-q', 'master'); commit(root, later);
    const clone = (...args: string[]) => { const dir = join(scratch(), 'clone'); git(root, 'clone', '-q', ...args, `file://${root}`, dir); return dir; };
    return { head, plan: clone('--filter=tree:0'), shard: () => clone('--depth=1'), patch: join(scratch(), 'change.patch') };
  }

  test('the plan job merges in a partial clone, and a shallow shard gets exactly the same files', () => {
    const { head, plan, shard, patch } = origin({ 'a.txt': 'two\n', 'new/binary.bin': 'x\0y', 'moved.txt': 'line 1\nline 2\nline 3\nchanged\n' }, { 'b.txt': 'two\n', 'moved.txt': 'changed too\nline 2\nline 3\nline 4\n' });
    const merged = script(plan, 'merge', head, patch);
    expect(merged.status).toBe(0);
    const [one, two] = [shard(), shard()];
    const tree = (stdout: string) => stdout.split('\n').find(line => line.startsWith('tree '));
    for (const dir of [one, two]) {
      const applied = script(dir, 'apply', patch);
      expect(applied.status).toBe(0);
      expect(tree(applied.stdout)).toBe(tree(merged.stdout)!);
    }
    expect(readFileSync(join(one, 'moved.txt'), 'utf8')).toBe('changed too\nline 2\nline 3\nchanged\n');
    expect(readFileSync(join(one, 'b.txt'), 'utf8')).toBe('two\n');
    expect(git(one, 'status', '--porcelain')).toBe('');
    expect(git(two, 'rev-parse', 'HEAD')).toBe(git(one, 'rev-parse', 'HEAD'));
  });

  test('a change master already has still runs', () => {
    const { head, plan, shard, patch } = origin({ 'a.txt': 'two\n' }, { 'a.txt': 'two\n' });
    expect(script(plan, 'merge', head, patch).status).toBe(0);
    expect(script(shard(), 'apply', patch).status).toBe(0);
  });

  test('a conflict fails and says what to do; anything but a full commit is refused', () => {
    const { head, plan, patch } = origin({ 'a.txt': 'two\n' }, { 'a.txt': 'three\n' });
    const r = script(plan, 'merge', head, patch);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Next: merge master into the branch');
    expect(script(plan, 'merge', 'master', patch).status).toBe(2);
  });
});

describe('broken master', () => {
  const failure = (over: Partial<StressFailure> = {}): StressFailure => ({ file: 'test/a.test.ts', iteration: 1, seed: 1, test: 'suite > counts', backend: 'pglite', signature: 's', message: 'expected 1, got 2', reproduce: 'bun run test:stress test/a.test.ts', context: 'c', ...over });
  const plan: Plan = {
    version: 1, mode: 'ready', run: true, reason: 'x', diagnostic: false, head: 'h'.repeat(40), base: 'b'.repeat(40), notStressed: [], helpers: [], unrun: [], iterations: 10, budgetMs: 1, estimateMs: 1,
    files: [{ file: 'test/a.test.ts', profile: 'unit', iterations: 1, estimateMs: 1 }],
    shards: [{ index: 1, estimateMs: 1, items: [{ file: 'test/a.test.ts', first: 1, count: 1, estimateMs: 1 }] }],
  };
  const manifest = (failures: StressFailure[]) => ({ sha: 'x', bun: '1', run_id: '1', artifact: '', setup_ms: 0, run_ms: 0, failures, files: [{ file: 'test/a.test.ts', status: 'fail', firstIteration: 1, iterations: [{ index: 1 }] }] });
  const report = (failures: StressFailure[], masterRuns: Parameters<typeof failsOnMaster>[0]) => buildReport({ plan, planResult: 'success', shardsResult: 'success', manifests: [manifest(failures)], exemptions: { exemptions: [], openIssues: [] }, today: '2026-12-23', artifact: '', masterRuns });

  test('a test that fails on plain master too does not count; another test of the same file still does', () => {
    const same = report([failure()], { 'test/a.test.ts': { failed: ['suite > counts'] } });
    expect(same.exit).toBe(0);
    expect(same.summary).toContain('fails on plain master too; not counted');
    const other = report([failure({ test: 'suite > new' })], { 'test/a.test.ts': { failed: ['suite > counts'] } });
    expect(other.exit).toBe(1);
    expect(other.summary).toContain('on master: other tests of this file fail, this one passes');
  });

  test('a failure that passes on master, or never ran there, fails the check and names the commits', () => {
    const passes = report([failure()], { 'test/a.test.ts': { failed: [] } });
    expect(passes.exit).toBe(1);
    expect(passes.summary).toContain('on master: the file passes');
    expect(passes.summary).toContain(`Ran \`${plan.head}\` merged into master \`${plan.base}\``);
    expect(passes.errors[0]).toContain('READY check: failed. Find the cause before this change lands');
    expect(report([failure()], { 'test/a.test.ts': { notRun: 'the file is new' } }).exit).toBe(1);
    expect(report([failure()], {}).exit).toBe(1);
  });

  test('a shard with no failure never touches master, and new or addon files are named as not run there', () => {
    const { root, base } = repo({ 'x.txt': 'x\n' });
    git(root, 'remote', 'add', 'origin', `file://${root}`); git(root, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
    const out = join(scratch(), 'stress'); mkdirSync(out);
    writeFileSync(join(out, 'stress-manifest.json'), JSON.stringify({ failures: [] }));
    expect(runOnMaster(root, out, base)).toEqual({});
    expect(existsSync(join(out, '..', 'master-tree'))).toBe(false);
    writeFileSync(join(out, 'stress-manifest.json'), JSON.stringify({ failures: [{ file: 'test/new.test.ts' }] }));
    expect(runOnMaster(root, out, base)).toEqual({ 'test/new.test.ts': { notRun: 'the file is new' } });
  });

  test('the run on master is read as its own result, never as part of the check', () => {
    const dir = scratch();
    mkdirSync(join(dir, 'shard-1/on-master'), { recursive: true });
    writeFileSync(join(dir, 'shard-1/stress-manifest.json'), '{"files":[]}');
    writeFileSync(join(dir, 'shard-1/on-master/stress-manifest.json'), '{"files":[]}');
    writeFileSync(join(dir, 'shard-1/master-runs.json'), '{"test/a.test.ts":{"failed":["suite > counts"]}}');
    expect(loadManifests(dir)).toHaveLength(1);
    expect(failsOnMaster(loadMasterRuns(dir), failure())).toBe(true);
  });

  test('a file split over several shards keeps every failure seen on master, whichever shard is read last', () => {
    const dir = scratch();
    const runs = [{ failed: [] }, { failed: ['suite > counts'] }, { notRun: 'the run on master did not finish' }, { failed: ['suite > other'] }, { failed: [] }];
    runs.forEach((run, i) => {
      mkdirSync(join(dir, `shard-${i}`));
      writeFileSync(join(dir, `shard-${i}/master-runs.json`), JSON.stringify({ 'test/a.test.ts': run }));
    });
    const seen = loadMasterRuns(dir)['test/a.test.ts'];
    expect('failed' in seen! ? seen.failed.sort() : seen).toEqual(['suite > counts', 'suite > other']);
  });
});

describe('workflow', () => {
  test('it is started by hand only, reads only, and runs the pull request merged into master', () => {
    type Wf = { on: Record<string, unknown>; permissions: Record<string, string>; jobs: Record<string, { permissions?: Record<string, string>; uses?: string; with?: Record<string, string> }> };
    const text = readFileSync(join(REPO, '.github/workflows/ready-check.yml'), 'utf8');
    const wf = parseYaml(text) as Wf;
    expect(Object.keys(wf.on)).toEqual(['workflow_dispatch']);
    expect([wf.permissions, ...Object.values(wf.jobs).map(j => j.permissions ?? {})].flatMap(p => Object.values(p)).every(v => v === 'read')).toBe(true);
    expect(text).not.toMatch(/run:[^\n]*\$\{\{/);
    expect(wf.jobs['ready-check']).toMatchObject({ uses: './.github/workflows/stress.yml', with: { mode: 'ready', ref: '${{ needs.target.outputs.base }}', merge_head: '${{ inputs.head }}' } });
  });
});
