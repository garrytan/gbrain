/**
 * scripts/test-pg17-import.sh with stand-ins for docker and bun, and the main import test file without a server.
 *
 * Protects: a run without a PostgreSQL 17 server fails instead of passing, and the server is removed however a run ends.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { load } from 'js-yaml';

const ROOT = join(import.meta.dir, '..', '..');
const MAIN = 'test/pg17-source-reader.serial.test.ts';
let bin: string;

beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'pg17-import-script-'));
  stub('docker', `echo "docker $1" >> "$CALLS"
case "$1" in
  run) exit "$RUN_EXIT" ;;
  port) echo 127.0.0.1:54321 ;;
esac`);
  stub('bun', `echo "bun required=$GBRAIN_TEST_REQUIRE_PG17 url=$GBRAIN_TEST_PG17_URL $*" >> "$CALLS"
exit "$BUN_EXIT"`);
});
afterAll(() => rmSync(bin, { recursive: true, force: true }));

function stub(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

function run(args: string[] = [], exits: { docker?: number; bun?: number } = {}): { code: number; calls: string[] } {
  const calls = join(bin, 'calls');
  writeFileSync(calls, '');
  const { exitCode } = Bun.spawnSync(['bash', join(ROOT, 'scripts', 'test-pg17-import.sh'), ...args], {
    env: { PATH: `${bin}:${process.env.PATH}`, CALLS: calls, RUN_EXIT: String(exits.docker ?? 0), BUN_EXIT: String(exits.bun ?? 0) },
  });
  return { code: exitCode, calls: readFileSync(calls, 'utf8').trim().split('\n') };
}

test('runs the main file against the server it started, then removes the server', () => {
  const { code, calls } = run(['-t', 'SIGKILL']);
  expect(code).toBe(0);
  const bun = calls.find(c => c.startsWith('bun'))!;
  expect(bun).toStartWith('bun required=1 url=postgresql://postgres@127.0.0.1:54321/gbrain_test test ');
  expect(bun).toEndWith(` ${MAIN} -t SIGKILL`);
  expect(calls.at(-1)).toBe('docker rm');
});

test('runs the command after -- instead', () => {
  expect(run(['--', 'bun', 'other']).calls.find(c => c.startsWith('bun'))).toEndWith('/gbrain_test other');
});

test('fails when the server does not start, and runs no test', () => {
  const { code, calls } = run([], { docker: 125 });
  expect(code).toBe(125);
  expect(calls).toEqual(['docker run', 'docker rm']);
});

test('fails when a test fails, and still removes the server', () => {
  const { code, calls } = run([], { bun: 1 });
  expect({ code, last: calls.at(-1) }).toEqual({ code: 1, last: 'docker rm' });
});

test('the main file fails without a server when one is required', () => {
  const { GBRAIN_TEST_PG17_URL: _, ...env } = process.env;
  const { exitCode, stderr } = Bun.spawnSync([process.execPath, 'test', '--timeout=60000', MAIN], { cwd: ROOT, env: { ...env, GBRAIN_TEST_REQUIRE_PG17: '1' } });
  expect({ failed: exitCode !== 0, reason: stderr.toString().includes('names no server') }).toEqual({ failed: true, reason: true });
});

test('the PostgreSQL 17 job requires a passing test from every file it runs', () => {
  const { jobs } = load(readFileSync(join(ROOT, '.github', 'workflows', 'pg17-import.yml'), 'utf8')) as { jobs: { import: { steps: { name?: string; run?: string }[] } } };
  const files = (name: string) => jobs.import.steps.find(s => s.name === name)!.run!.split(' ').filter(word => word.endsWith('.test.ts'));
  const ran = files('Import under writes and kills');
  expect(ran).toContain(MAIN);
  expect(files('Require every test to have run')).toEqual(ran);
});
