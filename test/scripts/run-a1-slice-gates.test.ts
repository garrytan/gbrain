/**
 * The A1 slice gate (multi-user lane L3): scripts/run-a1-slice-gates.sh runs the steps of scripts/a1-slice-gates.tsv
 * (the static checks, the guard tests and the served serial files an A1 slice must pass) and gives one exit code.
 *
 * 1. Protects: the run is red (exit 1) when any step fails, every later step still runs, and the summary names the
 *    failed step; a run of no step is red; a missing manifest is refused (exit 2); every test file the checked-in
 *    manifest names exists.
 * 2. Fails on: a runner that records a step's exit code but exits 0 (the false green that hid a failed guard step in
 *    a lane gate), stops at the first failure, passes an empty manifest, or a manifest row for a deleted test file.
 * 3. Existing coverage: scripts/run-rust-served-set.sh and scripts/ci-rust-multiuser-selfcheck.sh run parity files,
 *    not the slice's static checks and guard tests, so nothing gated those steps with one honest exit code.
 * 4. Seams: none. The cases pass the runner a fixture manifest whose steps are `true`, `false` and `exit N`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = join(import.meta.dir, '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'run-a1-slice-gates.sh');
const MANIFEST = join(ROOT, 'scripts', 'a1-slice-gates.tsv');

describe('the A1 slice gate runner', () => {
  let dir: string;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-a1-gates-')); });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  /** Writes a manifest of (name, command) steps and runs the gate on it. */
  function run(steps: Array<[string, string]>) {
    const manifest = join(dir, `manifest-${Math.random().toString(36).slice(2)}.tsv`);
    writeFileSync(manifest, ['# fixture', 'step\tcommand', ...steps.map(([n, c]) => `${n}\t${c}`)].join('\n') + '\n');
    const logDir = join(dir, `logs-${Math.random().toString(36).slice(2)}`);
    const r = spawnSync('bash', [SCRIPT, manifest], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, A1_SLICE_GATES_LOG_DIR: logDir } });
    return { status: r.status, out: r.stdout + r.stderr, logDir };
  }

  test('green when every step passes', () => {
    const r = run([['one', 'true'], ['two', 'echo hi']]);
    expect(r.status).toBe(0);
    expect(r.out).toContain('ran 2 of 2 steps, 0 red');
    expect(readFileSync(join(r.logDir, 'two.log'), 'utf8')).toContain('hi');
  });

  test('a failed step gives exit 1, names the step, and every later step still runs', () => {
    const r = run([['first', 'true'], ['broken', 'exit 3'], ['later', 'echo ran > "$A1_SLICE_GATES_LOG_DIR/later.mark"']]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('broken rc=3');
    expect(r.out).toContain('ran 3 of 3 steps, 1 red');
    expect(existsSync(join(r.logDir, 'later.mark'))).toBe(true);
  });

  test('a final row with no trailing newline still runs, and a failing one is red', () => {
    const manifest = join(dir, 'no-newline.tsv');
    writeFileSync(manifest, 'step\tcommand\nfirst\ttrue\nlast\texit 4');
    const logDir = join(dir, 'logs-no-newline');
    const r = spawnSync('bash', [SCRIPT, manifest], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, A1_SLICE_GATES_LOG_DIR: logDir } });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('last rc=4');
    expect(r.stdout).toContain('ran 2 of 2 steps, 1 red');
  });

  test('a manifest with no step is red', () => {
    const r = run([]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('ran no step');
  });

  test('a step with an empty command is red, not a pass', () => {
    const r = run([['first', 'true'], ['blank', '']]);
    expect(r.status).toBe(1);
    expect(r.out).toContain('blank rc=');
    expect(r.out).toContain('ran 2 of 2 steps, 1 red');
  });

  test('a summary file that cannot be written does not turn a red step green, even when an earlier green run left its rows in it', () => {
    const logDir = join(dir, `logs-stale-${Math.random().toString(36).slice(2)}`);
    mkdirSync(logDir);
    const summary = join(logDir, 'summary.tsv');
    writeFileSync(summary, 'one\t0\ntwo\t0\n');
    chmodSync(summary, 0o444);
    const manifest = join(dir, `manifest-stale-${Math.random().toString(36).slice(2)}.tsv`);
    writeFileSync(manifest, 'step\tcommand\none\ttrue\ntwo\texit 5\n');
    const r = spawnSync('bash', [SCRIPT, manifest], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, A1_SLICE_GATES_LOG_DIR: logDir } });
    // The file keeps its stale green rows; the run still says red.
    expect(readFileSync(summary, 'utf8')).toBe('one\t0\ntwo\t0\n');
    expect(r.status).not.toBe(0);
    expect(r.stdout + r.stderr).toContain('two rc=5');
  });

  test('a summary that cannot be created is red before any step runs', () => {
    const logDir = join(dir, `logs-noparent-${Math.random().toString(36).slice(2)}`);
    mkdirSync(logDir);
    mkdirSync(join(logDir, 'summary.tsv'));
    const manifest = join(dir, `manifest-nosummary-${Math.random().toString(36).slice(2)}.tsv`);
    writeFileSync(manifest, 'step\tcommand\none\ttrue\n');
    const r = spawnSync('bash', [SCRIPT, manifest], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, A1_SLICE_GATES_LOG_DIR: logDir } });
    expect(r.status).toBe(1);
  });

  test('a missing manifest is refused', () => {
    expect(spawnSync('bash', [SCRIPT, join(dir, 'gone.tsv')], { cwd: ROOT, encoding: 'utf8' }).status).toBe(2);
  });
});

describe('the checked-in A1 slice gate manifest', () => {
  const steps = readFileSync(MANIFEST, 'utf8').split('\n')
    .filter(l => l !== '' && !l.startsWith('#') && !l.startsWith('step\t'))
    .map(l => { const [name = '', command = ''] = l.split('\t'); return { name, command }; });

  test('step names are unique and every step has a command', () => {
    expect(steps.length).toBeGreaterThan(0);
    expect(new Set(steps.map(s => s.name)).size).toBe(steps.length);
    expect(steps.filter(s => !/^[a-z0-9][a-z0-9.-]*$/.test(s.name) || s.command.trim() === '').map(s => s.name)).toEqual([]);
  });

  test('the remote read guard sweep and the admit path pins are in the gate: the sweep runs as a step and must list 0 members', () => {
    expect(steps.find(s => s.name === 'remote-read-guard-sweep')?.command).toBe('bun scripts/remote-read-guard-sweep.ts');
    const guards = steps.find(s => s.name === 'guards')?.command ?? '';
    expect(['test/remote-read-guard-sweep.test.ts', 'test/remote-admit-paths.test.ts', 'test/remote-admit-dispatchers.test.ts'].filter(f => !guards.includes(f))).toEqual([]);
  });

  test('every test file a step names exists', () => {
    const files = steps.flatMap(s => s.command.match(/test\/[\w./-]+\.test\.ts/g) ?? []);
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter(f => !existsSync(join(ROOT, f)))).toEqual([]);
  });
});
