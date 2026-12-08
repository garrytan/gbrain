/**
 * Verifies that plain `bun test` (with no `--timeout` flag) applies bunfig.toml's
 * 60s default timeout across every file in sequential, `--isolate`, `--parallel`,
 * `--rerun-each`, and CommonJS runs, while leaving explicit CLI `--timeout`,
 * per-file `setDefaultTimeout()`, and per-test timeouts untouched.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  callerPassedTimeoutFlag,
  hasExplicitTimeoutArg,
  parseBunfigTestTimeout,
  parseDarwinProcArgs2,
  parseLinuxCmdline,
  parseWindowsCommandLine,
} from './helpers/default-timeout-preload.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-default-timeout-'));
  dirs.push(dir);
  return dir;
}

function runBunTest(args: string[]): { exitCode: number; output: string } {
  const proc = Bun.spawnSync(['bun', 'test', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env },
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 60_000,
    killSignal: 'SIGKILL',
  });
  return { exitCode: proc.exitCode ?? -1, output: proc.stdout.toString() + proc.stderr.toString() };
}

function buildDarwinProcArgs2(execPath: string, argv: string[], padZeros = 3): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const header = new Uint8Array(4);
  new DataView(header.buffer).setInt32(0, argv.length, true);
  parts.push(header);
  parts.push(enc.encode(execPath));
  parts.push(new Uint8Array(padZeros));
  for (const arg of argv) {
    parts.push(enc.encode(arg));
    parts.push(new Uint8Array([0]));
  }
  parts.push(enc.encode('PATH=/usr/bin\0'));
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

describe('default-timeout-preload parsers', () => {
  test('parseBunfigTestTimeout reads [test] timeout with underscores and ignores other sections', () => {
    expect(parseBunfigTestTimeout('[run]\ntimeout = 1000\n[test]\n# comment\ntimeout = 60_000\n')).toBe(60_000);
    expect(parseBunfigTestTimeout('[test]\ntimeout = 45000 # inline\n')).toBe(45_000);
    expect(parseBunfigTestTimeout('[install]\ntimeout = 9999\n')).toBeNull();
    expect(parseBunfigTestTimeout('[test]\ntimeout = 0\n')).toBeNull();
  });

  test('hasExplicitTimeoutArg handles required-value flags, optional-value flags, empty args, and --', () => {
    expect(hasExplicitTimeoutArg(['bun', 'test', 'foo.test.ts'])).toBe(false);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--timeout=120000', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--timeout', '120000', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', 'foo.test.ts', '--timeout=15000'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '-t', '--timeout=1', 'foo.test.ts'])).toBe(false);
    expect(hasExplicitTimeoutArg(['bun', 'test', '-t', 'respects --timeout=100', 'foo.test.ts'])).toBe(false);
    expect(hasExplicitTimeoutArg(['bun', 'test', '-t', '', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '-c', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--config', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '-c', 'bunfig.toml', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--bail', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--changed', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--parallel', '--timeout=150', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--', '--timeout=1'])).toBe(false);
  });

  test('parseLinuxCmdline preserves empty arguments and rejects empty buffers', () => {
    expect(parseLinuxCmdline('')).toBeNull();
    expect(parseLinuxCmdline('bun\0test\0-t\0\0--timeout=150\0')).toEqual(['bun', 'test', '-t', '', '--timeout=150']);
    expect(parseLinuxCmdline('bun\0test\0-t\0\0')).toEqual(['bun', 'test', '-t', '']);
  });

  test('parseDarwinProcArgs2 decodes exact NUL-delimited argv including spaces and empty args', () => {
    const quoted = buildDarwinProcArgs2('/opt/homebrew/bin/bun', ['bun', 'test', '-t', 'respects --timeout=100']);
    const parsedQuoted = parseDarwinProcArgs2(quoted);
    expect(parsedQuoted).toEqual(['bun', 'test', '-t', 'respects --timeout=100']);
    expect(hasExplicitTimeoutArg(parsedQuoted!)).toBe(false);

    const emptyArg = buildDarwinProcArgs2('/opt/homebrew/bin/bun', ['bun', 'test', '-t', '', '--timeout=150']);
    const parsedEmpty = parseDarwinProcArgs2(emptyArg);
    expect(parsedEmpty).toEqual(['bun', 'test', '-t', '', '--timeout=150']);
    expect(hasExplicitTimeoutArg(parsedEmpty!)).toBe(true);

    expect(parseDarwinProcArgs2(new Uint8Array([0, 0, 0, 0]))).toBeNull();
    expect(parseDarwinProcArgs2(new Uint8Array([2, 0, 0, 0, 47, 98, 117, 110, 0, 98, 117, 110, 0]))).toBeNull();
  });

  test('parseWindowsCommandLine decodes quoted paths, escaped quotes, spaces, and empty args', () => {
    expect(parseWindowsCommandLine('')).toBeNull();
    expect(parseWindowsCommandLine('   \t  ')).toBeNull();
    expect(
      parseWindowsCommandLine('"C:\\Program Files\\bun\\bun.exe" test --timeout=180000 test\\a.test.ts'),
    ).toEqual(['C:\\Program Files\\bun\\bun.exe', 'test', '--timeout=180000', 'test\\a.test.ts']);
    expect(parseWindowsCommandLine('bun.exe test -t "" --timeout=180000')).toEqual([
      'bun.exe',
      'test',
      '-t',
      '',
      '--timeout=180000',
    ]);
    const quotedPattern = parseWindowsCommandLine('bun.exe test -t "respects --timeout=100"');
    expect(quotedPattern).toEqual(['bun.exe', 'test', '-t', 'respects --timeout=100']);
    expect(hasExplicitTimeoutArg(quotedPattern!)).toBe(false);
    expect(parseWindowsCommandLine('bun.exe test -t "foo \\"--timeout=100\\"" -c --timeout 300000')).toEqual([
      'bun.exe',
      'test',
      '-t',
      'foo "--timeout=100"',
      '-c',
      '--timeout',
      '300000',
    ]);
  });

  test('callerPassedTimeoutFlag fails closed on unreadable argv and handles worker/non-worker cases', () => {
    // Unreadable argv must fail closed (true) so explicit CI --timeout=180000 is never shrunk to 60s.
    expect(callerPassedTimeoutFlag(() => null, 100, 1)).toBe(true);

    // -t "--test-worker" is a filter pattern, not a --parallel worker flag.
    expect(
      callerPassedTimeoutFlag(
        (pid) => (pid === 100 ? ['bun', 'test', '-t', '--test-worker', '--timeout=150'] : ['bash']),
        100,
        50,
      ),
    ).toBe(true);

    // Parallel worker with readable parent checks parent argv.
    expect(
      callerPassedTimeoutFlag(
        (pid) => (pid === 200 ? ['bun', 'test', '--test-worker', '--timeout=5000'] : ['bun', 'test', '--parallel=2']),
        200,
        100,
      ),
    ).toBe(false);
    expect(
      callerPassedTimeoutFlag(
        (pid) =>
          pid === 200
            ? ['bun', 'test', '--test-worker', '--timeout=5000']
            : ['bun', 'test', '--parallel=2', '--timeout=5000'],
        200,
        100,
      ),
    ).toBe(true);

    // Parallel worker without readable parent preserves non-5000 worker timeout and upgrades synthesized 5000.
    expect(
      callerPassedTimeoutFlag(
        (pid) => (pid === 200 ? ['bun', 'test', '--test-worker', '--timeout=180000'] : null),
        200,
        100,
      ),
    ).toBe(true);
    expect(
      callerPassedTimeoutFlag(
        (pid) => (pid === 200 ? ['bun', 'test', '--test-worker', '--timeout=5000'] : null),
        200,
        100,
      ),
    ).toBe(false);
  });
});

describe('default-timeout-preload integration', () => {
  test('plain bun test without --timeout lets sequential multi-file >5s hooks and tests pass', () => {
    const dir = makeTempDir();
    const a = join(dir, 'first.test.ts');
    const b = join(dir, 'second.test.ts');
    const body = (label: string) => [
      "import { beforeAll, expect, test } from 'bun:test';",
      'let hookDone = false;',
      'beforeAll(async () => {',
      '  await Bun.sleep(5200);',
      '  hookDone = true;',
      '});',
      'test(' + JSON.stringify(label) + ', async () => {',
      '  await Bun.sleep(5200);',
      '  expect(hookDone).toBe(true);',
      '});',
    ].join('\n') + '\n';
    writeFileSync(a, body('first file >5s'));
    writeFileSync(b, body('second file >5s'));

    const result = runBunTest([a, b]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain('2 pass');
    expect(result.output).toContain('0 fail');
  }, 60_000);

  test('plain bun test --parallel=2 without --timeout upgrades worker default timeout past 5s', () => {
    const dir = makeTempDir();
    const a = join(dir, 'par-a.test.ts');
    const b = join(dir, 'par-b.test.ts');
    const body = (label: string) => [
      "import { expect, test } from 'bun:test';",
      'test(' + JSON.stringify(label) + ', async () => {',
      '  await Bun.sleep(5200);',
      '  expect(true).toBe(true);',
      '});',
    ].join('\n') + '\n';
    writeFileSync(a, body('parallel a'));
    writeFileSync(b, body('parallel b'));

    const result = runBunTest(['--parallel=2', a, b]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain('2 pass');
    expect(result.output).toContain('0 fail');
  }, 60_000);

  test('CommonJS test files using require(bun:test) execute normally and inherit 60s timeout', () => {
    const dir = makeTempDir();
    const cjsFail = join(dir, 'cjs-fail.test.cjs');
    writeFileSync(
      cjsFail,
      "const { test, expect } = require('bun:test');\ntest('cjs assertion fails', () => { expect(1).toBe(2); });\n",
    );
    const failRes = runBunTest([cjsFail]);
    expect(failRes.exitCode, failRes.output).not.toBe(0);
    expect(failRes.output).toContain('1 fail');

    const cjsSlow = join(dir, 'cjs-slow.test.cjs');
    writeFileSync(
      cjsSlow,
      "const { test, expect } = require('bun:test');\ntest('cjs >5s passes', async () => { await Bun.sleep(5200); expect(true).toBe(true); });\n",
    );
    const slowRes = runBunTest([cjsSlow]);
    expect(slowRes.exitCode, slowRes.output).toBe(0);
    expect(slowRes.output).toContain('1 pass');
  }, 60_000);

  test('explicit CLI --timeout flags (including after -t "" and -c/--config) and per-file timeouts win', () => {
    const dir = makeTempDir();
    const slow = join(dir, 'slow-1s.test.ts');
    writeFileSync(
      slow,
      "import { test } from 'bun:test';\ntest('sleeps 1s', async () => { await Bun.sleep(1000); });\n",
    );

    for (const args of [
      ['--timeout=150', slow],
      ['--timeout', '150', slow],
      ['--parallel=2', '--timeout=150', slow],
      ['-t', '', '--timeout=150', slow],
      ['-c', '--timeout=150', slow],
      ['--config', '--timeout=150', slow],
    ]) {
      const res = runBunTest(args);
      expect(res.exitCode, JSON.stringify(args) + '\n' + res.output).not.toBe(0);
      expect(res.output, JSON.stringify(args)).toContain('timed out after 150ms');
    }

    // Dynamic import of another *.test.ts must not reset the caller's per-file setDefaultTimeout().
    const sub = join(dir, 'sub.test.ts');
    writeFileSync(sub, 'export const subValue = 42;\n');
    const dyn = join(dir, 'per-file-dyn-import.test.ts');
    writeFileSync(dyn, [
      "import { setDefaultTimeout, test } from 'bun:test';",
      'setDefaultTimeout(150);',
      "const mod = await import('./sub.test.ts');",
      "test('per-file 150ms survives dynamic test import', async () => {",
      '  await Bun.sleep(400);',
      '  if (mod.subValue !== 42) throw new Error("unexpected");',
      '});',
    ].join('\n') + '\n');
    const dynRes = runBunTest([dyn]);
    expect(dynRes.exitCode, dynRes.output).not.toBe(0);
    expect(dynRes.output).toContain('timed out after 150ms');
  }, 60_000);
});
