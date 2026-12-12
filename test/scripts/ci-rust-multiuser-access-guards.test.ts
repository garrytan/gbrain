/**
 * The access-guard lane of the multi-user trunk (scripts/ci-rust-multiuser-access-guards.sh, run by the
 * access-guards job of .github/workflows/rust-multiuser-selfcheck.yml). The access-guard units pin who may read
 * what on a multi-user Rust brain; before this lane they ran only in a local pre-push gate. The lane must run every
 * listed file even after one fails, and go red on a failed file, a listed file that does not exist and an empty
 * list. The workflow must run it on every push to the multi-user trunk, on the committed list, with the addon
 * required.
 *
 * The script is driven with a fake runner: each fixture file holds its exit code on the first line and the output to
 * print after it, so a case seeds a failure without running the units.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';

const ROOT = join(import.meta.dir, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'ci-rust-multiuser-access-guards.sh');
const LIST = 'scripts/multiuser-access-guard-units.txt';
const WORKFLOW = join(ROOT, '.github', 'workflows', 'rust-multiuser-selfcheck.yml');
let dir: string;
let runner: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-access-guard-lane-'));
  runner = join(dir, 'runner.sh');
  writeFileSync(runner, '#!/usr/bin/env bash\ncode=$(head -n 1 "$1")\ntail -n +2 "$1"\nexit "$code"\n');
  chmodSync(runner, 0o755);
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

/** Writes fixture files (name -> [exit code, output]) and a list naming them (plus `extra` lines), then runs the lane. */
function run(fixtures: Array<[string, number, string]>, extra: string[] = []) {
  const files = fixtures.map(([name, code, out]) => {
    const path = join(dir, `${name}.fixture`);
    writeFileSync(path, `${code}\n${out}\n`);
    return path;
  });
  const tag = Math.random().toString(36).slice(2);
  const list = join(dir, `list-${tag}.txt`);
  writeFileSync(list, [...files, ...extra].join('\n'));
  const log = join(dir, `log-${tag}.txt`);
  const r = spawnSync('bash', [SCRIPT], {
    cwd: ROOT, encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', GUARD_LIST: list, GUARD_RUNNER: runner, GUARD_LOG: log },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}`, log: readFileSync(log, 'utf8') };
}

describe('the access-guard lane script', () => {
  test('a clean list is green and says how many files it ran', () => {
    const r = run([['a', 0, 'file-a ran'], ['b', 0, 'file-b ran']], ['# a comment', '']);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ran 2 of 2 listed files');
    expect(r.log).toContain('file-a ran');
    expect(r.log).toContain('file-b ran');
  });

  test('a failed file does not stop the lane: every later file runs, and the run is red naming the failure', () => {
    const r = run([['first-red', 1, 'first-red ran'], ['later', 0, 'later ran'], ['last', 0, 'last ran']]);
    expect(r.status).toBe(1);
    expect(r.log).toContain('later ran');
    expect(r.log).toContain('last ran');
    expect(r.out).toContain('ran 3 of 3 listed files');
    expect(r.out).toContain('access-guard file failed:');
    expect(r.out).toContain('first-red.fixture');
  });

  test('a listed file that does not exist turns the run red, and the other files still run', () => {
    const r = run([['ok', 0, 'ok ran']], [join(dir, 'gone.test.ts')]);
    expect(r.status).toBe(1);
    expect(r.log).toContain('ok ran');
    expect(r.out).toContain('gone.test.ts is listed');
  });

  test('a list that names no file is red, not a green run that checked nothing', () => {
    const r = run([], ['# only a comment', '']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('names no file');
  });

  test('a last line without a newline still runs', () => {
    const r = run([['a', 0, 'file-a ran'], ['tail', 0, 'tail ran']]);
    expect(r.status).toBe(0);
    expect(r.log).toContain('tail ran');
  });
});

describe('the committed access-guard list', () => {
  const entries = readFileSync(join(ROOT, LIST), 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));

  test('names test files that exist, each once', () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.filter(f => !existsSync(join(ROOT, f)))).toEqual([]);
    expect(entries.filter(f => !/^test\/.+\.test\.ts$/.test(f))).toEqual([]);
    expect(entries.length).toBe(new Set(entries).size);
  });

  test('runs the three guards on the remote read admit paths, which pin the guard sweep and every way a member is let through', () => {
    expect(['test/remote-read-guard-sweep.test.ts', 'test/remote-admit-paths.test.ts', 'test/remote-admit-dispatchers.test.ts'].filter(f => !entries.includes(f))).toEqual([]);
  });
});

describe('the access-guards job', () => {
  const wf = yaml.load(readFileSync(WORKFLOW, 'utf8')) as {
    on: { push?: { branches?: string[]; paths?: unknown; 'paths-ignore'?: unknown } };
    jobs: Record<string, { if?: string; 'timeout-minutes'?: number; steps: Array<{ name?: string; run?: string; env?: Record<string, string>; if?: string }> }>;
  };
  const job = wf.jobs['access-guards'];

  test('runs on every push to the multi-user trunk, with no path filter that could skip one', () => {
    // Pull requests and dispatch are pinned in rust-multiuser-selfcheck-triggers.test.ts.
    expect(Object.keys(wf.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch']);
    expect(wf.on.push?.branches).toEqual(['rust-engine/multiuser']);
    expect(wf.on.push?.paths).toBeUndefined();
    expect(wf.on.push?.['paths-ignore']).toBeUndefined();
  });

  test('builds the addon, then runs the lane script on the committed list with the addon required', () => {
    expect(job).toBeDefined();
    expect(job!.if).toBeUndefined();
    const build = job!.steps.findIndex(s => (s.run ?? '').includes('bun run rust:build'));
    const lane = job!.steps.findIndex(s => (s.run ?? '').includes('scripts/ci-rust-multiuser-access-guards.sh'));
    expect({ build: build >= 0, lane: lane >= 0, order: build < lane }).toEqual({ build: true, lane: true, order: true });
    expect(job!.steps[lane]!.if).toBeUndefined();
    expect(job!.steps[lane]!.env).toEqual({ GBRAIN_TEST_RUST_ADDON_REQUIRED: '1', GUARD_LIST: LIST });
  });

  test('gives the lane time to run every file', () => {
    expect(job!['timeout-minutes']).toBeGreaterThanOrEqual(45);
  });
});
