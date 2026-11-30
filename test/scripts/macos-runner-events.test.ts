/**
 * Which events start GitHub's macOS runners in test.yml and native-locks.yml (GST-2926, GST-4289).
 * A pull request's cheap tier starts no macOS job. A full-ci dispatch runs the macOS cells only when its pull
 * request's diff can change macOS behavior (scripts/ci-macos-scope.sh) or the macos input is set. A master push runs
 * them unless it reuses a full run whose macOS cells all passed, and then runs only the darwin cells of native-locks;
 * the nightly schedule and the merge queue always run them. Evaluates the workflows' own matrix exclude, job if and
 * call-input expressions, and runs the planning job's macOS step against a fake gh.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

type Matrix = Record<string, unknown> & { exclude?: unknown };
type Job = { if?: string; needs?: string[]; with?: Record<string, string>; 'continue-on-error'?: boolean | string; strategy?: { matrix: Matrix }; steps?: Array<{ id?: string; run?: string }> };
const root = join(import.meta.dir, '../..');
const load = (name: string) => loadYaml(readFileSync(join(root, '.github/workflows', name), 'utf8')) as { jobs: Record<string, Job> };
const strip = (expression: string) => expression.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\.([A-Za-z_]\w*(?:-\w+)+)/g, "['$1']");

interface Event { event_name: string; reuse?: string; scope?: string; macos?: string; darwin?: string }
const context = (e: Event, matrix: Record<string, string> = {}) => ({
  fromJSON: (text: string) => JSON.parse(text),
  startsWith: (text: string, prefix: string) => String(text).toLowerCase().startsWith(String(prefix).toLowerCase()),
  matrix,
  cancelled: () => false,
  always: () => true,
  github: { event_name: e.event_name },
  inputs: { scope: e.scope ?? 'full', darwin: e.darwin ?? 'run', native_only: false, race_hunt: false, stress_files: '', stress_base: '' },
  needs: {
    changes: { result: 'success', outputs: { reuse: e.reuse ?? '', 'native-scope': e.scope ?? 'full', macos: e.macos ?? (e.event_name === 'pull_request' ? 'skip' : 'run') } },
    'dynamic-ci': { result: e.event_name === 'pull_request' ? 'success' : 'skipped', outputs: { 'security-regressions': '', 'native-locks': '' } },
  },
});
const evaluate = (expression: string, e: Event, matrix: Record<string, string> = {}) => runInNewContext(strip(expression), context(e, matrix), { timeout: 100 });

/** The matrix cells a job starts for event `e`, or [] when its if skips it. */
function cells(job: Job, e: Event): Array<Record<string, string>> {
  if (job.if !== undefined && !evaluate(job.if, e)) return [];
  if (!job.strategy) return [{}];
  const { exclude, include: _include, ...axes } = job.strategy!.matrix;
  const excluded = (typeof exclude === 'string' ? evaluate(exclude, e) : exclude ?? []) as Array<Record<string, string>>;
  let out: Array<Record<string, string>> = [{}];
  for (const [axis, values] of Object.entries(axes)) out = out.flatMap(cell => (values as string[]).map(v => ({ ...cell, [axis]: v })));
  return out.filter(cell => !excluded.some(x => Object.entries(x).every(([k, v]) => cell[k] === v)));
}

const test_ = load('test.yml');
const native = load('native-locks.yml');
const call = test_.jobs['native-locks']!;
const security = (e: Event) => cells(test_.jobs['security-regressions']!, e).map(c => c.os);
/** native-locks.yml as test.yml calls it for event `e`: [] when the call is skipped, else every job's started cells. */
function nativeRun(e: Event): Record<string, string[]> {
  if (!evaluate(call.if!, e)) return {};
  const inputs: Event = { ...e, scope: evaluate(call.with!.scope!, e) as string, darwin: evaluate(call.with!.darwin!, e) as string };
  return Object.fromEntries(Object.entries(native.jobs)
    .map(([name, job]) => [name, cells(job, inputs).map(c => c.target ?? name)] as [string, string[]])
    .filter(([, started]) => started.length));
}
const darwin = (e: Event) => (nativeRun(e).native ?? []).filter(t => t.startsWith('darwin'));
const ALL_TARGETS = ['linux-x64-glibc', 'linux-arm64-glibc', 'darwin-arm64', 'darwin-x64', 'win32-x64', 'win32-arm64'];

describe('macOS jobs by event (GST-2926, GST-4289)', () => {
  test('a pull request push starts no macOS job: no macos-26 security cell and no darwin native cell', () => {
    expect(security({ event_name: 'pull_request' })).toEqual(['ubuntu-latest', 'windows-latest']);
    expect(darwin({ event_name: 'pull_request', scope: 'primary' })).toEqual([]);
    expect(nativeRun({ event_name: 'pull_request', scope: 'primary' }).native).toEqual(['linux-x64-glibc', 'linux-arm64-glibc', 'win32-x64', 'win32-arm64']);
    expect(darwin({ event_name: 'pull_request', scope: 'smoke' })).toEqual([]);
    expect(nativeRun({ event_name: 'pull_request', scope: 'primary' })['heartbeat-finalize']).toBeUndefined();
  });

  test('a full-ci dispatch whose diff cannot change macOS behavior runs every other cell and no macOS one', () => {
    const e = { event_name: 'workflow_dispatch', macos: 'skip' };
    expect(security(e)).toEqual(['ubuntu-latest', 'windows-latest']);
    const run = nativeRun(e);
    expect(run.native).toEqual(['linux-x64-glibc', 'linux-arm64-glibc', 'win32-x64', 'win32-arm64']);
    expect(run['heartbeat-finalize']).toBeUndefined();
    for (const job of ['openclaw', 'windows-backup-console', 'windows-backup-dotnet', 'musl']) expect(run[job], job).toBeDefined();
  });

  test('a master push that reuses a run whose macOS cells all passed starts no macOS job and no native lane', () => {
    expect(security({ event_name: 'push', reuse: 'true', macos: 'skip' })).toEqual(['ubuntu-latest', 'windows-latest']);
    expect(nativeRun({ event_name: 'push', reuse: 'true', macos: 'skip' })).toEqual({});
  });

  test('a master push that reuses a run without passed macOS cells runs the macOS cells alone', () => {
    const e = { event_name: 'push', reuse: 'true', macos: 'run' };
    expect(security(e)).toEqual(['ubuntu-latest', 'macos-26', 'windows-latest']);
    expect(nativeRun(e)).toEqual({ native: ['darwin-arm64', 'darwin-x64'], 'heartbeat-finalize': ['heartbeat-finalize'] });
  });

  test('a macOS-relevant full-ci dispatch, a master push that does not reuse, the nightly and the merge queue run every macOS cell', () => {
    for (const e of [{ event_name: 'workflow_dispatch' }, { event_name: 'push', reuse: 'false' }, { event_name: 'push' }, { event_name: 'schedule' }, { event_name: 'merge_group', scope: 'primary' }]) {
      expect(security(e)).toEqual(['ubuntu-latest', 'macos-26', 'windows-latest']);
      expect(darwin({ scope: 'full', ...e })).toEqual(['darwin-arm64', 'darwin-x64']);
      expect(nativeRun({ scope: 'full', ...e })['heartbeat-finalize']).toEqual(['heartbeat-finalize']);
    }
    expect(nativeRun({ event_name: 'schedule' }).native).toEqual(ALL_TARGETS);
  });
});

describe('the planning job\'s macOS step (GST-4289)', () => {
  const step = test_.jobs.changes!.steps!.find(entry => entry.id === 'macos')!;
  const files = (list: string[]) => `printf '%s\\n' ${list.map(f => `'${f}'`).join(' ')}`;
  /** The pull request as the API returns it; the fake applies the step's own --jq filter to it. */
  const pr = (head = 'abc', changed = 1, base: string | null = 'master') => `echo '${JSON.stringify({ head: { sha: head }, changed_files: changed, ...(base === null ? {} : { base: { ref: base } }) })}'`;
  /**
   * Every file gstack-pregate's gateInputsChanged compares with master before it counts a skip line, by its own rule: the
   * workflow, the profile's scripts, each repository path the `changes` job's block names (a token holding a slash or a
   * script extension) and package.json when the block runs a package script.
   */
  const gateInputs = (() => {
    const scripts = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { skippable: { scripts: string[] } }> }).run_profiles['native-locks.yml/native']!.skippable.scripts;
    const lines = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8').split('\n');
    const start = lines.indexOf('  changes:');
    const end = lines.findIndex((line, i) => i > start && /^  [\w-]+:\s*$/.test(line));
    const block = lines.slice(start, end).join('\n');
    expect(block).not.toContain('working-directory:');
    const named = [...block.matchAll(/[\w.\/-]+/g)].map(m => m[0]).filter(t => t.includes('/') || /\.(sh|ts|js|mjs|cjs|py|rb)$/.test(t))
      .map(t => posix.normalize(t.replace(/^\.?\/+/, ''))).filter(n => !n.startsWith('..'));
    const pkg = /\b(bun|npm|pnpm|yarn)\s+(run\s+)?[\w:-]+/.test(block) ? ['package.json'] : [];
    return [...new Set(['.github/workflows/test.yml', ...scripts, ...named, ...pkg])].filter(f => existsSync(join(root, f)) && statSync(join(root, f)).isFile());
  })();
  /** A checkout of those files whose origin/master is the same commit, and a second clone that moves master. */
  const fixture = mkdtempSync(join(tmpdir(), 'gbrain-ci-macos-repo-'));
  afterAll(() => rmSync(fixture, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => {
    const result = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };
  const work = join(fixture, 'work');
  const upstream = join(fixture, 'upstream');
  for (const file of gateInputs) { mkdirSync(dirname(join(work, file)), { recursive: true }); copyFileSync(join(root, file), join(work, file)); }
  git(work, 'init', '-q', '-b', 'master');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'base');
  git(fixture, 'clone', '-q', '--bare', work, 'origin.git');
  git(work, 'remote', 'add', 'origin', join(fixture, 'origin.git'));
  git(fixture, 'clone', '-q', join(fixture, 'origin.git'), 'upstream');
  const base = git(work, 'rev-parse', 'HEAD');
  /** Runs the step with a fake gh; `pulls` answers the open-pull-request lookup, `pr` the pull request's JSON, `files` its file list, `jobs` the reused run's jobs. */
  const exec = (env: Record<string, string>, gh: { pulls?: string; pr?: string; files?: string; jobs?: string } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ci-macos-'));
    try {
      writeFileSync(join(dir, 'gh'), [
        '#!/usr/bin/env bash',
        'jq_filter=; prev=; for arg in "$@"; do [ "$prev" = --jq ] && jq_filter=$arg; prev=$arg; done',
        'case "$*" in',
        `  *"/pulls?head="*) ${gh.pulls ?? 'echo 7'} ;;`,
        `  *"/pulls/7/files"*) ${gh.files ?? files(['docs/a.md'])} ;;`,
        `  *"/pulls/7 "*|*"/pulls/7") { ${gh.pr ?? pr()}; } | jq -r "$jq_filter" ;;`,
        `  *"/actions/runs/"*) ${gh.jobs ?? 'exit 1'} ;;`,
        '  *) echo "unexpected gh $*" >&2; exit 9 ;;',
        'esac',
      ].join('\n'));
      chmodSync(join(dir, 'gh'), 0o755);
      const output = join(dir, 'out');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', step.run!], { cwd: work, encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME ?? dir, REPO: 'example/repo', OWNER: 'example', REF_NAME: 'branch', GITHUB_SHA: 'abc', GITHUB_OUTPUT: output, FORCE: '', REUSE: '', SOURCE: '', ...env } });
      expect(result.status, result.stderr).toBe(0);
      return { output: readFileSync(output, 'utf8').trim(), skips: result.stdout.split('\n').filter(line => line.startsWith('GSTACK_SKIP ')) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const run = (env: Record<string, string>, gh: Parameters<typeof exec>[1] = {}) => exec(env, gh).output;
  const passedJobs = (x64 = 'success') => `printf '%s\\t%s\\n' 'security-regressions (macos-26, 1.4.4)' success 'native-locks / darwin-arm64 / Bun 1.4.4' success 'native-locks / darwin-x64 / Bun 1.4.4' ${x64} 'test (1, 2)' success`;

  test('a pull request skips; the nightly, the merge queue and a push that runs in full run', () => {
    expect(run({ EVENT: 'pull_request' })).toBe('macos=skip');
    for (const event of ['schedule', 'merge_group', 'push']) expect(run({ EVENT: event }), event).toBe('macos=run');
  });

  test('a dispatch follows its open pull request\'s diff, and runs on the macos input or anything it cannot read', () => {
    expect(run({ EVENT: 'workflow_dispatch' })).toBe('macos=skip');
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 2), files: files(['docs/a.md', 'test/native-lock.test.ts']) })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 2), files: files(['docs/a.md', 'src/core/guarded-http.ts']) })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch', FORCE: 'true' })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pulls: 'echo ""' })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pulls: 'exit 1' })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('moved') })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 2) })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 3000) })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { files: 'exit 1' })).toBe('macos=run');
    // A push between the head check and the end of the list: the second read of the pull request differs.
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: `if [ -e "$0.seen" ]; then ${pr('moved')}; else touch "$0.seen"; ${pr()}; fi` })).toBe('macos=run');
    // A stacked pull request (its base is not master) is scored against its own base, so its diff says nothing for master: run.
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 1, 'rust-engine/main') })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 1, null) })).toBe('macos=run');
    // A base retargeted while the list was read: the second read differs.
    expect(run({ EVENT: 'workflow_dispatch' }, { pr: `if [ -e "$0.seen" ]; then ${pr('abc', 1, 'rust-engine/main')}; else touch "$0.seen"; ${pr()}; fi` })).toBe('macos=run');
    // A file renamed out of a macOS path is judged by its old path too.
    expect(run({ EVENT: 'workflow_dispatch' }, { files: `printf '%s\\t%s\\n' docs/moved.md src/core/backup/archive.ts` })).toBe('macos=run');
    expect(run({ EVENT: 'workflow_dispatch' }, { files: `printf '%s\\t%s\\n' docs/moved.md docs/old.md` })).toBe('macos=skip');
  });

  test('a dispatch that leaves the darwin cells out prints GSTACK_SKIP for each, under the exact names the pregate profile lists as skippable', () => {
    const profile = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { workflow: string; jobs: string[]; skippable?: { jobs: string[]; gate: string; scripts: string[]; dispatch?: boolean } }> }).run_profiles['native-locks.yml/native']!;
    const matrix = native.jobs.native!.strategy!.matrix as { bun: string[]; target: string[] };
    const darwinJobs = matrix.target.filter(t => t.startsWith('darwin-')).flatMap(t => matrix.bun.map(bun => `native-locks / ${t} / Bun ${bun}`));
    expect(profile.skippable).toMatchObject({ jobs: darwinJobs, gate: 'changes', dispatch: true });
    for (const job of darwinJobs) expect(profile.jobs).toContain(job);
    for (const file of profile.skippable!.scripts) expect(existsSync(join(root, file)), file).toBe(true);
    expect(exec({ EVENT: 'workflow_dispatch' }).skips).toEqual(darwinJobs.map(job => `GSTACK_SKIP ${job}`));
    // A dispatch that runs the cells, and every other event, prints none: only the gate's own skip on a dispatch counts.
    expect(exec({ EVENT: 'workflow_dispatch' }, { pr: pr('abc', 2), files: files(['test/native-lock.test.ts', 'docs/a.md']) }).skips).toEqual([]);
    expect(exec({ EVENT: 'workflow_dispatch', FORCE: 'true' }).skips).toEqual([]);
    expect(exec({ EVENT: 'pull_request' }).skips).toEqual([]);
    expect(exec({ EVENT: 'push', REUSE: 'true', SOURCE: '42' }, { jobs: passedJobs() }).skips).toEqual([]);
  });

  test('a dispatch skips only when every gate input gstack compares matches master; one that differs on either side runs the cells', () => {
    expect(gateInputs).toEqual(expect.arrayContaining(['.github/workflows/test.yml', 'package.json', '.gstack/pregate.json', 'scripts/ci-macos-scope.sh', 'docs/ci-event-parity.md', 'docs/TESTING.md']));
    expect(exec({ EVENT: 'workflow_dispatch' }).skips).toHaveLength(2);
    for (const file of gateInputs) {
      // Master changed it after the branch point: the pull request's file list does not show it.
      git(upstream, 'checkout', '-q', '--detach', base);
      appendFileSync(join(upstream, file), '\n');
      git(upstream, 'commit', '-q', '-am', `master changes ${file}`);
      git(upstream, 'push', '-q', 'origin', '+HEAD:refs/heads/master');
      expect(exec({ EVENT: 'workflow_dispatch' }), `master changed ${file}`).toEqual({ output: 'macos=run', skips: [] });
      git(upstream, 'push', '-q', 'origin', `+${base}:refs/heads/master`);
      // The head changed it, a file the scope script may let through (a doc the job's comments name).
      git(work, 'checkout', '-q', '--detach', base);
      appendFileSync(join(work, file), '\n');
      git(work, 'commit', '-q', '-am', `head changes ${file}`);
      expect(exec({ EVENT: 'workflow_dispatch' }, { files: files([file]) }), `head changed ${file}`).toEqual({ output: 'macos=run', skips: [] });
      git(work, 'checkout', '-q', '--detach', base);
    }
    expect(exec({ EVENT: 'workflow_dispatch' }).skips).toHaveLength(2);
    // Master that cannot be fetched is never read as a match.
    git(work, 'remote', 'set-url', 'origin', join(fixture, 'missing.git'));
    try { expect(exec({ EVENT: 'workflow_dispatch' })).toEqual({ output: 'macos=run', skips: [] }); }
    finally { git(work, 'remote', 'set-url', 'origin', join(fixture, 'origin.git')); }
  }, 60_000);

  test('a reusing master push skips only when the reused run\'s three macOS cells all passed', () => {
    expect(run({ EVENT: 'push', REUSE: 'true', SOURCE: '42' }, { jobs: passedJobs() })).toBe('macos=skip');
    expect(run({ EVENT: 'push', REUSE: 'true', SOURCE: '42' }, { jobs: passedJobs('failure') })).toBe('macos=run');
    expect(run({ EVENT: 'push', REUSE: 'true', SOURCE: '42' }, { jobs: `printf '%s\\t%s\\n' 'test (1, 2)' success` })).toBe('macos=run');
    expect(run({ EVENT: 'push', REUSE: 'true', SOURCE: '42' }, { jobs: 'exit 1' })).toBe('macos=run');
    expect(run({ EVENT: 'push', REUSE: 'true', SOURCE: '' }, { jobs: passedJobs() })).toBe('macos=run');
  });
});

describe('advisory native cells (GST-3494)', () => {
  const advisory = (job: Job, matrix: Record<string, string>) => {
    const value = job['continue-on-error'];
    return typeof value === 'string' ? evaluate(value, { event_name: 'workflow_dispatch' }, matrix) === true : value === true;
  };

  test('a darwin cell runs on every full event but its failure never fails native-locks', () => {
    const targets = cells(native.jobs.native!, { event_name: 'schedule' }).map(c => c.target!);
    expect(targets.filter(t => t.startsWith('darwin'))).toEqual(['darwin-arm64', 'darwin-x64']);
    for (const target of targets) expect(advisory(native.jobs.native!, { target, bun: '1.4.4' })).toBe(target.startsWith('darwin-'));
  });

  test('the OpenClaw startup cell still runs on a full scope and is advisory; Linux and Windows cells still gate', () => {
    expect(cells(native.jobs.openclaw!, { event_name: 'schedule' })).toEqual([{}]);
    expect(advisory(native.jobs.openclaw!, {})).toBe(true);
    for (const target of ['linux-x64-glibc', 'linux-arm64-glibc', 'win32-x64', 'win32-arm64']) expect(advisory(native.jobs.native!, { target })).toBe(false);
    for (const [name, job] of Object.entries(native.jobs)) if (name !== 'native' && name !== 'openclaw') expect(job['continue-on-error']).toBeUndefined();
  });
});

describe('scripts/ci-macos-scope.sh', () => {
  const scope = (files: string[]) => {
    const result = spawnSync('bash', [join(root, 'scripts/ci-macos-scope.sh')], { input: files.map(f => `${f}\n`).join(''), encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trim();
  };

  test('runs for every file the planning job reads: a skip it prints is one the native pregate profile can accept', () => {
    const profile = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { skippable: { scripts: string[] } }> }).run_profiles['native-locks.yml/native']!;
    const checkout = ((test_.jobs.changes!.steps as Array<{ id?: string; with?: { 'sparse-checkout'?: string } }>).find(step => step.id === 'checkout')!.with!['sparse-checkout'] ?? '').split('\n').map(line => line.trim()).filter(Boolean);
    expect(checkout.length).toBeGreaterThan(5);
    for (const file of checkout) expect(profile.skippable.scripts, file).toContain(file);
    expect([...profile.skippable.scripts, '.gstack/pregate.json'].filter(file => scope([file]) !== 'run')).toEqual([]);
  });

  test('skips a diff that cannot change macOS behavior', () => {
    expect(scope(['docs/README.md'])).toBe('skip');
    expect(scope(['src/core/search/hybrid.ts', 'test/facts-queue.test.ts', 'src/core/cycle/extract-atoms.ts'])).toBe('skip');
  });

  test('runs for the native scope, the installer, platform paths and the workflows that wire the cells', () => {
    expect(scope(['src/core/persistence/fsync.ts'])).toBe('run');
    expect(scope(['install.sh'])).toBe('run');
    expect(scope(['src/commands/upgrade.ts'])).toBe('run');
    expect(scope(['test/security-regressions/url-safety.test.ts'])).toBe('run');
    expect(scope(['.github/workflows/native-locks.yml'])).toBe('run');
    expect(scope(['scripts/ci-macos-scope.sh'])).toBe('run');
    expect(scope(['docs/README.md', 'src/core/ipc/socket.ts'])).toBe('run');
  });

  test('runs for every file the macOS cells run and every repository file those tests name: imports, mocked modules, helpers', () => {
    const steps = (workflow: string, job: string) => ((loadYaml(readFileSync(join(root, '.github/workflows', workflow), 'utf8')) as { jobs: Record<string, { steps: Array<{ run?: string }> }> }).jobs[job]!.steps).map(step => step.run ?? '').join('\n');
    const run = [...new Set([steps('test.yml', 'security-regressions'), steps('native-locks.yml', 'native')].join('\n').match(/(?:test|scripts)\/[\w./-]+\.(?:ts|sh|mjs)/g) ?? [])].filter(file => existsSync(join(root, file)));
    expect(run.length).toBeGreaterThan(30);
    const subjects = new Set<string>([...run, 'bunfig.toml', 'src/core/self-upgrade.ts', 'test/helpers/end-pool-bounded-probe.ts']);
    for (const file of run.filter(file => file.endsWith('.ts'))) {
      for (const match of readFileSync(join(root, file), 'utf8').matchAll(/['"`]((?:\.{1,2}\/|src\/|test\/|scripts\/)[\w./-]+)['"`]/g)) {
        const path = match[1]!.startsWith('.') ? posix.normalize(posix.join(posix.dirname(file), match[1]!)) : match[1]!;
        const found = [path, `${path}.ts`].find(candidate => existsSync(join(root, candidate)) && statSync(join(root, candidate)).isFile());
        if (found) subjects.add(found);
      }
    }
    expect([...subjects].filter(path => scope([path]) !== 'run')).toEqual([]);
  });

  test('an empty list runs, and an early match in a long list still runs', () => {
    expect(scope([])).toBe('run');
    expect(scope(['install.sh', ...Array.from({ length: 5000 }, (_, i) => `docs/page-${i}.md`)])).toBe('run');
  });
});

