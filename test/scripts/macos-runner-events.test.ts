/**
 * Which events start GitHub's macOS runners in test.yml and native-locks.yml (docs/ci-event-parity.md#macos-runners).
 * The nightly schedule always runs the macOS cells. A dispatch runs them only for a release branch, with the macos
 * input or for a pull request labelled macos-validation; a pull request, a master push, the merge queue and a merge
 * train never do. win32-arm64 and the Windows ACL probe follow the dispatched diff (scripts/ci-macos-scope.sh).
 * Evaluates the workflows' own matrix exclude, job if and call-input expressions, and runs the macos-scope step
 * against a fake gh.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

type Matrix = Record<string, unknown> & { exclude?: unknown };
type Job = { if?: string; outputs?: Record<string, string>; needs?: string[]; with?: Record<string, string>; 'continue-on-error'?: boolean | string; strategy?: { matrix: Matrix }; steps?: Array<{ id?: string; name?: string; if?: string; run?: string }> };
const root = join(import.meta.dir, '../..');
const load = (name: string) => loadYaml(readFileSync(join(root, '.github/workflows', name), 'utf8')) as { jobs: Record<string, Job> };
const strip = (expression: string) => expression.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '').replace(/\.([A-Za-z_]\w*(?:-\w+)+)/g, "['$1']");

/** `macos` and `windows` are the macos-scope job's decisions on a dispatch; every other event takes the changes job's own expression. `scopeFailed` leaves them empty. */
interface Event { event_name: string; reuse?: string; scope?: string; macos?: string; windows?: string; darwin?: string; scopeFailed?: boolean }
const dispatch = (e: Event) => e.event_name === 'workflow_dispatch';
const context = (e: Event, matrix: Record<string, string> = {}) => ({
  fromJSON: (text: string) => JSON.parse(text),
  startsWith: (text: string, prefix: string) => String(text).toLowerCase().startsWith(String(prefix).toLowerCase()),
  matrix,
  cancelled: () => false,
  always: () => true,
  github: { event_name: e.event_name },
  inputs: { scope: e.scope ?? 'full', darwin: e.darwin ?? 'run', windows: e.windows ?? 'run', native_only: false, race_hunt: false, stress_files: '', stress_base: '' },
  needs: {
    changes: { result: 'success', outputs: { reuse: e.reuse ?? '', 'native-scope': e.scope ?? 'full', macos: runInNewContext(strip(test_.jobs.changes!.outputs!.macos!), { github: { event_name: e.event_name } }) } },
    'macos-scope': { result: dispatch(e) ? (e.scopeFailed ? 'failure' : 'success') : 'skipped', outputs: dispatch(e) && !e.scopeFailed ? { macos: e.macos ?? 'skip', windows: e.windows ?? 'run' } : { macos: '', windows: '' } },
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
  const inputs: Event = { ...e, scope: evaluate(call.with!.scope!, e) as string, darwin: evaluate(call.with!.darwin!, e) as string, windows: evaluate(call.with!.windows!, e) as string };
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

  test('a dispatch runs no macOS cell unless macos-scope selects them, and leaves win32-arm64 and the ACL probe out only when the diff cannot change platform behavior', () => {
    const probe = native.jobs.native!.steps!.find(step => step.name === 'Compare cmdlet and direct dotnet ACL programs')!;
    const probed = (e: Event) => Boolean(runInNewContext(strip(probe.if!), { ...context(e, { target: 'win32-x64' }), steps: { install: { outcome: 'success' } } }));
    for (const [windows, targets] of [['run', ['linux-x64-glibc', 'linux-arm64-glibc', 'win32-x64', 'win32-arm64']], ['skip', ['linux-x64-glibc', 'linux-arm64-glibc', 'win32-x64']]] as const) {
      const e = { event_name: 'workflow_dispatch', windows };
      expect(security(e)).toEqual(['ubuntu-latest', 'windows-latest']);
      const run = nativeRun(e);
      expect(run.native).toEqual([...targets]);
      expect(run['heartbeat-finalize']).toBeUndefined();
      for (const job of ['openclaw', 'musl']) expect(run[job], job).toBeDefined();
      expect(probed(e)).toBe(windows === 'run');
    }
    for (const event_name of ['push', 'schedule', 'merge_group']) expect(probed({ event_name }), event_name).toBe(true);
    expect(probed({ event_name: 'pull_request' })).toBe(false);
    expect(nativeRun({ event_name: 'workflow_dispatch', macos: 'run', windows: 'skip' }).native).toEqual(ALL_TARGETS.filter(t => t !== 'win32-arm64'));
  });

  test('a full-ci dispatch whose macos-scope job failed starts neither job that waits on it, so the run fails instead of passing on a narrowed set', () => {
    const e = { event_name: 'workflow_dispatch', scopeFailed: true };
    expect(security(e)).toEqual([]);
    expect(nativeRun({ scope: 'full', ...e })).toEqual({});
  });

  test('the dispatch decision comes from the macos-scope job, which the macOS consumers wait for and which runs only on a dispatch', () => {
    const scope = test_.jobs['macos-scope']!;
    expect(evaluate(scope.if!, { event_name: 'workflow_dispatch' })).toBe(true);
    for (const event_name of ['pull_request', 'push', 'schedule', 'merge_group']) expect(evaluate(scope.if!, { event_name }), event_name).toBe(false);
    expect(scope.needs).toBeUndefined();
    expect(test_.jobs['security-regressions']!.needs).toContain('macos-scope');
    expect(call.needs).toContain('macos-scope');
  });

  test('a master push and the merge queue run every native cell but the macOS ones; a push that reuses a full run starts no native lane', () => {
    for (const e of [{ event_name: 'push' }, { event_name: 'push', reuse: 'false' }, { event_name: 'merge_group', scope: 'primary' }]) {
      expect(security(e)).toEqual(['ubuntu-latest', 'windows-latest']);
      expect(nativeRun(e).native).toEqual(ALL_TARGETS.filter(t => !t.startsWith('darwin')));
      expect(nativeRun(e)['heartbeat-finalize']).toBeUndefined();
    }
    expect(nativeRun({ event_name: 'push', reuse: 'true' })).toEqual({});
  });

  test('the nightly, and a dispatch that macos-scope selects, run every macOS cell', () => {
    for (const e of [{ event_name: 'schedule' }, { event_name: 'workflow_dispatch', macos: 'run' }]) {
      expect(security(e)).toEqual(['ubuntu-latest', 'macos-26', 'windows-latest']);
      expect(nativeRun(e).native).toEqual(ALL_TARGETS);
      expect(nativeRun(e)['heartbeat-finalize']).toEqual(['heartbeat-finalize']);
    }
  });
});

describe('the macos-scope job (GST-4399)', () => {
  const scopeStep = test_.jobs['macos-scope']!.steps!.find(entry => entry.id === 'macos')!;
  const files = (list: string[]) => `printf '%s\\n' ${list.map(f => `'${f}'`).join(' ')}`;
  /** The pull request as the API returns it; the fake applies the step's own --jq filter to it. */
  const pr = (head = 'abc', changed = 1, base: string | null = 'master', labels: string[] = []) => `echo '${JSON.stringify({ head: { sha: head }, changed_files: changed, labels: labels.map(name => ({ name })), ...(base === null ? {} : { base: { ref: base } }) })}'`;
  /**
   * Every file gstack-pregate's gateInputsChanged compares with master before it counts a skip line, by its own rule: the
   * workflow, the profile's scripts, each repository path the gate job's block names (a token holding a slash or a
   * script extension) and package.json when the block runs a package script.
   */
  const gateInputs = (() => {
    const { scripts, gate } = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { skippable: { scripts: string[]; gate: string } }> }).run_profiles['native-locks.yml/native']!.skippable;
    const lines = readFileSync(join(root, '.github/workflows/test.yml'), 'utf8').split('\n');
    const start = lines.indexOf(`  ${gate}:`);
    expect(start).toBeGreaterThan(0);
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
  /** Runs the step with a fake gh and returns both decisions; `pulls` answers the open-pull-request lookup, `pr` the pull request's JSON, `files` its file list, `compare` the compare API JSON (or 'exit 1'). */
  const both = (env: Record<string, string>, gh: { pulls?: string; pullsJson?: unknown; pr?: string; files?: string; compare?: unknown; compareCmd?: string; extra?: string[] } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ci-macos-'));
    try {
      let pullsHandler = gh.pulls ?? 'echo 7';
      if (gh.pullsJson !== undefined) {
        const pullsPath = join(dir, 'pulls.json');
        writeFileSync(pullsPath, JSON.stringify(gh.pullsJson));
        pullsHandler = `jq -r "$jq_filter" '${pullsPath}'`;
      }
      const compareCases: string[] = [];
      if (gh.compareCmd !== undefined) {
        compareCases.push(`  *"/compare/master..."*) ${gh.compareCmd} ;;`);
      } else if (gh.compare !== undefined) {
        const comparePath = join(dir, 'compare.json');
        writeFileSync(comparePath, JSON.stringify(gh.compare));
        compareCases.push(`  *"/compare/master..."*) jq -r "$jq_filter" '${comparePath}' ;;`);
      }
      writeFileSync(join(dir, 'gh'), [
        '#!/usr/bin/env bash',
        'set -o pipefail',
        'jq_filter=; prev=; for arg in "$@"; do [ "$prev" = --jq ] && jq_filter=$arg; prev=$arg; done',
        'case "$*" in',
        ...(gh.extra ?? []),
        `  *"/pulls?head="*) ${pullsHandler} ;;`,
        `  *"/pulls/7/files"*) ${gh.files ?? files(['docs/a.md'])} ;;`,
        `  *"/pulls/7 "*|*"/pulls/7") { ${gh.pr ?? pr()}; } | jq -r "$jq_filter" ;;`,
        `  *"/pulls/8 "*) { ${pr('other')}; } | jq -r "$jq_filter" ;;`,
        ...compareCases,
        '  *) echo "unexpected gh $*" >&2; exit 9 ;;',
        'esac',
      ].join('\n'));
      chmodSync(join(dir, 'gh'), 0o755);
      const output = join(dir, 'out');
      writeFileSync(output, '');
      const result = spawnSync('bash', ['-c', scopeStep.run!], { cwd: work, encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME ?? dir, REPO: 'example/repo', OWNER: 'example', REF_NAME: 'branch', GITHUB_SHA: 'abc', GITHUB_OUTPUT: output, FORCE: '', ...env } });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('unexpected gh');
      const [macos, windows, ...rest] = readFileSync(output, 'utf8').trim().split('\n');
      expect(rest).toEqual([]);
      return { macos, output: windows, skips: result.stdout.split('\n').filter(line => line.startsWith('GSTACK_SKIP ')) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  /** The win32-arm64 decision and its GSTACK_SKIP line. */
  const exec = (env: Record<string, string>, gh: Parameters<typeof both>[1] = {}) => { const { output, skips } = both(env, gh); return { output, skips }; };
  const run = (env: Record<string, string>, gh: Parameters<typeof both>[1] = {}) => exec(env, gh).output;

  test('a dispatch runs the macOS cells for a release branch, the inputs or the macos-validation label, and for no diff', () => {
    const macos = (env: Record<string, string>, gh: Parameters<typeof both>[1] = {}) => both(env, gh).macos;
    expect(macos({})).toBe('macos=skip');
    expect(macos({}, { pr: pr('abc', 1), files: files(['src/core/persistence/fsync.ts']) })).toBe('macos=skip');
    expect(macos({}, { pr: pr('abc', 1, 'master', ['full-ci', 'macos-validation-later']) })).toBe('macos=skip');
    expect(macos({}, { pr: pr('abc', 1, 'master', ['full-ci', 'macos-validation']) })).toBe('macos=run');
    expect(macos({ FORCE: 'true' })).toBe('macos=run');
    expect(macos({ REF_NAME: 'release/0.60.70.0' })).toBe('macos=run');
    expect(macos({ REF_NAME: 'fix/release/0.60.70.0' })).toBe('macos=skip');
    // A label that can't be read counts as set.
    expect(macos({}, { pulls: 'exit 1' })).toBe('macos=run');
    expect(macos({}, { pr: 'exit 1' })).toBe('macos=run');
    // A train runs them only when a pull request it adds is labelled.
    const train = (name: string) => macos({ REF_NAME: `gbrain-train/${name}`, GITHUB_REF: `refs/heads/gbrain-train/${name}`, GITHUB_SHA: base }, {
      pullsJson: [], compareCmd: 'exit 1', extra: [
        `  *"/pulls/12345 "*) { ${pr('feed')}; } | jq -r "$jq_filter" ;;`,
        `  *"/pulls/12346 "*) { ${pr('feed', 1, 'master', ['macos-validation'])}; } | jq -r "$jq_filter" ;;`,
        '  *"/pulls/1234"[56]/files*|*"/compare/feed..."*) exit 1 ;;',
      ],
    });
    expect(train('u4-12345-1a2b3c4d')).toBe('macos=skip');
    expect(train('d2-12345-12346-1a2b3c4d')).toBe('macos=run');
    expect(train('slot-4-pr-12346')).toBe('macos=skip');
  });

  test('a dispatch follows its open pull request\'s diff, and runs on the macos input or anything it cannot read', () => {
    expect(run({})).toBe('windows=skip');
    expect(run({}, { pr: pr('abc', 2), files: files(['docs/a.md', 'test/native-lock.test.ts']) })).toBe('windows=run');
    expect(run({}, { pr: pr('abc', 2), files: files(['docs/a.md', 'src/core/guarded-http.ts']) })).toBe('windows=run');
    expect(run({ FORCE: 'true' })).toBe('windows=run');
    expect(run({}, { pulls: 'echo ""' })).toBe('windows=run');
    expect(run({}, { pulls: 'exit 1' })).toBe('windows=run');
    expect(run({}, { pr: pr('moved') })).toBe('windows=run');
    expect(run({}, { pr: pr('abc', 2) })).toBe('windows=run');
    expect(run({}, { pr: pr('abc', 3000) })).toBe('windows=run');
    expect(run({}, { files: 'exit 1' })).toBe('windows=run');
    // A push between the head check and the end of the list: the second read of the pull request differs.
    expect(run({}, { pr: `if [ -e "$0.seen" ]; then ${pr('moved')}; else touch "$0.seen"; ${pr()}; fi` })).toBe('windows=run');
    // A stacked pull request (its base is not master) is scored against its own base, so its diff says nothing for master: run.
    expect(run({}, { pr: pr('abc', 1, 'rust-engine/main') })).toBe('windows=run');
    expect(run({}, { pr: pr('abc', 1, null) })).toBe('windows=run');
    // A base retargeted while the list was read: the second read differs.
    expect(run({}, { pr: `if [ -e "$0.seen" ]; then ${pr('abc', 1, 'rust-engine/main')}; else touch "$0.seen"; ${pr()}; fi` })).toBe('windows=run');
    // A file renamed out of a platform path is judged by its old path too.
    expect(run({}, { files: `printf '%s\\t%s\\n' docs/moved.md src/core/backup/archive.ts` })).toBe('windows=run');
    expect(run({}, { files: `printf '%s\\t%s\\n' docs/moved.md docs/old.md` })).toBe('windows=skip');
  });

  test('a dispatch that leaves win32-arm64 out prints GSTACK_SKIP under the exact name the pregate profile lists as skippable, and the profile names no macOS cell', () => {
    const profile = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { workflow: string; jobs: string[]; skippable?: { jobs: string[]; gate: string; scripts: string[]; dispatch?: boolean } }> }).run_profiles['native-locks.yml/native']!;
    const matrix = native.jobs.native!.strategy!.matrix as { bun: string[]; target: string[] };
    const leftOut = matrix.target.filter(t => t === 'win32-arm64');
    const leftOutJobs = leftOut.flatMap(t => matrix.bun.map(bun => `native-locks / ${t} / Bun ${bun}`));
    expect(profile.skippable).toMatchObject({ jobs: leftOutJobs, gate: 'macos-scope', dispatch: true });
    for (const job of leftOutJobs) expect(profile.jobs).toContain(job);
    expect(profile.jobs.filter(job => job.includes('darwin'))).toEqual([]);
    for (const file of profile.skippable!.scripts) expect(existsSync(join(root, file)), file).toBe(true);
    expect(exec({}).skips).toEqual(leftOutJobs.map(job => `GSTACK_SKIP ${job}`));
    // A dispatch that runs the cell prints none.
    expect(exec({}, { pr: pr('abc', 2), files: files(['test/native-lock.test.ts', 'docs/a.md']) }).skips).toEqual([]);
    expect(exec({ FORCE: 'true' }).skips).toEqual([]);
  });

  test('a dispatch skips only when every gate input gstack compares matches master; one that differs on either side runs the cells', () => {
    expect(gateInputs.sort()).toEqual(['.github/workflows/native-locks.yml', '.github/workflows/test.yml', '.gstack/pregate.json', 'scripts/ci-macos-scope.sh', 'scripts/ci-native-scope.sh']);
    expect(exec({}).skips).toHaveLength(1);
    for (const file of gateInputs) {
      // Master changed it after the branch point: the pull request's file list does not show it.
      git(upstream, 'checkout', '-q', '--detach', base);
      appendFileSync(join(upstream, file), '\n');
      git(upstream, 'commit', '-q', '-am', `master changes ${file}`);
      git(upstream, 'push', '-q', 'origin', '+HEAD:refs/heads/master');
      expect(exec({}), `master changed ${file}`).toEqual({ output: 'windows=run', skips: [] });
      git(upstream, 'push', '-q', 'origin', `+${base}:refs/heads/master`);
      // The head changed it, a file the scope script may let through (a doc the job's comments name).
      git(work, 'checkout', '-q', '--detach', base);
      appendFileSync(join(work, file), '\n');
      git(work, 'commit', '-q', '-am', `head changes ${file}`);
      expect(exec({}, { files: files([file]) }), `head changed ${file}`).toEqual({ output: 'windows=run', skips: [] });
      git(work, 'checkout', '-q', '--detach', base);
    }
    expect(exec({}).skips).toHaveLength(1);
    // Files outside that set (a release's package.json bump, another lane's CI scripts, the docs) never void the skip (GST-4399).
    for (const file of ['package.json', '.gstack/ship-policy.json', 'scripts/select-e2e.ts', 'scripts/ci-reuse.ts', 'docs/ci-event-parity.md']) {
      git(upstream, 'checkout', '-q', '--detach', base);
      mkdirSync(dirname(join(upstream, file)), { recursive: true });
      appendFileSync(join(upstream, file), 'changed on master\n');
      git(upstream, 'add', file);
      git(upstream, 'commit', '-q', '-m', `master changes ${file}`);
      git(upstream, 'push', '-q', 'origin', '+HEAD:refs/heads/master');
      const result = exec({});
      expect(result.output, `master changed ${file}`).toBe('windows=skip');
      expect(result.skips, `master changed ${file}`).toHaveLength(1);
      git(upstream, 'push', '-q', 'origin', `+${base}:refs/heads/master`);
    }
    // Master that cannot be fetched is never read as a match.
    git(work, 'remote', 'set-url', 'origin', join(fixture, 'missing.git'));
    try { expect(exec({})).toEqual({ output: 'windows=run', skips: [] }); }
    finally { git(work, 'remote', 'set-url', 'origin', join(fixture, 'origin.git')); }
  }, 60_000);

  test('a PR-less gbrain-train/* shadow dispatch diffs master...HEAD via compare API, skips other diffs, and fails closed on platform paths, errors, truncation, or non-train refs (GST-6963)', () => {
    const trainRef = 'gbrain-train/slot-2-pr-11493';
    const trainEnv = (overrides: Record<string, string> = {}) => ({
      REF_NAME: trainRef,
      GITHUB_REF: `refs/heads/${trainRef}`,
      GITHUB_SHA: base,
      ...overrides,
    });
    const comparePayload = (list: Array<{ filename: string; previous_filename?: string }>, extra: Record<string, unknown> = {}) => ({
      status: 'ahead',
      ahead_by: 1,
      behind_by: 0,
      files: list,
      ...extra,
    });
    const skips = ['GSTACK_SKIP native-locks / win32-arm64 / Bun 1.4.4'];
    const ran = { output: 'windows=run', skips: [] };

    // (a) PR-less gbrain-train/* touching no platform file resolves windows=skip and prints the GSTACK_SKIP line.
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }, { filename: 'src/core/search/hybrid.ts' }]) }))
      .toEqual({ output: 'windows=skip', skips });
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/new.md', previous_filename: 'docs/old.md' }], { status: 'diverged', behind_by: 3 }) }))
      .toEqual({ output: 'windows=skip', skips });
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload(Array.from({ length: 299 }, (_, i) => ({ filename: `docs/page-${i}.md` }))) }))
      .toEqual({ output: 'windows=skip', skips });
    // A shell check outside MACOS_PATHS skips it too.
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'scripts/check-trailing-newline.sh' }]) }))
      .toEqual({ output: 'windows=skip', skips });

    // (b) PR-less gbrain-train/* touching any platform file (direct, renamed out, forced, or gate-input drift) resolves windows=run.
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }, { filename: 'src/core/guarded-http.ts' }]) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/moved.md', previous_filename: 'src/core/backup/archive.ts' }]) })).toEqual(ran);
    expect(exec(trainEnv({ FORCE: 'true' }), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }]) })).toEqual(ran);
    git(upstream, 'checkout', '-q', '--detach', base);
    appendFileSync(join(upstream, 'scripts/ci-macos-scope.sh'), '\n');
    git(upstream, 'commit', '-q', '-am', 'master changes scope script');
    git(upstream, 'push', '-q', 'origin', '+HEAD:refs/heads/master');
    try {
      expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }]) })).toEqual(ran);
    } finally {
      git(upstream, 'push', '-q', 'origin', `+${base}:refs/heads/master`);
    }

    // (c) Compare API error, pulls API error, >=300-file truncation, empty/behind/identical compare, SHA mismatch, or 2+ open PRs fail closed to windows=run.
    expect(exec(trainEnv(), { pullsJson: [], compareCmd: 'exit 1' })).toEqual(ran);
    const skipCompare = comparePayload([{ filename: 'docs/a.md' }]);
    expect(exec(trainEnv(), { pulls: 'exit 1', compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload(Array.from({ length: 300 }, (_, i) => ({ filename: `docs/page-${i}.md` }))) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload(Array.from({ length: 301 }, (_, i) => ({ filename: `docs/page-${i}.md` }))) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([]) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }], { status: 'identical', ahead_by: 0 }) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }], { status: 'behind', ahead_by: 0 }) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: '' }]) })).toEqual(ran);
    expect(exec(trainEnv({ GITHUB_SHA: '0'.repeat(40) }), { pullsJson: [], compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv({ GITHUB_SHA: 'not-a-sha' }), { pullsJson: [], compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [{ number: 7 }, { number: 8 }], compare: skipCompare })).toEqual(ran);
    // An open PR on gbrain-train/* uses the PR path and never falls back to compare when the PR check fails closed.
    expect(exec(trainEnv(), { pullsJson: [{ number: 7 }], pr: pr(base, 1, 'rust-engine/main'), compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [{ number: 7 }], pr: pr(base, 1, 'master'), files: files(['docs/a.md']) }))
      .toEqual({ output: 'windows=skip', skips });

    // (d) Non-gbrain-train/* PR-less refs, tags, empty suffixes, mismatched GITHUB_REF, and query-unsafe names fail closed without calling compare.
    for (const bad of [
      { REF_NAME: 'branch', GITHUB_REF: 'refs/heads/branch' },
      { REF_NAME: 'master', GITHUB_REF: 'refs/heads/master' },
      { REF_NAME: 'gbrain-train', GITHUB_REF: 'refs/heads/gbrain-train' },
      { REF_NAME: 'gbrain-train/', GITHUB_REF: 'refs/heads/gbrain-train/' },
      { REF_NAME: 'gbrain-train-other', GITHUB_REF: 'refs/heads/gbrain-train-other' },
      { REF_NAME: 'foo/gbrain-train/slot-1', GITHUB_REF: 'refs/heads/foo/gbrain-train/slot-1' },
      { REF_NAME: trainRef, GITHUB_REF: `refs/tags/${trainRef}` },
      { REF_NAME: trainRef, GITHUB_REF: '' },
      { REF_NAME: trainRef, GITHUB_REF: 'refs/heads/gbrain-train/other' },
      { REF_NAME: 'gbrain-train/slot-1/', GITHUB_REF: 'refs/heads/gbrain-train/slot-1/' },
      { REF_NAME: 'gbrain-train//slot-1', GITHUB_REF: 'refs/heads/gbrain-train//slot-1' },
      { REF_NAME: 'gbrain-train/slot&state=closed', GITHUB_REF: 'refs/heads/gbrain-train/slot&state=closed' },
      { REF_NAME: 'gbrain-train/slot..escape', GITHUB_REF: 'refs/heads/gbrain-train/slot..escape' },
    ]) {
      expect(exec(trainEnv(bad), { pullsJson: [] }), JSON.stringify(bad)).toEqual(ran);
    }
  });

  test('a train is judged by the pull requests it adds, not by the ones in front, and by the whole diff when it cannot read one', () => {
    const train = (name: string, own: { changed?: number; base?: string; behind?: number; files?: string[] }) => {
      const ref = `gbrain-train/${name}`;
      const list = own.files ?? ['docs/a.md'];
      return exec({ REF_NAME: ref, GITHUB_REF: `refs/heads/${ref}`, GITHUB_SHA: base }, {
        pullsJson: [],
        // The whole train changes a platform file; only the pull request in front does.
        compare: { status: 'ahead', ahead_by: 9, behind_by: 0, files: [{ filename: 'src/core/persistence/page-edit.ts' }, { filename: 'docs/a.md' }] },
        extra: [
          `  *"/compare/feed...${base}?per_page=1"*) echo ${own.behind ?? 0} ;;`,
          `  *"/pulls/12345/files"*) ${files(list)} ;;`,
          `  *"/pulls/12345 "*) { ${pr('feed', own.changed ?? list.length, own.base ?? 'master')}; } | jq -r "$jq_filter" ;;`,
          '  *"/pulls/99999"*) exit 1 ;;',
        ],
      }).output;
    };
    expect(train('u4-12345-1a2b3c4d', {})).toBe('windows=skip');
    expect(train('u4-12345-1a2b3c4d', { files: ['docs/a.md', 'src/core/guarded-http.ts'] })).toBe('windows=run');
    // Its head isn't in this commit, it goes to another base, its list is short, or one of two can't be read.
    expect(train('u4-12345-1a2b3c4d', { behind: 1 })).toBe('windows=run');
    expect(train('u4-12345-1a2b3c4d', { base: 'feature' })).toBe('windows=run');
    expect(train('u4-12345-1a2b3c4d', { changed: 2 })).toBe('windows=run');
    expect(train('u4-12345-99999-1a2b3c4d', {})).toBe('windows=run');
    expect(train('slot-4-pr-12345', {})).toBe('windows=run');
  });
});

describe('advisory native cells (GST-3494)', () => {
  const advisory = (job: Job, matrix: Record<string, string>, event_name = 'workflow_dispatch') => {
    const value = job['continue-on-error'];
    return typeof value === 'string' ? evaluate(value, { event_name }, matrix) === true : value === true;
  };

  test('a darwin cell\'s failure fails native-locks on the nightly, which opens an issue, and on no other event', () => {
    const targets = cells(native.jobs.native!, { event_name: 'schedule' }).map(c => c.target!);
    expect(targets.filter(t => t.startsWith('darwin'))).toEqual(['darwin-arm64', 'darwin-x64']);
    for (const target of targets) {
      expect(advisory(native.jobs.native!, { target, bun: '1.4.4' })).toBe(target.startsWith('darwin-'));
      expect(advisory(native.jobs.native!, { target, bun: '1.4.4' }, 'schedule')).toBe(false);
    }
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

  test('runs for every file the macos-scope job reads: a skip it prints is one the native pregate profile can accept', () => {
    const profile = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { skippable: { scripts: string[] } }> }).run_profiles['native-locks.yml/native']!;
    const checkout = ((test_.jobs['macos-scope']!.steps as Array<{ id?: string; with?: { 'sparse-checkout'?: string } }>).find(step => step.id === 'checkout')!.with!['sparse-checkout'] ?? '').split('\n').map(line => line.trim()).filter(Boolean);
    expect(checkout).toEqual(['scripts/ci-native-scope.sh', 'scripts/ci-macos-scope.sh']);
    for (const file of checkout) expect(profile.skippable.scripts, file).toContain(file);
    expect([...profile.skippable.scripts, '.gstack/pregate.json'].filter(file => scope([file]) !== 'run')).toEqual([]);
  });

  test('skips a diff that cannot change platform behavior', () => {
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
    const subjects = new Set<string>([...run, 'bunfig.toml', 'src/core/self-upgrade.ts']);
    const isFile = (path: string) => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
    /** The repository files `file` names: quoted paths, and `join(import.meta.dir, 'helpers', 'x.ts')` spawn targets. */
    const named = (file: string) => {
      const text = readFileSync(join(root, file), 'utf8');
      const quoted = [...text.matchAll(/['"`]((?:\.{1,2}\/|src\/|test\/|scripts\/)[\w./-]+)['"`]/g)].map(match => match[1]!.startsWith('.') ? posix.normalize(posix.join(posix.dirname(file), match[1]!)) : match[1]!)
        .map(path => [path, `${path}.ts`].find(isFile));
      const joined = [...text.matchAll(/join\(import\.meta\.dir, ((?:'[\w.-]+'(?:, )?)+)\)/g)].map(match => posix.normalize(posix.join(posix.dirname(file), ...match[1]!.split(', ').map(part => part.slice(1, -1))))).filter(isFile);
      return [...quoted, ...joined].filter((path): path is string => !!path);
    };
    // Every file the cells run names; then bunfig.toml's preloads and each helper reached, helper to helper, with the source
    // they import (a helper's comments may name other suites, which do not run here).
    const roots = run.filter(file => file.endsWith('.ts'));
    const queue = [...roots, 'bunfig.toml'];
    for (const seen = new Set<string>(); queue.length;) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const path of named(file)) {
        if (!roots.includes(file) && !/^(src|test\/helpers)\//.test(path)) continue;
        subjects.add(path);
        if (path.startsWith('test/helpers/') && path.endsWith('.ts')) queue.push(path);
      }
    }
    expect(subjects).toContain('test/helpers/end-pool-bounded-probe.ts');
    expect(subjects).toContain('test/helpers/operator-env-policy.ts');
    expect([...subjects].filter(path => scope([path]) !== 'run')).toEqual([]);
  });

  test('skips a test helper that no macOS suite reaches (GST-4399): the blanket test/helpers/ rule ran the cells for most dispatches', () => {
    expect(scope(['test/helpers/shadow-follow-scenarios.ts'])).toBe('skip');
    expect(scope(['test/helpers/tx-sibling-savepoint.ts', 'test/helpers/seed-evidence.ts'])).toBe('skip');
    expect(scope(['test/helpers/with-env.ts'])).toBe('run');
    expect(scope(['test/helpers/git-hermetic-preload.ts'])).toBe('run');
  });

  test('an empty list runs, and an early match in a long list still runs', () => {
    expect(scope([])).toBe('run');
    expect(scope(['install.sh', ...Array.from({ length: 5000 }, (_, i) => `docs/page-${i}.md`)])).toBe('run');
  });
});

