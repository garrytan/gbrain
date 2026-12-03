/**
 * Verifies that plain `bun test` (with no `--timeout` flag) applies bunfig.toml's
 * 60s default timeout across every file in both sequential and `--parallel` runs,
 * while leaving explicit CLI `--timeout`, per-file `setDefaultTimeout()`, and
 * per-test timeouts untouched.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  hasExplicitTimeoutArg,
  loaderForTestPath,
  parseBunfigTestTimeout,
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

describe('default-timeout-preload parsers', () => {
  test('parseBunfigTestTimeout reads [test] timeout with underscores and ignores other sections', () => {
    expect(parseBunfigTestTimeout('[run]\ntimeout = 1000\n[test]\n# comment\ntimeout = 60_000\n')).toBe(60_000);
    expect(parseBunfigTestTimeout('[test]\ntimeout = 45000 # inline\n')).toBe(45_000);
    expect(parseBunfigTestTimeout('[install]\ntimeout = 9999\n')).toBeNull();
    expect(parseBunfigTestTimeout('[test]\ntimeout = 0\n')).toBeNull();
  });

  test('hasExplicitTimeoutArg recognizes equals and space forms while ignoring flag values and post--- args', () => {
    expect(hasExplicitTimeoutArg(['bun', 'test', 'foo.test.ts'])).toBe(false);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--timeout=120000', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--timeout', '120000', 'foo.test.ts'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', 'foo.test.ts', '--timeout=15000'])).toBe(true);
    expect(hasExplicitTimeoutArg(['bun', 'test', '-t', '--timeout=1', 'foo.test.ts'])).toBe(false);
    expect(hasExplicitTimeoutArg(['bun', 'test', '--', '--timeout=1'])).toBe(false);
  });

  test('loaderForTestPath maps TypeScript, JSX, and JavaScript extensions', () => {
    expect(loaderForTestPath('/a/b.test.ts')).toBe('ts');
    expect(loaderForTestPath('/a/b.test.mts')).toBe('ts');
    expect(loaderForTestPath('/a/b.test.tsx')).toBe('tsx');
    expect(loaderForTestPath('/a/b.spec.jsx')).toBe('jsx');
    expect(loaderForTestPath('/a/b.spec.mjs')).toBe('js');
  });
});

describe('default-timeout-preload integration', () => {
  test('plain bun test without --timeout lets sequential multi-file >5s hooks and tests pass', () => {
    const dir = makeTempDir();
    const a = join(dir, 'first.test.ts');
    const b = join(dir, 'second.test.ts');
    const body = (label: string) => [
      "import { beforeAll, expect, test } from 'bun:test';",
      'let hookElapsed = 0;',
      'beforeAll(async () => {',
      '  const start = Date.now();',
      '  await Bun.sleep(5200);',
      '  hookElapsed = Date.now() - start;',
      '});',
      'test(' + JSON.stringify(label) + ', async () => {',
      '  const start = Date.now();',
      '  await Bun.sleep(5200);',
      '  expect(hookElapsed).toBeGreaterThanOrEqual(5000);',
      '  expect(Date.now() - start).toBeGreaterThanOrEqual(5000);',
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
      '  const start = Date.now();',
      '  await Bun.sleep(5200);',
      '  expect(Date.now() - start).toBeGreaterThanOrEqual(5000);',
      '});',
    ].join('\n') + '\n';
    writeFileSync(a, body('parallel a'));
    writeFileSync(b, body('parallel b'));

    const result = runBunTest(['--parallel=2', a, b]);
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toContain('2 pass');
    expect(result.output).toContain('0 fail');
  }, 60_000);

  test('explicit CLI --timeout flags and per-file/per-test timeouts still win over bunfig default', () => {
    const dir = makeTempDir();
    const slow = join(dir, 'slow-2s.test.ts');
    writeFileSync(slow, [
      "import { expect, test } from 'bun:test';",
      "test('sleeps 2s', async () => {",
      '  const start = Date.now();',
      '  await Bun.sleep(2000);',
      '  expect(Date.now() - start).toBeGreaterThanOrEqual(1900);',
      '});',
    ].join('\n') + '\n');

    const equalsForm = runBunTest(['--timeout=1000', slow]);
    expect(equalsForm.exitCode).not.toBe(0);
    expect(equalsForm.output).toContain('timed out after 1000ms');

    const spaceForm = runBunTest(['--timeout', '1000', slow]);
    expect(spaceForm.exitCode).not.toBe(0);
    expect(spaceForm.output).toContain('timed out after 1000ms');

    const parallelExplicit = runBunTest(['--parallel=2', '--timeout=1000', slow]);
    expect(parallelExplicit.exitCode).not.toBe(0);
    expect(parallelExplicit.output).toContain('timed out after 1000ms');

    const perFile = join(dir, 'per-file-timeout.test.ts');
    writeFileSync(perFile, [
      "import { expect, setDefaultTimeout, test } from 'bun:test';",
      'setDefaultTimeout(1000);',
      "test('per-file 1s timeout wins', async () => {",
      '  const start = Date.now();',
      '  await Bun.sleep(2000);',
      '  expect(Date.now() - start).toBeGreaterThanOrEqual(1900);',
      '});',
    ].join('\n') + '\n');
    const fileRes = runBunTest([perFile]);
    expect(fileRes.exitCode).not.toBe(0);
    expect(fileRes.output).toContain('timed out after 1000ms');
  }, 60_000);
});
