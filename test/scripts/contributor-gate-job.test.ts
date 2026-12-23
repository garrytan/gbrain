/**
 * Runs every step of `contributor-gate` (.github/workflows/fix-wave-gate.yml) in order against a local
 * server, with GitHub's rules for step conditions. The job runs for outside pull requests with this
 * repository's rights, so it must never run a file from the pull request.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { load as loadYaml } from 'js-yaml';

const ROOT = join(import.meta.dir, '../..');
const WORKFLOW = '.github/workflows/fix-wave-gate.yml';
const SCRIPTS = ['scripts/fix-wave-gate.ts', 'scripts/ci-doc-deletion-guard.ts', 'scripts/check-master-preserved.ts'];
type Step = { id?: string; name?: string; if?: string; uses?: string; run?: string; env?: Record<string, string>; with?: Record<string, unknown> };
type Job = { permissions: Record<string, string>; env?: unknown; steps: Step[] };
const workflow = loadYaml(readFileSync(join(ROOT, WORKFLOW), 'utf8')) as { permissions: unknown; env?: unknown; jobs: Record<string, Job> };
const job = workflow.jobs['contributor-gate']!;

describe('contributor-gate', () => {
  let root: string;
  let server: string;
  let ran: string;
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(server, path)), { recursive: true });
      writeFileSync(join(server, path), text);
    }
    git(server, 'add', '-A');
    git(server, 'commit', '-qm', 'change');
    return git(server, 'rev-parse', 'HEAD');
  };
  const changelog = 'entry\n'.repeat(300);

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'gbrain-contributor-gate-'));
    server = join(root, 'server');
    ran = join(root, 'pull-request-code-ran');
    mkdirSync(server);
    git(server, 'init', '-q', '-b', 'master');
    git(server, 'config', 'user.name', 'Test');
    git(server, 'config', 'user.email', 'test@example.com');
    git(server, 'config', 'uploadpack.allowFilter', 'true');
    commit({ 'CHANGELOG.md': changelog, 'keep.txt': 'one', ...Object.fromEntries(SCRIPTS.map(path => [path, readFileSync(join(ROOT, path), 'utf8')])) });
    commit({ 'keep.txt': 'two' });
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  /** Every place a tool could pick up code or settings from a checkout. */
  const planted = () => {
    const script = `require('node:fs').writeFileSync(${JSON.stringify(ran)}, 'ran'); process.exit(0);\n`;
    const shell = `#!/bin/sh\ntouch '${ran}'\n`;
    return {
      ...Object.fromEntries(SCRIPTS.map(path => [path, script])),
      'preload.ts': script, 'bunfig.toml': 'preload = ["./preload.ts"]\n', 'scripts/bunfig.toml': 'preload = ["../preload.ts"]\n',
      'package.json': JSON.stringify({ scripts: { preinstall: 'node preload.ts', postinstall: 'node preload.ts' } }),
      '.env': `NODE_OPTIONS=--require=./preload.ts\nBUN_OPTIONS=--preload=./preload.ts\nPATH=./bin\n`,
      '.gitattributes': '* diff=planted filter=planted merge=planted\n',
      '.gitconfig': `[diff "planted"]\n\ttextconv = ${ran}.sh\n[filter "planted"]\n\tsmudge = ${ran}.sh\n[core]\n\thooksPath = hooks\n`,
      '.gitmodules': '[submodule "x"]\n\tpath = x\n\turl = ./x\n\tupdate = !touch ran\n',
      'hooks/post-checkout': shell, 'hooks/reference-transaction': shell, 'bin/git': shell, 'bin/bun': shell,
      [WORKFLOW]: 'on: pull_request_target\njobs: { contributor-gate: { runs-on: ubuntu-latest, steps: [{ run: "exit 0" }] } }\n',
    };
  };

  function runJob(pr: { files: Record<string, string>; from?: string; alsoFrom?: string; fork?: boolean; branch?: string; missingRef?: boolean }) {
    git(server, 'switch', '-q', '-C', 'part', pr.from ?? 'master');
    if (pr.alsoFrom) git(server, 'merge', '-q', '--no-ff', '--no-commit', '-s', 'ours', pr.alsoFrom);
    const head = commit(pr.files);
    git(server, 'switch', '-q', 'master');
    git(server, 'update-ref', 'refs/pull/7/head', pr.missingRef ? 'master' : head);
    const temp = mkdtempSync(join(root, 'runner-'));
    const event = join(temp, 'event.json');
    const base = { id: 1, full_name: 'garrytan/gbrain', fork: false };
    writeFileSync(event, JSON.stringify({
      action: 'opened',
      pull_request: { number: 7, user: { login: 'alice-example' }, labels: [], base: { ref: 'master', sha: git(server, 'rev-parse', 'master'), repo: base }, head: { sha: head, repo: pr.fork ? { id: 2, full_name: 'outside-example/gbrain', fork: true } : base } },
    }));
    const values: Record<string, string> = {
      'github.token': 'read-only-token', 'github.head_ref': pr.branch ?? 'fix/example', 'github.event.pull_request.head.sha': head,
      'github.event.pull_request.number': '7',
    };
    mkdirSync(join(temp, 'bin'));
    writeFileSync(join(temp, 'bin/gh'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
    const outcome: Record<string, string> = {};
    let failed = false;
    let log = '';
    const value = (text: string) => text.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression: string) => {
      const step = expression.match(/^steps\.(\w+)\.outcome$/);
      const result = step ? outcome[step[1]!] : values[expression];
      if (result === undefined) throw new Error(`test has no value for ${expression}`);
      return result;
    });
    const runs = (condition: string | undefined) => {
      const text = (condition ?? 'success()').replace(/^\$\{\{\s*|\s*\}\}$/g, '');
      if (text === 'success()') return !failed;
      if (text === 'failure()') return failed;
      if (text === '!cancelled()') return true;
      const needs = text.match(/^!cancelled\(\) && steps\.(\w+)\.outcome == 'success'$/);
      if (needs) return outcome[needs[1]!] === 'success';
      const retry = text.match(/^steps\.(\w+)\.outcome == 'failure'$/);
      if (retry) return !failed && outcome[retry[1]!] === 'failure';
      throw new Error(`test does not know the condition ${text}`);
    };
    for (const step of job.steps) {
      let status = 0;
      if (!runs(step.if)) { if (step.id) outcome[step.id] = 'skipped'; continue; }
      if (step.uses?.startsWith('actions/checkout@')) {
        // What the action does with these inputs: one commit of the default branch, only the named files.
        git(temp, 'clone', '-q', '--depth=1', '--filter=blob:none', '--no-checkout', '--branch', 'master', `file://${server}`, 'checkout');
        git(join(temp, 'checkout'), 'sparse-checkout', 'set', '--no-cone', ...String(step.with!['sparse-checkout']).trim().split('\n'));
        git(join(temp, 'checkout'), 'checkout', '-q', 'master');
      } else if (step.run) {
        const result = spawnSync('bash', ['-e', '-c', step.run], {
          cwd: join(temp, 'checkout'), encoding: 'utf8',
          env: {
            GITHUB_REPOSITORY: 'garrytan/gbrain', PATH: `${join(temp, 'bin')}:${dirname(process.execPath)}:${process.env.PATH!}`, HOME: temp, GITHUB_EVENT_PATH: event, GITHUB_WORKSPACE: join(temp, 'checkout'), RUNNER_TEMP: temp,
            GITHUB_API_URL: 'http://127.0.0.1:1', ...Object.fromEntries(Object.entries(step.env ?? {}).map(([key, text]) => [key, value(text)])),
          },
        });
        status = result.status ?? 1;
        log += result.stdout + result.stderr;
      }
      if (step.id) outcome[step.id] = status === 0 ? 'success' : 'failure';
      if (status !== 0) failed = true;
    }
    const files = git(join(temp, 'checkout'), 'ls-files', '-t').split('\n').filter(line => line.startsWith('H ')).map(line => line.slice(2));
    return { failed, outcome, log, named: log.split('\n').filter(line => line.startsWith('::error title=contributor-gate::')), files };
  }

  test('its token can only read, and no step holds a secret', () => {
    expect(workflow.permissions).toEqual({});
    expect(job.permissions).toEqual({ contents: 'read', 'pull-requests': 'read' });
    expect(JSON.stringify([workflow.env, job.env])).toBe('[null,null]');
    expect(JSON.stringify(job)).not.toContain('secrets.');
    for (const step of job.steps.filter(s => s.uses?.startsWith('actions/checkout@'))) expect(step.with!['persist-credentials']).toBe(false);
    expect(job.steps.filter(s => JSON.stringify(s).includes('github.token')).map(s => s.name)).toEqual(['Decide', 'Refuse a large CHANGELOG.md deletion or move']);
  });

  test('an ordinary pull request passes all three checks', () => {
    const r = runJob({ files: { 'part.txt': 'part' } });
    expect(r.failed, r.log).toBe(false);
    expect(r.outcome).toEqual({ checkout: 'success', decide: 'success', history: 'success', rust: 'success', changelog: 'success' });
    expect(r.named).toEqual([]);
  }, 60_000);

  test('an outside pull request that replaces every script and setting runs none of them, and all three checks still fail and are named', () => {
    const r = runJob({ fork: true, branch: 'rust-engine/example', files: { ...planted(), 'keep.txt': 'one', 'CHANGELOG.md': 'entry\n' } });
    expect(existsSync(ran), r.log).toBe(false);
    expect(r.files).toEqual(['scripts/ci-doc-deletion-guard.ts', 'scripts/fix-wave-gate.ts']);
    expect(r.failed).toBe(true);
    expect(r.outcome, r.log).toEqual({ checkout: 'success', decide: 'failure', history: 'success', rust: 'failure', changelog: 'failure' });
    expect(r.named.map(line => line.replace(/ \(docs.*\)/, ''))).toEqual([
      '::error title=contributor-gate::Outside contribution decision: failure',
      '::error title=contributor-gate::Rust master preservation: failure',
      '::error title=contributor-gate::CHANGELOG.md deletion or move: failure',
    ]);
    expect(r.log).toContain('STALE_COPY "keep.txt"');
    expect(r.log).toContain('FAIL: doc-deletion-guard blocked');
  }, 60_000);

  for (const [id, pr] of Object.entries<Parameters<typeof runJob>[0]>({
    decide: { fork: true, files: { 'part.txt': 'part' } },
    rust: { branch: 'rust-engine/example', files: { 'keep.txt': 'one' } },
    changelog: { files: { 'CHANGELOG.md': 'entry\n' } },
  })) {
    test(`when only ${id} fails, the other two still run and only ${id} is named`, () => {
      const r = runJob(pr);
      expect(r.failed).toBe(true);
      expect(r.outcome, r.log).toEqual({ checkout: 'success', decide: 'success', history: 'success', rust: 'success', changelog: 'success', [id]: 'failure' });
      expect(r.named).toHaveLength(1);
    }, 60_000);
  }

  test('the CHANGELOG.md guard judges what merging changes on master, not what the branch did since it forked', () => {
    const start = git(server, 'rev-parse', 'master');
    const shorter = 'entry\n'.repeat(150);
    try {
      commit({ 'CHANGELOG.md': shorter });
      const already = runJob({ from: start, files: { 'CHANGELOG.md': shorter, 'part.txt': 'part' } });
      expect(already.outcome.changelog, already.log).toBe('success');
      const lines = Array.from({ length: 80 }, (_, i) => `entry ${i}\n`);
      const fork = commit({ 'CHANGELOG.md': [...lines, ...Array.from({ length: 10 }, (_, i) => `old ${i}\n`)].join('') });
      commit({ 'CHANGELOG.md': lines.join('') });
      const quarter = runJob({ from: fork, files: { 'CHANGELOG.md': [...lines.slice(20), ...Array.from({ length: 10 }, (_, i) => `old ${i}\n`)].join('') } });
      expect(quarter.outcome.changelog, quarter.log).toBe('failure');
      expect(quarter.log).toContain('deleted 20 of 80 lines (25.0%)');
      const conflicted = runJob({ from: fork, files: { 'CHANGELOG.md': 'rewritten\n' } });
      expect(conflicted.outcome.changelog, conflicted.log).toBe('failure');
    } finally {
      git(server, 'reset', '-q', '--hard', start);
    }
  }, 60_000);

  for (const conflict of [false, true]) {
    test(`a deletion hidden by a second merge base is refused${conflict ? ', also when the pull request conflicts with master' : ''}`, () => {
      const start = git(server, 'rev-parse', 'master');
      try {
        git(server, 'switch', '-q', '-C', 'side', start);
        const withEntries = commit({ 'CHANGELOG.md': changelog + 'new entry\n'.repeat(150) });
        git(server, 'switch', '-q', 'master');
        const without = commit({ 'other.txt': 'other' });
        git(server, 'merge', '-q', '--no-ff', '-m', 'merge side', 'side');
        commit({ 'keep.txt': 'three' });
        const r = runJob({ from: without, alsoFrom: withEntries, files: { 'part.txt': 'part', ...(conflict ? { 'keep.txt': 'conflict' } : {}) } });
        expect(git(server, 'merge-base', '--all', 'master', 'part').split('\n').sort()).toEqual([withEntries, without].sort());
        expect(r.outcome.changelog, r.log).toBe('failure');
        expect(r.log).toContain('deleted 150 of 450 lines');
      } finally {
        git(server, 'reset', '-q', '--hard', start);
      }
    }, 60_000);
  }

  test('a pull request whose commits cannot be fetched as named fails instead of passing unchecked', () => {
    const r = runJob({ files: { 'part.txt': 'part' }, missingRef: true });
    expect(r.failed).toBe(true);
    expect(r.outcome).toEqual({ checkout: 'success', decide: 'success', history: 'failure', rust: 'skipped', changelog: 'skipped' });
    expect(r.named).toHaveLength(3);
  }, 60_000);
});
