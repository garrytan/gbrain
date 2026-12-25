/**
 * scripts/ci-typecheck.sh runs test.yml's tsc step. When tsc aborts (exit
 * above 128: V8's heap-limit abort is 134), it deletes the restored
 * tsbuildinfo and runs once more from cold. Every other status, a type error
 * (1 or 2) above all, ends the step at once with no retry. These cases pin
 * the retry to aborts only, and keep an aborted or timed-out run from saving
 * its stale state.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dir, '..', '..', 'scripts', 'ci-typecheck.sh');
const BUILDINFO = 'node_modules/.cache/gbrain-typecheck.tsbuildinfo';
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// A stand-in for `bun run typecheck`: logs whether the buildinfo was present,
// then ends the way the next line of $FIXTURE_PLAN says: an exit code, a
// signal name (the process kills itself with it), or "hang".
const FAKE_TSC = String.raw`#!/usr/bin/env bash
n=$(( $(wc -l < "$FIXTURE_LOG") + 1 ))
if [ -f node_modules/.cache/gbrain-typecheck.tsbuildinfo ]; then echo warm >> "$FIXTURE_LOG"; else echo cold >> "$FIXTURE_LOG"; fi
step=$(sed -n "$n"p "$FIXTURE_PLAN")
case "$step" in
  ABRT|KILL) kill -s "$step" $$ ;;
  hang) sleep 30 ;;
  go-*) echo "${'$'}{step#go-}: runtime: cannot allocate memory" | sed 's/fatal/fatal error/' >&2; exit 2 ;;
  type-error) echo "src/a.ts(1,1): error TS2322: Type 'panic: x' is not assignable."; exit 2 ;;
  orphan) ( trap '' TERM; echo "$BASHPID" > "$FIXTURE_LOG.child"; sleep 30 ) & trap 'exit 143' TERM; sleep 30 & wait ;;
  *) exit "$step" ;;
esac
`;

/** A PATH with neither timeout nor gtimeout, as on GitHub's macOS runners: only the tools the script and FAKE_TSC use. */
function pathWithoutTimeout(root: string): string {
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const tool of ['bash', 'sed', 'wc', 'sleep', 'rm', 'mktemp', 'cat', 'uname', 'grep', 'ps', 'sort', 'head', 'awk', 'tr', 'paste']) {
    const found = Bun.which(tool);
    if (found) symlinkSync(found, join(bin, tool));
  }
  return bin;
}

function run(plan: string[], seconds = '20', opts: { noTimeoutBin?: boolean; seedBuildinfo?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gbrain-ci-typecheck-'));
  roots.push(root);
  mkdirSync(join(root, 'node_modules/.cache'), { recursive: true });
  if (opts.seedBuildinfo ?? true) writeFileSync(join(root, BUILDINFO), 'restored from another head');
  writeFileSync(join(root, 'tsc'), FAKE_TSC);
  chmodSync(join(root, 'tsc'), 0o755);
  writeFileSync(join(root, 'plan'), plan.join('\n') + '\n');
  writeFileSync(join(root, 'log'), '');
  writeFileSync(join(root, 'output'), '');
  const r = Bun.spawnSync(['bash', SCRIPT, join(root, 'tsc')], {
    cwd: root,
    env: {
      PATH: opts.noTimeoutBin ? pathWithoutTimeout(root) : process.env.PATH ?? '/usr/bin:/bin',
      FIXTURE_PLAN: join(root, 'plan'),
      FIXTURE_LOG: join(root, 'log'),
      GITHUB_OUTPUT: join(root, 'output'),
      GBRAIN_TYPECHECK_ATTEMPT_SECONDS: seconds,
    },
  });
  return {
    status: r.exitCode,
    stdout: r.stdout.toString(),
    attempts: readFileSync(join(root, 'log'), 'utf8').split('\n').filter(Boolean),
    output: readFileSync(join(root, 'output'), 'utf8').trim(),
    buildinfoLeft: existsSync(join(root, BUILDINFO)),
    log: join(root, 'log'),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  let state = '';
  try {
    state = existsSync('/proc/self/stat')
      ? readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /s, '').slice(0, 1)
      : Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)]).stdout.toString().trim().slice(0, 1);
  } catch {
    return false;
  }
  return state !== '' && state !== 'Z';
}

describe('scripts/ci-typecheck.sh', () => {
  test('a clean incremental run is one attempt and saves its state', () => {
    const r = run(['0']);
    expect(r).toMatchObject({ status: 0, attempts: ['warm'], output: 'state_written=true', buildinfoLeft: true });
  });

  test('a type error (tsc exit 1 or 2) fails at once, with no retry, and saves its state', () => {
    for (const code of ['1', '2']) {
      const r = run([code, '0']);
      expect(r).toMatchObject({ status: Number(code), attempts: ['warm'], output: 'state_written=true', buildinfoLeft: true });
      expect(r.stdout).not.toContain('typecheck aborted');
    }
  });

  test('no exit status from 1 to 128 is retried', () => {
    for (const code of ['3', '64', '127', '128']) {
      expect(run([code, '0']).attempts).toEqual(['warm']);
    }
  });

  test('an abort (exit 134) deletes the restored buildinfo and runs once more from cold', () => {
    const r = run(['134', '0']);
    expect(r).toMatchObject({ status: 0, attempts: ['warm', 'cold'], output: 'state_written=true' });
    expect(r.stdout).toContain('::warning title=typecheck aborted::');
  });

  test('a death by signal is an abort too', () => {
    for (const signal of ['ABRT', 'KILL']) {
      const r = run([signal, '0']);
      expect(r).toMatchObject({ status: 0, attempts: ['warm', 'cold'] });
    }
  });

  test('a crash of the Go compiler (exit 2 with a panic or fatal error line) is an abort, not a type error', () => {
    for (const crash of ['go-panic', 'go-fatal']) {
      const r = run([crash, '0']);
      expect(r).toMatchObject({ status: 0, attempts: ['warm', 'cold'], output: 'state_written=true' });
      expect(r.stdout).toContain('runtime: cannot allocate memory');
      expect(r.stdout).toContain('::warning title=typecheck aborted::');
      expect(run([crash, crash, '0'])).toMatchObject({ status: 134, attempts: ['warm', 'cold'], output: 'state_written=false' });
    }
    expect(run(['type-error', '0'])).toMatchObject({ status: 2, attempts: ['warm'], output: 'state_written=true' });
  });

  test('a type error on the cold run fails the step, and nothing runs a third time', () => {
    const r = run(['134', '2', '0']);
    expect(r).toMatchObject({ status: 2, attempts: ['warm', 'cold'], output: 'state_written=true' });
  });

  test('a second abort fails the step after two attempts and saves nothing', () => {
    const r = run(['134', '134', '0']);
    expect(r).toMatchObject({ status: 134, attempts: ['warm', 'cold'], output: 'state_written=false' });
    expect(r.stdout).toContain('::error title=typecheck aborted twice::');
  });

  test('a warm timeout (exit 124 with cached tsbuildinfo) deletes tsbuildinfo, retries once cold, and saves state on pass', () => {
    const r = run(['hang', '0'], '1');
    expect(r).toMatchObject({ status: 0, attempts: ['warm', 'cold'], output: 'state_written=true', buildinfoLeft: false });
    expect(r.stdout).toContain('::warning title=typecheck timed out::');
  });

  test('a warm timeout followed by a second timeout fails with 124 after two attempts and saves nothing', () => {
    const r = run(['hang', 'hang', '0'], '1');
    expect(r).toMatchObject({ status: 124, attempts: ['warm', 'cold'], output: 'state_written=false', buildinfoLeft: false });
    expect(r.stdout).toContain('::error title=typecheck timed out twice::');
  });

  test('a warm timeout followed by a type error fails at once with the type error and saves state', () => {
    const r = run(['hang', '2', '0'], '1');
    expect(r).toMatchObject({ status: 2, attempts: ['warm', 'cold'], output: 'state_written=true', buildinfoLeft: false });
  });

  test('a cold timeout (exit 124 with no cached tsbuildinfo) is not retried and saves nothing', () => {
    const r = run(['hang', '0'], '1', { seedBuildinfo: false });
    expect(r).toMatchObject({ status: 124, attempts: ['cold'], output: 'state_written=false', buildinfoLeft: false });
    expect(r.stdout).not.toContain('::warning title=typecheck timed out::');
  });

  test('with neither timeout nor gtimeout on PATH (macOS), a warm hang ends with a pressure report, retries cold, and recovers on pass', () => {
    const started = performance.now();
    const r = run(['hang', '0'], '1', { noTimeoutBin: true });
    expect(r).toMatchObject({ status: 0, attempts: ['warm', 'cold'], output: 'state_written=true', buildinfoLeft: false });
    expect(r.stdout).toContain('::error title=typecheck time limit::tsc ran past 1s');
    expect(r.stdout).toContain('::warning title=typecheck timed out::');
    expect(performance.now() - started).toBeLessThan(25_000); // the hang's own 30 s sleep was ended with it
  });

  test('without a timeout binary, a child that ignores SIGTERM is gone once its leader exits on the limit\'s SIGTERM', () => {
    const r = run(['orphan', '0'], '1', { noTimeoutBin: true, seedBuildinfo: false });
    expect(r).toMatchObject({ status: 124, attempts: ['cold'] });
    const child = Number(readFileSync(`${r.log}.child`, 'utf8').trim());
    expect(child).toBeGreaterThan(0);
    expect(alive(child)).toBe(false);
  });

  test('without a timeout binary, the other outcomes are unchanged: a pass, a type error, and an abort retried cold', () => {
    expect(run(['0'], '20', { noTimeoutBin: true })).toMatchObject({ status: 0, attempts: ['warm'], output: 'state_written=true' });
    expect(run(['2', '0'], '20', { noTimeoutBin: true })).toMatchObject({ status: 2, attempts: ['warm'], output: 'state_written=true' });
    expect(run(['134', '0'], '20', { noTimeoutBin: true })).toMatchObject({ status: 0, attempts: ['warm', 'cold'], output: 'state_written=true' });
  });
});
