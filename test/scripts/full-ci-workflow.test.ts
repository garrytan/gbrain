import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load } from 'js-yaml';

// Full CI on pull requests (docs/ci-event-parity.md#full-ci-on-pull-requests):
// a pull request runs the cheap tier, the full-ci dispatch runs the full suite
// on its head, and a master push may reuse a passed full-suite run of its tree.
type Step = { name?: string; id?: string; if?: string; run?: string; uses?: string; 'continue-on-error'?: boolean; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { if?: string; name?: string; needs?: string[] | string; outputs?: Record<string, string>; permissions?: Record<string, string>; strategy?: { matrix?: Record<string, unknown> }; steps?: Step[] };
type Workflow = { on: Record<string, { types?: string[]; branches?: string[] } | null>; permissions?: unknown; jobs: Record<string, Job> };
const root = join(import.meta.dir, '../..');
const workflow = (name: string) => load(readFileSync(join(root, '.github/workflows', name), 'utf8')) as Workflow;
const unit = workflow('test.yml');
const e2e = workflow('e2e.yml');
const dispatcher = workflow('full-ci.yml');

type Context = { event: string; inputs?: Record<string, unknown>; outputs?: Record<string, string>; action?: string; label?: string; pr?: Record<string, unknown>;
  verdicts?: Record<string, string>; changes?: string };
function evaluate(expression: string, context: Context): unknown {
  const js = expression.replace(/^\$\{\{\s*|\s*\}\}$/g, '')
    .replace(/needs\.(\w+(?:-\w+)+)\./g, (_, job) => `needs['${job}'].`)
    .replace(/outputs\.(\w+(?:-\w+)+)/g, (_, key) => `outputs['${key}']`)
    .replace(/labels\.\*\.name/g, 'labels.map(label => label.name)');
  const outputs = { 'native-scope': 'full', convergence: 'run', reuse: '', ...context.outputs };
  return runInNewContext(js, {
    always: () => true,
    cancelled: () => false,
    contains: (list: unknown[], item: unknown) => list.includes(item),
    format: (f: string, ...a: unknown[]) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)])),
    vars: { GBRAIN_PAID_LANES: '' },
    github: { event_name: context.event, repository: 'acme-example/gbrain',
      event: { action: context.action, label: { name: context.label }, pull_request: context.pr ?? {} } },
    inputs: context.inputs ?? {},
    needs: { changes: { outputs, result: context.changes ?? 'success' }, 'prepare-e2e': { outputs }, 'dynamic-ci': { outputs: context.verdicts ?? {} },
      'macos-scope': { result: context.event === 'workflow_dispatch' ? 'success' : 'skipped', outputs: { macos: context.event === 'workflow_dispatch' ? 'run' : '' } },
      // The fast pass gates the expensive lanes on a full-profile dispatch only (docs/ci-event-parity.md#fast-pass-first).
      'fast-pass-gate': { result: context.event === 'workflow_dispatch' ? 'success' : 'skipped' } },
  }, { timeout: 100 });
}
const template = (value: string, context: Context) => value.replace(/\$\{\{(.*?)\}\}/g, (_, expression) => String(evaluate(expression.trim(), context)));
const runs = (w: Workflow, context: Context) =>
  Object.entries(w.jobs).filter(([, job]) => !job.if || Boolean(evaluate(job.if, context))).map(([name]) => name).sort();
const step = (job: Job, name: string) => job.steps!.find(s => s.name === name)!;
const bash = (script: string, env: Record<string, string>, cwd = root) =>
  spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

const CHEAP = ['changes', 'cheap-tier', 'dependency-audit', 'enumeration-census-tests', 'executed-receipts', 'gitleaks', 'pull-request-receipts', 'security-regressions', 'stress-changed-tests', 'typecheck', 'unit-suite-gate', 'verify'];
const FULL_ONLY = ['serial-tests', 'slow-brainbench-e2e', 'brainbench', 'slow-entity-resolve-perf', 'test', 'admin-browser',
  'shared-skills-compatibility', 'coverage-report', 'test-status', 'full-suite'];

describe('full CI on pull requests', () => {
  test('a pull request runs exactly the cheap tier, plus the persistence and native lanes its diff selects', () => {
    expect(runs(unit, { event: 'pull_request', outputs: { 'native-scope': 'smoke', convergence: 'skip' } })).toEqual([...CHEAP, 'dynamic-ci'].sort());
    expect(runs(unit, { event: 'pull_request', outputs: { 'native-scope': 'primary', convergence: 'run' } }))
      .toEqual([...CHEAP, 'dynamic-ci', 'native-locks', 'persistence-validation'].sort());
    for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
      const full = runs(unit, { event });
      for (const job of [...FULL_ONLY, 'native-locks', 'persistence-validation']) expect(full, `${event}: ${job}`).toContain(job);
      expect(full).not.toContain('cheap-tier');
      expect(full).not.toContain('dynamic-ci');
      expect(full).not.toContain('enumeration-census-tests');
    }
  });

  // docs/ci-event-parity.md#enumeration-and-census-tests: a doc-only pull request skips the job, a failed
  // classifier runs it, and no aggregate, merge check or reuse rule waits for it.
  test('the enumeration and census tests run on every pull request that is not doc-only and nothing needs them', () => {
    const smoke = { 'native-scope': 'smoke', convergence: 'skip' };
    expect(runs(unit, { event: 'pull_request', outputs: { ...smoke, census: 'skip' } })).not.toContain('enumeration-census-tests');
    expect(runs(unit, { event: 'pull_request', outputs: { ...smoke, census: 'run' } })).toContain('enumeration-census-tests');
    expect(runs(unit, { event: 'pull_request', outputs: smoke, changes: 'failure' })).not.toContain('enumeration-census-tests');
    for (const [name, job] of Object.entries(unit.jobs)) expect(job.needs ?? [], name).not.toContain('enumeration-census-tests');
    const census = unit.jobs['enumeration-census-tests']!;
    expect(census.name).toBe('enumeration and census tests (${{ matrix.shard }}/6)');
    expect(census.strategy?.matrix?.shard).toEqual([1, 2, 3, 4, 5, 6]);
    expect(step(census, 'Run shard ${{ matrix.shard }} of 6').run).toBe('bash scripts/ci-census-tests.sh --run ${{ matrix.shard }} 6');
  });

  test('coverage-report uses treeless partial clone with fetch-depth 0 on primary and retry checkouts', () => {
    const checkouts = unit.jobs['coverage-report']!.steps!.filter(s => s.uses?.startsWith('actions/checkout@'));
    expect(checkouts.length).toBe(2);
    for (const s of checkouts) {
      expect(s.with).toEqual({ 'fetch-depth': 0, filter: 'tree:0' });
    }
  });

  // Trunk Dynamic CI (docs/ci-event-parity.md#trunk-dynamic-ci): the filter runs only on pull requests, so every other event
  // sees empty verdicts and runs every gated job; on a pull request only an exact 'false' skips a job, and a gated job still
  // waits for its other needs to succeed.
  test('Dynamic CI skips a gated pull-request lane only on an exact false verdict and never filters another event', () => {
    const gated = Object.keys(unit.jobs['dynamic-ci']!.outputs!).sort();
    expect(gated).toEqual(['enumeration-census-tests', 'native-locks', 'security-regressions']);
    const selected = { 'native-scope': 'primary', convergence: 'run' };
    const all = runs(unit, { event: 'pull_request', outputs: selected });
    for (const verdict of ['', 'true']) {
      expect(runs(unit, { event: 'pull_request', outputs: selected, verdicts: Object.fromEntries(gated.map(job => [job, verdict])) }), verdict).toEqual(all);
    }
    for (const job of gated) {
      expect(runs(unit, { event: 'pull_request', outputs: selected, verdicts: { [job]: 'false' } }), job).toEqual(all.filter(name => name !== job));
    }
    for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
      expect(Boolean(evaluate(unit.jobs['dynamic-ci']!.if!, { event })), event).toBe(false);
      for (const job of gated.filter(name => name !== 'enumeration-census-tests')) expect(runs(unit, { event }), `${event}: ${job}`).toContain(job);
    }
    for (const job of ['native-locks', 'persistence-validation']) {
      expect(runs(unit, { event: 'push', changes: 'failure' }), job).not.toContain(job);
      expect(runs(unit, { event: 'pull_request', outputs: selected, changes: 'failure' }), job).not.toContain(job);
    }
  });

  test('test.yml omits native-locks from dynamic-ci job-keys when changes skips it (native-scope == smoke)', () => {
    const filter = unit.jobs['dynamic-ci']!;
    const needs = Array.isArray(filter.needs) ? filter.needs : filter.needs ? [filter.needs] : [];
    expect(needs).toContain('changes');
    const step = filter.steps!.find(s => s.uses?.startsWith('trunk-io/dynamic-ci@'))!;
    const rawKeys = String(step.with!['job-keys']!);
    const smokeKeys = template(rawKeys, { event: 'pull_request', outputs: { 'native-scope': 'smoke' } }).split(',');
    expect(smokeKeys).toEqual(['security-regressions', 'enumeration-census-tests']);
    for (const scope of ['primary', 'full', '']) {
      const keptKeys = template(rawKeys, { event: 'pull_request', outputs: { 'native-scope': scope } }).split(',');
      expect(keptKeys, scope || 'empty').toEqual(['security-regressions', 'native-locks', 'enumeration-census-tests']);
    }
    // With native-locks omitted from job-keys (empty verdict), changes alone still skips native-locks on smoke PRs.
    expect(runs(unit, { event: 'pull_request', outputs: { 'native-scope': 'smoke', convergence: 'skip' }, verdicts: {} })).not.toContain('native-locks');
  });

  // persistence-validation.yml and tla-spec.yml carry their own filter jobs: in Learning mode (an empty or 'true'
  // verdict) every lane runs, only an exact 'false' skips one lane, and every other event skips the filter and runs every lane.
  test('the persistence and TLA+ workflows gate each lane on its own verdict and never filter another event', () => {
    for (const [name, gated] of [['persistence-validation.yml', ['convergence', 'crash-robot']], ['tla-spec.yml', ['tla']]] as const) {
      const w = workflow(name);
      expect(Object.keys(w.jobs['dynamic-ci']!.outputs!).sort(), name).toEqual([...gated]);
      const all = runs(w, { event: 'pull_request' });
      for (const job of gated) expect(all, name + ': ' + job).toContain(job);
      for (const verdict of ['', 'true']) expect(runs(w, { event: 'pull_request', verdicts: Object.fromEntries(gated.map(job => [job, verdict])) }), name + ' ' + verdict).toEqual(all);
      for (const job of gated) expect(runs(w, { event: 'pull_request', verdicts: { [job]: 'false' } }), name + ': ' + job).toEqual(all.filter(n => n !== job));
      for (const event of ['push', 'schedule', 'workflow_dispatch']) {
        expect(Boolean(evaluate(w.jobs['dynamic-ci']!.if!, { event })), name + ' ' + event).toBe(false);
        for (const job of gated) expect(runs(w, { event }), name + ' ' + event + ': ' + job).toContain(job);
      }
    }
    expect(runs(workflow('persistence-validation.yml'), { event: 'pull_request', inputs: { convergence: 'skip' } })).not.toContain('convergence');
    expect(Object.keys(workflow('harness-check.yml').jobs)).not.toContain('dynamic-ci');
    const caller = unit.jobs['persistence-validation'] as Job & { secrets?: Record<string, string> };
    expect(caller.needs).not.toContain('dynamic-ci');
    expect(caller.secrets).toEqual({ TRUNK_API_TOKEN: '${{ secrets.TRUNK_API_TOKEN }}' });
    expect(step(unit.jobs['cheap-tier']!, 'Aggregate the cheap tier').env!).not.toHaveProperty('DCI_PERSISTENCE');
    expect(workflow('persistence-validation.yml').jobs['dynamic-ci']).toMatchObject({ 'continue-on-error': true });
  });

  test('a pull-request run never reports test-status or full-suite under any name', () => {
    for (const job of ['test-status', 'full-suite']) {
      expect(template(unit.jobs[job]!.name!, { event: 'pull_request' })).toBe('full-suite-not-run');
      for (const event of ['push', 'merge_group', 'schedule', 'workflow_dispatch']) {
        expect(template(unit.jobs[job]!.name!, { event, inputs: event === 'workflow_dispatch' ? { native_only: false, race_hunt: false, stress_files: '', stress_base: '' } : {} })).toBe(job);
      }
    }
    expect(unit.jobs['cheap-tier']!.name).toBe('cheap-tier (full suite not run)');
    expect(unit.jobs['full-suite']!.needs).toContain('test-status');
    expect(e2e.jobs['e2e-full-suite']!.needs).toContain('e2e-status');
  });

  test.each([['test.yml', 'full-suite', 'TEST_STATUS', 'Require test-status'], ['e2e.yml', 'e2e-full-suite', 'E2E_STATUS', 'Require e2e-status']])(
    '%s %s succeeds only when its aggregate succeeded on the same run', (file, job, variable, name) => {
      const require = step(workflow(file).jobs[job]!, name);
      for (const result of ['success', 'failure', 'cancelled', 'skipped']) {
        expect(bash(require.run!, { [variable]: result }).status, result).toBe(result === 'success' ? 0 : 1);
      }
    });

  test('the full-suite artifact records the tree the run checked out', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-full-suite-tree-'));
    try {
      const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      git('add', 'a.txt');
      git('commit', '-qm', 'a');
      const out = join(dir, 'out');
      const result = bash(`bash ${join(root, 'scripts/ci-full-suite-tree.sh')}`,
        { ARTIFACT_DIR: out, RUN_ID: '42', RUN_ATTEMPT: '2', WORKFLOW: 'Test', EVENT: 'workflow_dispatch', GITHUB_STEP_SUMMARY: join(dir, 'summary.md') }, dir);
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(out, 'tree.json'), 'utf8'))).toEqual({
        tree: git('rev-parse', 'HEAD^{tree}').stdout.trim(), sha: git('rev-parse', 'HEAD').stdout.trim(),
        workflow: 'Test', event: 'workflow_dispatch', run_id: 42, run_attempt: 2, profile: 'full',
      });
      // On a runner, tree.json records RUNNER_OS: a run profile with `os` refuses a run that records none.
      const onRunner = bash(`bash ${join(root, 'scripts/ci-full-suite-tree.sh')}`,
        { ARTIFACT_DIR: out, RUN_ID: '42', RUN_ATTEMPT: '2', WORKFLOW: 'Test', EVENT: 'workflow_dispatch', RUNNER_OS: 'Linux', GITHUB_STEP_SUMMARY: join(dir, 'summary.md') }, dir);
      expect(onRunner.status, onRunner.stderr).toBe(0);
      expect(JSON.parse(readFileSync(join(out, 'tree.json'), 'utf8')).os).toBe('Linux');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const [w, job, artifact] of [[unit, 'full-suite', 'full-suite-tree'], [e2e, 'e2e-full-suite', 'e2e-full-suite-tree']] as const) {
      const upload = w.jobs[job]!.steps!.find(s => s.uses?.startsWith('./.github/actions/upload-artifact'))!;
      expect(upload.with).toMatchObject({ name: artifact, overwrite: true });
      expect(step(w.jobs[job]!, 'Record the tested tree').run).toBe('bash scripts/ci-full-suite-tree.sh');
    }
  });

  test('tree.json lists the executed test files only from a complete manifest of the same run and commit, from this attempt or an earlier one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-full-suite-files-'));
    try {
      const git = (...args: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, encoding: 'utf8' });
      git('init', '-q');
      writeFileSync(join(dir, 'a.txt'), 'a\n');
      git('add', 'a.txt');
      git('commit', '-qm', 'a');
      const sha = git('rev-parse', 'HEAD').stdout.trim();
      const manifest = (over: Record<string, unknown> = {}) => ({
        schema: 'gbrain-ci-manifest/v1', workflow: 'Test', event: 'workflow_dispatch', sha, run_id: 42, run_attempt: 2, complete: true, problems: [],
        files: [
          { file: 'test/b.test.ts', lane: 'unit', arm: '', executed: 3, failed: 0, skipped: 1 },
          { file: 'test/a.test.ts', lane: 'unit', arm: '', executed: 2, failed: 0, skipped: 0 },
          { file: 'test/a.test.ts', lane: 'pg-arms-bun-1.4.4', arm: 'postgres', executed: 2, failed: 0, skipped: 0 },
          { file: 'test/e2e/c.test.ts', lane: 'e2e', arm: '', executed: 0, failed: 0, skipped: 4 },
          { file: 'verify', lane: 'verify', arm: '', executed: 1, failed: 0, skipped: 0 },
        ],
        failures: [], ...over,
      });
      const record = (doc: unknown, receipts = 'success') => {
        const path = join(dir, 'ci-manifest.json');
        if (doc === undefined) rmSync(path, { force: true }); else writeFileSync(path, JSON.stringify(doc));
        const out = join(dir, 'out');
        const result = bash(`bash ${join(root, 'scripts/ci-full-suite-tree.sh')}`,
          { ARTIFACT_DIR: out, RUN_ID: '42', RUN_ATTEMPT: '2', WORKFLOW: 'Test', EVENT: 'workflow_dispatch', MANIFEST: path, EXECUTED_RECEIPTS: receipts, GITHUB_STEP_SUMMARY: join(dir, 'summary.md') }, dir);
        expect(result.status, result.stderr).toBe(0);
        return { tree: JSON.parse(readFileSync(join(out, 'tree.json'), 'utf8')), stdout: result.stdout };
      };
      const base = { tree: git('rev-parse', 'HEAD^{tree}').stdout.trim(), sha, workflow: 'Test', event: 'workflow_dispatch', run_id: 42, run_attempt: 2, profile: 'full' };
      expect(record(manifest()).tree).toEqual({ ...base, files: ['test/a.test.ts', 'test/b.test.ts', 'test/e2e/c.test.ts'], tests: 8 });
      const earlier = record(manifest({ run_attempt: 1 }));
      expect(earlier.stdout).not.toContain('::warning::');
      expect(earlier.tree).toEqual({ ...base, files: ['test/a.test.ts', 'test/b.test.ts', 'test/e2e/c.test.ts'], tests: 8 });
      for (const receipts of ['failure', 'cancelled', '']) {
        const stale = record(manifest({ run_attempt: 1 }), receipts);
        expect(stale.tree).toEqual(base);
        expect(stale.stdout).toContain(`ci-manifest.json is from attempt 1 and executed-receipts did not succeed (result ${receipts || 'unknown'}), so it may have run again by attempt 2 without replacing it`);
      }
      expect(record(manifest(), 'failure').tree.files).toEqual(['test/a.test.ts', 'test/b.test.ts', 'test/e2e/c.test.ts']);
      for (const [doc, why] of [
        [undefined, 'no ci-manifest.json from this run'],
        [manifest({ run_attempt: 3 }), 'belongs to run 42 attempt 3, newer than this attempt 2'],
        [manifest({ run_attempt: null }), 'has run_attempt null, not an attempt number'],
        [manifest({ run_attempt: 1, sha: 'f'.repeat(40) }), `belongs to commit ${'f'.repeat(40)}`],
        [manifest({ run_attempt: 1, complete: false, problems: ['unit shard 3 has no receipt'] }), 'is incomplete: unit shard 3 has no receipt'],
        [manifest({ run_attempt: 1, failures: [{ file: 'test/a.test.ts', lane: 'unit', name: 'a1' }] }), 'lists 1 failing test(s)'],
        [manifest({ run_id: 41 }), 'belongs to run 41 attempt 2'],
        [manifest({ sha: 'f'.repeat(40) }), `belongs to commit ${'f'.repeat(40)}`],
        [manifest({ complete: false, problems: ['unit shard 3 has no receipt'] }), 'is incomplete: unit shard 3 has no receipt'],
        [manifest({ schema: 'other/v0' }), 'has schema other/v0'],
        [manifest({ files: [{ file: 'verify', lane: 'verify', arm: '', executed: 1, failed: 0, skipped: 0 }] }), 'lists no test file'],
        [manifest({ files: null }), 'has no readable files list'],
      ] as const) {
        const { tree, stdout } = record(doc);
        expect(tree).toEqual(base);
        expect(stdout).toContain(`::warning::tree.json records no executed test files: `);
        expect(stdout).toContain(why);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    for (const [w, job] of [[unit, 'full-suite'], [e2e, 'e2e-full-suite']] as const) {
      expect(w.jobs[job]!.needs).toContain('executed-receipts');
      const steps = w.jobs[job]!.steps!;
      const download = steps.findIndex(s => s.name === 'Download the execution manifest');
      expect(steps[download]!.with).toMatchObject({ name: 'ci-manifest', path: '${{ runner.temp }}/ci-manifest' });
      expect(steps[download]!['continue-on-error']).toBe(true);
      expect(download).toBeLessThan(steps.findIndex(s => s.name === 'Record the tested tree'));
      expect(step(w.jobs[job]!, 'Record the tested tree').env!.MANIFEST).toBe('${{ runner.temp }}/ci-manifest/ci-manifest.json');
      expect(step(w.jobs[job]!, 'Record the tested tree').env!.EXECUTED_RECEIPTS).toBe('${{ needs.executed-receipts.result }}');
      const writers = Object.entries(w.jobs).filter(([, j]) => (j.steps ?? []).some(s => s.uses?.startsWith('./.github/actions/upload-artifact') && String(s.with?.name ?? '').startsWith('receipts-'))).map(([id]) => id);
      expect(writers.length).toBeGreaterThan(0);
      expect(writers.filter(id => !w.jobs['executed-receipts']!.needs!.includes(id))).toEqual([]);
      const ledger = w.jobs['executed-receipts']!.steps!.find(s => s.run?.includes('scripts/ci-manifest.ts'))!;
      expect(ledger.run).toContain('--out "$RUNNER_TEMP/ci-manifest.json"');
    }
  });

  test('E2E never runs on pull_request events; the full-ci label dispatches Test and E2E on a same-repository head', () => {
    expect(e2e.on.pull_request).toBeUndefined();
    expect(dispatcher.on.pull_request).toEqual({ branches: ['master'], types: ['labeled', 'synchronize', 'reopened', 'ready_for_review'] });
    expect(dispatcher.permissions).toEqual({});
    const job = dispatcher.jobs.dispatch!;
    expect(job.permissions).toEqual({ actions: 'write', contents: 'read', 'pull-requests': 'write' });
    const own = { head: { repo: { full_name: 'acme-example/gbrain' } } };
    const fork = { head: { repo: { full_name: 'fork-a/gbrain' } } };
    const labels = (...names: string[]) => names.map(name => ({ name }));
    const cases: Array<[Context, boolean]> = [
      [{ event: 'pull_request', action: 'labeled', label: 'full-ci', pr: { ...own, labels: labels('full-ci') } }, true],
      [{ event: 'pull_request', action: 'labeled', label: 'full-ci', pr: { ...own, draft: true, labels: labels('full-ci') } }, false],
      [{ event: 'pull_request', action: 'labeled', label: 'docs', pr: { ...own, labels: labels('docs', 'full-ci') } }, false],
      [{ event: 'pull_request', action: 'synchronize', pr: { ...own, labels: labels('full-ci') } }, true],
      [{ event: 'pull_request', action: 'synchronize', pr: { ...own, draft: true, labels: labels('full-ci') } }, false],
      [{ event: 'pull_request', action: 'reopened', pr: { ...own, labels: labels('full-ci') } }, true],
      [{ event: 'pull_request', action: 'ready_for_review', pr: { ...own, labels: labels('full-ci') } }, true],
      [{ event: 'pull_request', action: 'synchronize', pr: { ...own, labels: labels('docs') } }, false],
      [{ event: 'pull_request', action: 'labeled', label: 'full-ci', pr: { ...fork, labels: labels('full-ci') } }, false],
      [{ event: 'pull_request', action: 'synchronize', pr: { ...fork, labels: labels('full-ci') } }, false],
    ];
    for (const [context, expected] of cases) expect(Boolean(evaluate(job.if!, context)), JSON.stringify(context)).toBe(expected);
    const run = job.steps![0]!.run!;
    expect(run).toContain('gh workflow run test.yml -R "$REPO" --ref "$BRANCH"');
    expect(run).toContain('gh workflow run e2e.yml -R "$REPO" --ref "$BRANCH"');
    expect(run.indexOf('"$current" != "$HEAD_SHA"')).toBeLessThan(run.indexOf('gh workflow run'));
  });

  // The label is a per-head request: it comes off once both dispatches were accepted, stays on (visibly) when either was
  // refused, and a maintainer adding it again at a later head fires again.
  describe('full-ci label lifetime', () => {
    const job = dispatcher.jobs.dispatch!;
    const own = { head: { repo: { full_name: 'acme-example/gbrain' } } };
    type RunStub = { id: number; status: string; conclusion: string | null; head_sha?: string; html_url?: string };
    const dispatch = (opts: {
      refuse?: string; moved?: boolean; removal?: number; macos?: boolean; macosError?: string;
      cheapRuns?: RunStub[]; testRuns?: RunStub[]; e2eRuns?: RunStub[]; jobs?: Record<number, Array<{ name: string; conclusion: string | null }>>;
    } = {}) => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-full-ci-'));
      try {
        const log = join(dir, 'gh.log');
        const fixtures = join(dir, 'fixtures.json');
        writeFileSync(fixtures, JSON.stringify({
          cheap: { workflow_runs: opts.cheapRuns ?? [] },
          test: { workflow_runs: opts.testRuns ?? [] },
          e2e: { workflow_runs: opts.e2eRuns ?? [] },
          jobs: opts.jobs ?? {},
        }));
        writeFileSync(join(dir, 'gh'), [
          '#!/usr/bin/env bash',
          `echo "$*" >> ${log}`,
          `if [ "$1 $2" = "api repos/acme-example/gbrain/commits/heads/feature" ]; then echo ${opts.moved ? 'b'.repeat(40) : 'a'.repeat(40)}; exit 0; fi`,
          `if [ "$1" = "api" ]; then`,
          `  path="$2"; [ "$path" = "--paginate" ] && path="$3"`,
          `  case "$path" in`,
          `    *workflows/test.yml/runs*event=pull_request*) jq '.cheap' ${fixtures}; exit 0 ;;`,
          `    *workflows/test.yml/runs*event=workflow_dispatch*) jq '.test' ${fixtures}; exit 0 ;;`,
          `    *workflows/e2e.yml/runs*event=workflow_dispatch*) jq '.e2e' ${fixtures}; exit 0 ;;`,
          `    *actions/runs/*/jobs*) id=$(printf '%s' "$path" | sed -E 's|.*runs/([0-9]+)/jobs.*|\\1|'); jq --arg id "$id" '{jobs: (.jobs[$id] // [])}' ${fixtures}; exit 0 ;;`,
          `  esac`,
          `fi`,
          `if [ "$1 $2 $3" = "workflow run ${opts.refuse ?? 'none'}" ]; then echo "HTTP 422: refused" >&2; exit 1; fi`,
          ...(opts.macosError ? [`if [ "$*" = "workflow run test.yml -R acme-example/gbrain --ref feature -f macos=true" ]; then echo '${opts.macosError}' >&2; exit 1; fi`] : []),
          ...(opts.removal ? [`if [ "$1 $2 $3" = "api -X DELETE" ]; then echo "gh: refused (HTTP ${opts.removal})" >&2; exit 1; fi`] : []),
          'exit 0',
        ].join('\n'), { mode: 0o755 });
        const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', job.steps![0]!.run!], { encoding: 'utf8', env: {
          PATH: `${dir}:${process.env.PATH}`, GH_TOKEN: 'x', REPO: 'acme-example/gbrain', BRANCH: 'feature', HEAD_SHA: 'a'.repeat(40), PR: '42', MACOS: opts.macos ? 'true' : 'false',
          GITHUB_STEP_SUMMARY: join(dir, 'summary.md') } });
        const calls = readFileSync(log, 'utf8').trim().split('\n');
        const actions = calls.filter(c => c.startsWith('workflow run ') || c.startsWith('api -X DELETE '));
        return { status: result.status, calls, actions, stdout: result.stdout, stderr: result.stderr };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const removal = 'api -X DELETE repos/acme-example/gbrain/issues/42/labels/full-ci --silent';

    test('the label comes off only after both Test and E2E dispatches were accepted', () => {
      const ok = dispatch();
      expect(ok.status).toBe(0);
      expect(ok.actions).toEqual(['workflow run test.yml -R acme-example/gbrain --ref feature', 'workflow run e2e.yml -R acme-example/gbrain --ref feature', removal]);
    });

    test.each(['test.yml', 'e2e.yml'])('a refused %s dispatch fails the job and leaves the label on', workflow => {
      const refused = dispatch({ refuse: workflow });
      expect(refused.status).not.toBe(0);
      expect(refused.actions).not.toContain(removal);
    });

    test('a label already removed (404) leaves the job green; any other removal error fails it', () => {
      const gone = dispatch({ removal: 404 });
      expect(gone.status).toBe(0);
      expect(gone.actions).toContain(removal);
      expect(dispatch({ removal: 403 }).status).not.toBe(0);
    });

    test('the macos-validation label dispatches Test with macos=true; an older head without the input falls back, any other error fails', () => {
      const test = 'workflow run test.yml -R acme-example/gbrain --ref feature';
      const e2e = 'workflow run e2e.yml -R acme-example/gbrain --ref feature';
      expect(dispatch({ macos: true }).actions).toEqual([`${test} -f macos=true`, e2e, removal]);
      const old = dispatch({ macos: true, macosError: 'could not create workflow dispatch event: HTTP 422: Unexpected inputs provided: ["macos"]' });
      expect(old.status).toBe(0);
      expect(old.actions).toEqual([`${test} -f macos=true`, test, e2e, removal]);
      const flaky = dispatch({ macos: true, macosError: 'HTTP 502: Bad Gateway' });
      expect(flaky.status).not.toBe(0);
      expect(flaky.actions).toEqual([`${test} -f macos=true`]);
    });

    test('a head that moved after the event dispatches nothing and keeps the label for the push that moved it', () => {
      const moved = dispatch({ moved: true });
      expect(moved.status).toBe(0);
      expect(moved.calls).toHaveLength(1);
    });

    test('once removed, a later push does not fire; the label added again at a later head does', () => {
      const labels = (...names: string[]) => names.map(name => ({ name }));
      expect(Boolean(evaluate(job.if!, { event: 'pull_request', action: 'synchronize', pr: { ...own, labels: labels() } }))).toBe(false);
      expect(Boolean(evaluate(job.if!, { event: 'pull_request', action: 'labeled', label: 'full-ci', pr: { ...own, labels: labels('full-ci') } }))).toBe(true);
      expect(dispatch().actions).toContain(removal);
    });

    test('a failed cheap-tier pull_request Test run refuses full-ci dispatch and leaves neither workflow dispatched', () => {
      const sha = 'a'.repeat(40);
      const red = dispatch({ cheapRuns: [{ id: 101, status: 'completed', conclusion: 'failure', head_sha: sha, html_url: 'https://example.invalid/runs/101' }] });
      expect(red.status).not.toBe(0);
      expect(red.actions).toEqual([]);
      // A newer green cheap-tier run on the same head clears the refusal.
      const recovered = dispatch({
        cheapRuns: [
          { id: 102, status: 'completed', conclusion: 'success', head_sha: sha },
          { id: 101, status: 'completed', conclusion: 'failure', head_sha: sha },
        ],
      });
      expect(recovered.status).toBe(0);
      expect(recovered.actions).toContain('workflow run test.yml -R acme-example/gbrain --ref feature');
    });

    test('already-active or already-passed full runs skip duplicate dispatch per workflow, while diagnostic passes still dispatch', () => {
      const sha = 'a'.repeat(40);
      // Test already passed full-suite; E2E has no run -> only E2E dispatches, label removed.
      const reuseTest = dispatch({
        testRuns: [{ id: 201, status: 'completed', conclusion: 'success', head_sha: sha }],
        jobs: { 201: [{ name: 'full-suite', conclusion: 'success' }] },
      });
      expect(reuseTest.status).toBe(0);
      expect(reuseTest.actions).toEqual(['workflow run e2e.yml -R acme-example/gbrain --ref feature', removal]);

      // E2E already in_progress with positive full-profile job signal; Test has no run -> only Test dispatches, label removed.
      const activeE2e = dispatch({
        e2eRuns: [{ id: 301, status: 'in_progress', conclusion: null, head_sha: sha }],
        jobs: { 301: [{ name: 'prepare-e2e', conclusion: null }] },
      });
      expect(activeE2e.status).toBe(0);
      expect(activeE2e.actions).toEqual(['workflow run test.yml -R acme-example/gbrain --ref feature', removal]);

      // Queued Test dispatch with empty jobs list (e.g. queued native-only diagnostic before jobs appear) MUST NOT be treated as covered.
      const queuedEmptyJobs = dispatch({
        testRuns: [{ id: 205, status: 'queued', conclusion: null, head_sha: sha }],
        jobs: { 205: [] },
      });
      expect(queuedEmptyJobs.status).toBe(0);
      expect(queuedEmptyJobs.actions).toEqual([
        'workflow run test.yml -R acme-example/gbrain --ref feature',
        'workflow run e2e.yml -R acme-example/gbrain --ref feature',
        removal,
      ]);

      // Diagnostic Test dispatch (completed or active without full-suite) must NOT prevent a real full Test dispatch.
      const diag = dispatch({
        testRuns: [{ id: 202, status: 'completed', conclusion: 'success', head_sha: sha }],
        jobs: { 202: [{ name: 'full-suite', conclusion: 'skipped' }] },
      });
      expect(diag.status).toBe(0);
      expect(diag.actions).toEqual([
        'workflow run test.yml -R acme-example/gbrain --ref feature',
        'workflow run e2e.yml -R acme-example/gbrain --ref feature',
        removal,
      ]);

      // Active diagnostic run (typecheck skipped / full-suite-not-run) must NOT prevent a real full Test dispatch.
      const activeDiag = dispatch({
        testRuns: [{ id: 203, status: 'in_progress', conclusion: null, head_sha: sha }],
        jobs: { 203: [{ name: 'typecheck', conclusion: 'skipped' }, { name: 'native-locks', conclusion: null }] },
      });
      expect(activeDiag.status).toBe(0);
      expect(activeDiag.actions).toEqual([
        'workflow run test.yml -R acme-example/gbrain --ref feature',
        'workflow run e2e.yml -R acme-example/gbrain --ref feature',
        removal,
      ]);

      // Active full run still in early stages OR carrying a skipped Native-only job MUST count as covered so duplicate dispatch never cancels it.
      const activeEarlyFull = dispatch({
        testRuns: [{ id: 204, status: 'in_progress', conclusion: null, head_sha: sha }],
        jobs: {
          204: [
            { name: 'changes', conclusion: 'success' },
            { name: 'typecheck', conclusion: null },
            { name: 'Native-only result (full CI not run)', conclusion: 'skipped' },
          ],
        },
      });
      expect(activeEarlyFull.status).toBe(0);
      expect(activeEarlyFull.actions).toEqual([
        'workflow run e2e.yml -R acme-example/gbrain --ref feature',
        removal,
      ]);

      // A newer completed failed full run MUST supersede an older passing full run so recovery can dispatch a fresh run.
      const newerFailed = dispatch({
        testRuns: [
          { id: 210, status: 'completed', conclusion: 'failure', head_sha: sha },
          { id: 201, status: 'completed', conclusion: 'success', head_sha: sha },
        ],
        jobs: {
          210: [{ name: 'typecheck', conclusion: 'success' }, { name: 'full-suite', conclusion: 'failure' }],
          201: [{ name: 'full-suite', conclusion: 'success' }],
        },
      });
      expect(newerFailed.status).toBe(0);
      expect(newerFailed.actions).toEqual([
        'workflow run test.yml -R acme-example/gbrain --ref feature',
        'workflow run e2e.yml -R acme-example/gbrain --ref feature',
        removal,
      ]);
    });
  });

  describe('cheap-tier aggregator', () => {
    const green = { CHANGES: 'success', GITLEAKS: 'success', SECURITY: 'success', AUDIT: 'success', VERIFY: 'success', TYPECHECK: 'success', STRESS: 'success',
      NATIVE: 'skipped', NATIVE_SCOPE: 'smoke', PERSISTENCE: 'skipped', CONVERGENCE: 'skip' };
    const aggregate = (env: Record<string, string>) => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-cheap-tier-'));
      try {
        const summary = join(dir, 'summary.md');
        const result = bash(`bash ${join(root, 'scripts/ci-cheap-tier.sh')}`, { ...env, GITHUB_STEP_SUMMARY: summary });
        return { status: result.status, summary: readFileSync(summary, 'utf8') };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test('green when every cheap lane passed; the summary always says the full suite did not run', () => {
      const result = aggregate(green);
      expect(result.status).toBe(0);
      expect(result.summary).toContain('## Full suite not run');
      expect(result.summary).toContain('`full-suite` and `e2e-full-suite`');
      expect(aggregate({ ...green, NATIVE: 'success', NATIVE_SCOPE: 'primary', PERSISTENCE: 'success', CONVERGENCE: 'run' }).status).toBe(0);
    });

    test.each(['CHANGES', 'GITLEAKS', 'SECURITY', 'AUDIT', 'VERIFY', 'TYPECHECK', 'STRESS'])('%s not succeeding fails the tier', lane => {
      for (const result of ['failure', 'cancelled', 'skipped', '']) {
        expect(aggregate({ ...green, [lane]: result }).status, `${lane}=${result}`).toBe(1);
      }
    });

    test('a selected persistence or native lane must succeed; only an unselected one may skip', () => {
      for (const result of ['failure', 'cancelled', 'skipped']) {
        expect(aggregate({ ...green, NATIVE: result, NATIVE_SCOPE: 'primary' }).status).toBe(1);
        expect(aggregate({ ...green, PERSISTENCE: result, CONVERGENCE: 'run' }).status).toBe(1);
      }
      expect(aggregate({ ...green, NATIVE: 'failure' }).status).toBe(1);
      expect(aggregate({ ...green, PERSISTENCE: 'cancelled' }).status).toBe(1);
    });

    test.each([['SECURITY', 'DCI_SECURITY', {}], ['NATIVE', 'DCI_NATIVE', { NATIVE_SCOPE: 'primary' }]] as const)('%s may skip only when Trunk Dynamic CI said false', (lane, verdict, selected) => {
      expect(aggregate({ ...green, ...selected, [lane]: 'skipped', [verdict]: 'false' }).status).toBe(0);
      for (const other of ['', 'true']) expect(aggregate({ ...green, ...selected, [lane]: 'skipped', [verdict]: other }).status, other).toBe(1);
      expect(aggregate({ ...green, ...selected, [lane]: 'failure', [verdict]: 'false' }).status).toBe(1);
    });

    test('the stress gate waits for no other job, so a skipped one fails the tier', () => {
      expect(unit.jobs['stress-changed-tests']!.needs).toBeUndefined();
      expect(aggregate({ ...green, STRESS: 'skipped' }).status).toBe(1);
    });

    test('a failed changes job fails the tier even when Trunk said false for every gated lane', () => {
      expect(aggregate({ ...green, CHANGES: 'failure', NATIVE: 'skipped', NATIVE_SCOPE: '', PERSISTENCE: 'skipped', CONVERGENCE: '',
        DCI_NATIVE: 'false', SECURITY: 'skipped', DCI_SECURITY: 'false' }).status).toBe(1);
    });
  });
});

describe('master-push reuse of a passed full-suite run', () => {
  test('only a push computes reuse, and a crash leaves it unset (a full run)', () => {
    for (const [w, job] of [[unit, 'changes'], [e2e, 'prepare-e2e']] as const) {
      const reuse = w.jobs[job]!.steps!.find(s => s.id === 'reuse')!;
      expect(reuse.if).toBe("github.event_name == 'push'");
      expect(reuse['continue-on-error']).toBe(true);
      expect(reuse.run).toContain(`--workflow ${w === unit ? 'test' : 'e2e'}`);
      expect(w.jobs[job]!.permissions).toMatchObject({ actions: 'read', contents: 'read' });
    }
  });

  test('a reusing push skips every full lane and both aggregates, and runs the marker the release gate reads', () => {
    const reused = runs(unit, { event: 'push', outputs: { reuse: 'true' } });
    expect(reused).toContain('reused-full-suite');
    for (const job of [...FULL_ONLY, 'native-locks', 'persistence-validation', 'executed-receipts']) expect(reused, job).not.toContain(job);
    const full = runs(unit, { event: 'push' });
    expect(full).not.toContain('reused-full-suite');
    for (const job of [...FULL_ONLY, 'native-locks', 'persistence-validation']) expect(full, job).toContain(job);

    const e2eReused = runs(e2e, { event: 'push', outputs: { reuse: 'true' } });
    expect(e2eReused).toContain('reused-full-suite');
    for (const job of ['jsonb-parity', 'tier1', 'tier1-graduation', 'tier1-backend-matrix', 'selected-e2e', 'executed-receipts', 'e2e-status', 'e2e-full-suite']) {
      expect(e2eReused, job).not.toContain(job);
      expect(runs(e2e, { event: 'push' }), job).toContain(job);
    }
    expect(e2e.jobs.tier2!.needs).toBe('jsonb-parity');
  });
});
