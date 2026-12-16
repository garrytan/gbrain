/**
 * scripts/guard-self-test.sh: every self-tested guard must flag each known-bad fixture tree and pass its known-good
 * one. Each (guard, fixture) pair runs as its own job (GST-4289), so these cases run the harness in a scratch repository
 * with a stub guard and check its verdicts, their manifest order, and that a pair with no recorded exit code fails.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dir, '../..');
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// A stub guard fails when its fixture root holds a file named BAD.
const FLAGS_BAD = '#!/usr/bin/env bash\n[ ! -e "$GBRAIN_GUARD_ROOT/BAD" ]\n';
const NO_OP = '#!/usr/bin/env bash\nexit 0\n';

function repo(guards: Record<string, { script: string; trees: Record<string, boolean> }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'guard-self-test-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(join(root, 'scripts/guard-self-test.sh'), join(dir, 'scripts/guard-self-test.sh'));
  // The completeness scan globs check-*.sh, .mjs and .ts; one unselected row each keeps every glob matched.
  const rows = ['# guard\tclass\tselftest\tnotes', 'check-pad.mjs\trepostate\tno\tpad', 'check-pad.ts\trepostate\tno\tpad'];
  writeFileSync(join(dir, 'scripts/check-pad.mjs'), '');
  writeFileSync(join(dir, 'scripts/check-pad.ts'), '');
  for (const [name, { script, trees }] of Object.entries(guards)) {
    writeFileSync(join(dir, 'scripts', name), script);
    rows.push(`${name}\tscanner\tyes\tstub`);
    for (const [tree, bad] of Object.entries(trees)) {
      mkdirSync(join(dir, 'test/fixtures/guards', name, tree), { recursive: true });
      writeFileSync(join(dir, 'test/fixtures/guards', name, tree, bad ? 'BAD' : 'OK'), '');
    }
  }
  writeFileSync(join(dir, 'scripts/guards-manifest.tsv'), rows.join('\n') + '\n');
  spawnSync('git', ['init', '-q'], { cwd: dir });
  return dir;
}

const run = (dir: string) => spawnSync('bash', ['scripts/guard-self-test.sh'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GUARD_SELF_TEST_JOBS: '4' } });

describe('scripts/guard-self-test.sh', () => {
  test('a guard that flags every bad tree and passes the good one is OK, and verdicts print in manifest order', () => {
    const dir = repo({
      'check-zeta.sh': { script: FLAGS_BAD, trees: { bad: true, 'bad-two': true, 'bad-three': true, good: false } },
      'check-alpha.sh': { script: FLAGS_BAD, trees: { bad: true, good: false } },
    });
    const result = run(dir);
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('2 guard(s) self-tested');
    expect(result.stdout.indexOf('check-zeta.sh')).toBeLessThan(result.stdout.indexOf('check-alpha.sh'));
    expect(result.stdout).toContain('OK: all self-tested guards');
  });

  test('a guard that does not flag one bad variant fails the run and names that variant', () => {
    const dir = repo({
      'check-partial.sh': { script: FLAGS_BAD, trees: { bad: true, 'bad-missed': false, good: false } },
    });
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL  check-partial.sh: did NOT flag the known-bad fixture bad-missed');
  });

  test('a pair whose exit code was never recorded fails, whatever the guard returned', () => {
    // The stub puts a directory where its bad tree's exit-code file goes, so the harness cannot record it.
    const dir = repo({
      'check-gone.sh': { script: '#!/usr/bin/env bash\nmkdir -p "$OUT_DIR/check-gone.sh.bad.rc"\n[ ! -e "$GBRAIN_GUARD_ROOT/BAD" ]\n', trees: { bad: true, good: false } },
    });
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL  check-gone.sh: no exit code recorded for the known-bad fixture bad');
  });

  test('a no-op guard fails, and a guard that flags its good tree is a false positive', () => {
    const dir = repo({
      'check-noop.sh': { script: NO_OP, trees: { bad: true, good: false } },
      'check-loud.sh': { script: FLAGS_BAD, trees: { bad: true, good: true } },
    });
    const result = run(dir);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('FAIL  check-noop.sh: did NOT flag the known-bad fixture bad');
    expect(result.stdout).toContain('FAIL  check-loud.sh: flagged the known-good fixture');
  });

  test('scripts/check-skill-brain-first.sh flags its bad fixture and passes its good fixture', () => {
    const script = join(root, 'scripts/check-skill-brain-first.sh');
    const bad = spawnSync('bash', [script], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GBRAIN_GUARD_ROOT: join(root, 'test/fixtures/guards/check-skill-brain-first.sh/bad') },
    });
    expect(bad.status, bad.stdout + bad.stderr).not.toBe(0);
    const good = spawnSync('bash', [script], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GBRAIN_GUARD_ROOT: join(root, 'test/fixtures/guards/check-skill-brain-first.sh/good') },
    });
    expect(good.status, good.stdout + good.stderr).toBe(0);
  });

  test('a guard that reads stdin does not drain other queued cases in the same worker', () => {
    const dir = repo({
      'check-reads-stdin.sh': { script: '#!/usr/bin/env bash\ncat >/dev/null\n[ ! -e "$GBRAIN_GUARD_ROOT/BAD" ]\n', trees: { bad: true, good: false } },
      'check-after.sh': { script: FLAGS_BAD, trees: { bad: true, good: false } },
    });
    const result = spawnSync('bash', ['scripts/guard-self-test.sh'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GUARD_SELF_TEST_JOBS: '1' } });
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain('2 guard(s) self-tested');
  });

  test('leading-zero GUARD_SELF_TEST_JOBS values fall back to default safely', () => {
    const dir = repo({
      'check-alpha.sh': { script: FLAGS_BAD, trees: { bad: true, good: false } },
    });
    for (const jobs of ['00', '08']) {
      const result = spawnSync('bash', ['scripts/guard-self-test.sh'], { cwd: dir, encoding: 'utf8', env: { ...process.env, GUARD_SELF_TEST_JOBS: jobs } });
      expect(result.status, result.stdout + result.stderr).toBe(0);
    }
  });

  test('SIGTERM exits 143 and terminates in-flight worker guard children without leaving orphans', async () => {
    const dir = repo({
      'check-slow.sh': {
        script: '#!/usr/bin/env bash\nprintf "%s\n" "$$" > "$GBRAIN_GUARD_ROOT/child.pid"\nexec sleep 30\n',
        trees: { bad: true, good: false },
      },
    });
    const pidFile = join(dir, 'test/fixtures/guards/check-slow.sh/bad/child.pid');
    const proc = spawn('bash', ['scripts/guard-self-test.sh'], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GUARD_SELF_TEST_JOBS: '1' },
    });
    let stderr = '';
    proc.stderr.on('data', (c) => { stderr += String(c); });
    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      proc.once('exit', (code, signal) => resolve({ code, signal }));
    });
    let childPid = 0;
    try {
      const deadline = Date.now() + 5_000;
      while ((!existsSync(pidFile) || !readFileSync(pidFile, 'utf8').includes('\n')) && Date.now() < deadline) {
        await Bun.sleep(20);
      }
      childPid = Number(readFileSync(pidFile, 'utf8').trim());
      expect(childPid).toBeGreaterThan(0);
      proc.kill('SIGTERM');
      const exited = await exitPromise;
      expect(exited.code).toBe(143);
      expect(stderr.trim()).toBe('');
      const reapDeadline = Date.now() + 2_000;
      let alive = true;
      while (alive && Date.now() < reapDeadline) {
        try { process.kill(childPid, 0); await Bun.sleep(20); } catch { alive = false; }
      }
      expect(alive).toBe(false);
    } finally {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      if (childPid > 0) try { process.kill(childPid, 'SIGKILL'); } catch {}
    }
  });
});
