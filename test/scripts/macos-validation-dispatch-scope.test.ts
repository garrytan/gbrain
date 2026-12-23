/**
 * macos-validation.yml on a dispatch (GST-3002): both macOS jobs wait on GitHub's five shared macOS runners, so a
 * dispatch runs the macos-26 job only when its pull request's diff can change macOS behavior (scripts/ci-macos-scope.sh)
 * or the macos input is set, and the typecheck only with that input; the nightly schedule and a pull request labelled
 * macos-validation always run both. The typecheck also runs on every release pull request and release commit. A skipped
 * macOS 26 validation is printed as GSTACK_SKIP under the exact name .gstack/pregate.json's profile lists as
 * skippable. Evaluates the jobs' own if expressions and runs the gate step against a fake gh in a git fixture.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { runInNewContext } from 'node:vm';
import { load as loadYaml } from 'js-yaml';

type Job = { name?: string; if?: string; needs?: string | string[]; steps?: Array<{ id?: string; run?: string }> };
const root = join(import.meta.dir, '../..');
const WORKFLOW = '.github/workflows/macos-validation.yml';
const workflow = loadYaml(readFileSync(join(root, WORKFLOW), 'utf8')) as { on: { push: unknown; workflow_dispatch: { inputs: Record<string, { type: string; default: unknown }> } }; jobs: Record<string, Job> };
const profile = (JSON.parse(readFileSync(join(root, '.gstack/pregate.json'), 'utf8')) as { run_profiles: Record<string, { workflow: string; jobs: string[]; skippable: { jobs: string[]; gate: string; scripts: string[]; dispatch: boolean } }> }).run_profiles['macos-validation.yml/macos-26']!;

/** Whether the job starts for this event: its if, with the gate's output ('' when the gate was skipped or failed). */
function starts(job: Job, e: { event_name: string; labels?: string[]; macos?: string; input?: boolean; head_ref?: string; fork?: boolean }): boolean {
  const expression = job.if!.trim().replace(/^\$\{\{\s*/, '').replace(/\s*\}\}$/, '');
  const ctx = {
    cancelled: () => false,
    contains: (list: string[], item: string) => list.includes(item),
    startsWith: (value: string, prefix: string) => value.startsWith(prefix),
    inputs: { macos: e.input ?? false },
    github: {
      event_name: e.event_name, repository: 'garrytan/gbrain', head_ref: e.head_ref ?? '',
      event: { pull_request: { labels: { '*': { name: e.labels ?? [] } }, head: { repo: { full_name: e.fork ? 'alice-example/gbrain' : 'garrytan/gbrain' } } } },
    },
    needs: { changes: { outputs: { macos: e.macos ?? '' } } },
  };
  return runInNewContext(expression.replace(/labels\.\*\.name/g, "labels['*'].name"), ctx, { timeout: 100 }) as boolean;
}

describe('macos-validation.yml: which events start the macOS jobs', () => {
  const validation = workflow.jobs['macos-26']!;
  const typecheck = workflow.jobs.typecheck!;

  test('the validation job waits on the dispatch gate; the typecheck does not', () => {
    expect(validation.needs).toBe('changes');
    expect(typecheck.needs).toBeUndefined();
    expect(workflow.jobs.changes!.if).toBe("github.event_name == 'workflow_dispatch'");
    expect(workflow.on.workflow_dispatch.inputs.macos).toMatchObject({ type: 'boolean', default: false });
  });

  test('both jobs run on the nightly and a labelled pull request, and neither on an unlabelled one', () => {
    for (const job of [validation, typecheck]) {
      expect(starts(job, { event_name: 'schedule' })).toBe(true);
      expect(starts(job, { event_name: 'pull_request', labels: ['macos-validation'] })).toBe(true);
      expect(starts(job, { event_name: 'pull_request', labels: ['full-ci'], head_ref: 'fix/a' })).toBe(false);
    }
  });

  test('a dispatch runs the validation job when the gate selects it or could not judge, and the typecheck only when asked', () => {
    for (const macos of ['run', '']) expect(starts(validation, { event_name: 'workflow_dispatch', macos })).toBe(true);
    expect(starts(validation, { event_name: 'workflow_dispatch', macos: 'skip' })).toBe(false);
    for (const macos of ['run', '', 'skip']) expect(starts(typecheck, { event_name: 'workflow_dispatch', macos })).toBe(false);
    expect(starts(typecheck, { event_name: 'workflow_dispatch', input: true })).toBe(true);
  });

  test('every release pull request and release commit runs the typecheck, which publishing waits for, and not the validation job', () => {
    expect(workflow.on.push).toEqual({ branches: ['master'], paths: ['VERSION'] });
    expect(starts(typecheck, { event_name: 'push' })).toBe(true);
    expect(starts(validation, { event_name: 'push' })).toBe(false);
    expect(starts(typecheck, { event_name: 'pull_request', head_ref: 'release/v0.60.900.0' })).toBe(true);
    expect(starts(typecheck, { event_name: 'pull_request', head_ref: 'release/v0.60.900.0', fork: true })).toBe(false);
    expect(starts(validation, { event_name: 'pull_request', head_ref: 'release/v0.60.900.0' })).toBe(false);
  });

  test('the pregate profile lists the skipped job by its exact name, gated by this workflow\'s changes job, with every gate input', () => {
    expect(profile.workflow).toBe('macos-validation.yml');
    expect(profile.skippable).toEqual({ jobs: [workflow.jobs['macos-26']!.name!], gate: 'changes', scripts: [WORKFLOW, 'scripts/ci-macos-scope.sh', 'scripts/ci-native-scope.sh'], dispatch: true });
    for (const job of profile.skippable.jobs) expect(profile.jobs).toContain(job);
    // A change to any gate input is itself macOS-relevant, so it never decides its own skip.
    for (const file of [...profile.skippable.scripts, '.gstack/pregate.json']) {
      expect(spawnSync('bash', [join(root, 'scripts/ci-macos-scope.sh')], { input: `${file}\n`, encoding: 'utf8' }).stdout.trim(), file).toBe('run');
    }
  });

  test('the gate runs the jobs for every file they run: each script and test their steps name, what verify and the device-identity tests run, and the harness\'s imports', () => {
    expect(workflow.jobs.changes!.steps!.find(s => s.id === 'macos')!.run).toContain('bash scripts/ci-macos-scope.sh --validation');
    const steps = ['macos-26', 'typecheck'].flatMap(name => workflow.jobs[name]!.steps!.map(s => s.run ?? '')).join('\n');
    const named = [...new Set(steps.match(/(?:test|scripts)\/[\w./-]+\.(?:ts|sh)/g) ?? [])];
    expect(named).toContain('test/persistence-physical-root-device.test.ts');
    expect(named).toContain('scripts/pglite-checkpoint-harness/supervisor.ts');
    expect(named).toContain('scripts/ci-typecheck.sh');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const verify = ['verify', 'check:bash32'].flatMap(s => pkg.scripts[s]!.match(/scripts\/[\w./-]+\.(?:ts|sh)/g) ?? []);
    const imports = [...named.filter(f => f.endsWith('.ts')), 'scripts/pglite-checkpoint-harness/worker.ts'].flatMap(f =>
      [...readFileSync(join(root, f), 'utf8').matchAll(/from '(\.{1,2}\/[^']+\.ts)'/g)].map(m => join(dirname(f), m[1]!)));
    const scope = (file: string) => spawnSync('bash', [join(root, 'scripts/ci-macos-scope.sh'), '--validation'], { input: `${file}\n`, encoding: 'utf8' }).stdout.trim();
    for (const file of [...named, ...verify, ...imports, 'scripts/check-bash32.sh', 'bun.lock']) expect(scope(file), file).toBe('run');
    expect(scope('src/core/search/hybrid.ts')).toBe('skip');
  });
});

describe('macos-validation.yml: the dispatch gate step', () => {
  const step = workflow.jobs.changes!.steps!.find(s => s.id === 'macos')!;
  const fixture = mkdtempSync(join(tmpdir(), 'gbrain-macos-validation-gate-'));
  afterAll(() => rmSync(fixture, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => {
    const r = spawnSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  const work = join(fixture, 'work');
  for (const file of profile.skippable.scripts) { mkdirSync(dirname(join(work, file)), { recursive: true }); copyFileSync(join(root, file), join(work, file)); }
  git(work, 'init', '-q', '-b', 'master');
  git(work, 'add', '.');
  git(work, 'commit', '-q', '-m', 'base');
  git(fixture, 'clone', '-q', '--bare', work, 'origin.git');
  git(work, 'remote', 'add', 'origin', join(fixture, 'origin.git'));
  const base = git(work, 'rev-parse', 'HEAD');
  const files = (list: string[]) => `printf '%s\\t\\n' ${list.map(f => `'${f}'`).join(' ')}`;
  const pr = (changed: number, head = 'abc', base = 'master') => `echo '${JSON.stringify({ head: { sha: head }, changed_files: changed, base: { ref: base } })}'`;

  const exec = (env: Record<string, string>, gh: { pulls?: string; pullsJson?: unknown; pr?: string; files?: string; compare?: unknown; compareCmd?: string } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-macos-validation-gh-'));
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
        `  *"/pulls?head="*) ${pullsHandler} ;;`,
        `  *"/pulls/7/files"*) ${gh.files ?? files(['docs/a.md'])} ;;`,
        `  *"/pulls/7 "*|*"/pulls/7") { ${gh.pr ?? pr(1)}; } | jq -r "$jq_filter" ;;`,
        ...compareCases,
        '  *) echo "unexpected gh $*" >&2; exit 9 ;;',
        'esac',
      ].join('\n'));
      chmodSync(join(dir, 'gh'), 0o755);
      const output = join(dir, 'out');
      writeFileSync(output, '');
      const r = spawnSync('bash', ['-c', step.run!], { cwd: work, encoding: 'utf8',
        env: { PATH: `${dir}:${process.env.PATH}`, HOME: process.env.HOME ?? dir, REPO: 'example/repo', OWNER: 'example', REF_NAME: 'branch', GITHUB_SHA: 'abc', GITHUB_OUTPUT: output, FORCE: '', ...env } });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toContain('unexpected gh');
      return { output: readFileSync(output, 'utf8').trim(), skips: r.stdout.split('\n').filter(line => line.startsWith('GSTACK_SKIP ')) };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  test('a pull request whose diff cannot change macOS behavior skips, printing GSTACK_SKIP for the profile\'s job', () => {
    expect(exec({})).toEqual({ output: 'macos=skip', skips: profile.skippable.jobs.map(job => `GSTACK_SKIP ${job}`) });
  });

  test('a macOS-relevant diff, the macos input, and every case the gate cannot judge run the jobs and print no skip', () => {
    const ran = { output: 'macos=run', skips: [] };
    expect(exec({}, { pr: pr(2), files: files(['docs/a.md', 'src/core/backup/archive.ts']) })).toEqual(ran);
    expect(exec({ FORCE: 'true' })).toEqual(ran);
    expect(exec({}, { pulls: 'echo' })).toEqual(ran); // no single open pull request
    expect(exec({}, { pr: pr(1, 'moved') })).toEqual(ran); // the head moved after the dispatch
    expect(exec({}, { pr: pr(1, 'abc', 'rust-engine/main') })).toEqual(ran); // another base
    expect(exec({}, { pr: pr(2) })).toEqual(ran); // the file list is short of changed_files
    expect(exec({}, { files: 'exit 1' })).toEqual(ran); // an unreadable file list
  });

  test('a gate input whose branch copy differs from master\'s runs the jobs', () => {
    for (const file of profile.skippable.scripts) {
      appendFileSync(join(work, file), '\n');
      git(work, 'commit', '-q', '-am', `branch edits ${file}`);
      expect(exec({}), file).toEqual({ output: 'macos=run', skips: [] });
      git(work, 'reset', '-q', '--hard', 'HEAD~1');
    }
    expect(exec({}).output).toBe('macos=skip');
  });

  test('a PR-less gbrain-train/* shadow dispatch diffs master...HEAD via compare API with --validation, and fails closed on macOS/validation paths, errors, truncation, or non-train refs (GST-6963)', () => {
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
    const skipped = { output: 'macos=skip', skips: profile.skippable.jobs.map(job => `GSTACK_SKIP ${job}`) };
    const ran = { output: 'macos=run', skips: [] };

    // (a) PR-less gbrain-train/* touching only non-macOS, non-validation files resolves macos=skip and prints GSTACK_SKIP.
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }, { filename: 'src/core/search/hybrid.ts' }]) })).toEqual(skipped);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/new.md', previous_filename: 'docs/old.md' }], { status: 'diverged', behind_by: 2 }) })).toEqual(skipped);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload(Array.from({ length: 299 }, (_, i) => ({ filename: `docs/page-${i}.md` }))) })).toEqual(skipped);

    // (b) PR-less gbrain-train/* touching a macOS or --validation path (including .sh bash 3.2 scripts or renames) or forced resolves macos=run.
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }, { filename: 'src/core/backup/archive.ts' }]) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'scripts/check-trailing-newline.sh' }]) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/moved.md', previous_filename: 'scripts/check-trailing-newline.sh' }]) })).toEqual(ran);
    expect(exec(trainEnv({ FORCE: 'true' }), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }]) })).toEqual(ran);
    // Gate-input drift on a PR-less shadow branch also fails closed to macos=run.
    appendFileSync(join(work, 'scripts/ci-macos-scope.sh'), '\n');
    git(work, 'commit', '-q', '-am', 'shadow branch edits scope script');
    const driftedSha = git(work, 'rev-parse', 'HEAD');
    try {
      expect(exec(trainEnv({ GITHUB_SHA: driftedSha }), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }]) })).toEqual(ran);
    } finally {
      git(work, 'reset', '-q', '--hard', 'HEAD~1');
    }

    // (c) Compare API failure, pulls failure, >=300-file truncation, empty/behind/identical compare, SHA mismatch, or 2+ open PRs fail closed.
    expect(exec(trainEnv(), { pullsJson: [], compareCmd: 'exit 1' })).toEqual(ran);
    const skipCompare = comparePayload([{ filename: 'docs/a.md' }]);
    expect(exec(trainEnv(), { pulls: 'exit 1', compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload(Array.from({ length: 300 }, (_, i) => ({ filename: `docs/page-${i}.md` }))) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload(Array.from({ length: 301 }, (_, i) => ({ filename: `docs/page-${i}.md` }))) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([]) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }], { status: 'identical', ahead_by: 0 }) })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [], compare: comparePayload([{ filename: 'docs/a.md' }], { status: 'behind', ahead_by: 0 }) })).toEqual(ran);
    expect(exec(trainEnv({ GITHUB_SHA: '0'.repeat(40) }), { pullsJson: [], compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [{ number: 7 }, { number: 8 }], compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [{ number: 7 }], pr: pr(1, base, 'rust-engine/main'), compare: skipCompare })).toEqual(ran);
    expect(exec(trainEnv(), { pullsJson: [{ number: 7 }], pr: pr(1, base, 'master'), files: files(['docs/a.md']) })).toEqual(skipped);

    // (d) Non-gbrain-train/* PR-less refs, tags, empty suffixes, mismatched GITHUB_REF, and query-unsafe names fail closed without calling compare.
    for (const bad of [
      { REF_NAME: 'branch', GITHUB_REF: 'refs/heads/branch' },
      { REF_NAME: 'master', GITHUB_REF: 'refs/heads/master' },
      { REF_NAME: 'gbrain-train', GITHUB_REF: 'refs/heads/gbrain-train' },
      { REF_NAME: 'gbrain-train/', GITHUB_REF: 'refs/heads/gbrain-train/' },
      { REF_NAME: 'gbrain-train-other', GITHUB_REF: 'refs/heads/gbrain-train-other' },
      { REF_NAME: trainRef, GITHUB_REF: `refs/tags/${trainRef}` },
      { REF_NAME: trainRef, GITHUB_REF: '' },
      { REF_NAME: 'gbrain-train/slot-1/', GITHUB_REF: 'refs/heads/gbrain-train/slot-1/' },
      { REF_NAME: 'gbrain-train//slot-1', GITHUB_REF: 'refs/heads/gbrain-train//slot-1' },
      { REF_NAME: 'gbrain-train/slot&state=closed', GITHUB_REF: 'refs/heads/gbrain-train/slot&state=closed' },
      { REF_NAME: 'gbrain-train/slot..escape', GITHUB_REF: 'refs/heads/gbrain-train/slot..escape' },
    ]) {
      expect(exec(trainEnv(bad), { pullsJson: [] }), JSON.stringify(bad)).toEqual(ran);
    }
  });
});
