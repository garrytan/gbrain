/**
 * GST-3216 PR 4: Codex's SessionEnd hook detaches the gbrain process that banks the session, so that process has no
 * Codex above it and agent-launch detection read every headless worker as the owner (HARN-1's owner-identity run:
 * 4 of 4 detected-launch Codex worker briefs filed as the owner's). The hook's shell now records its ancestry before it
 * detaches. Fail-first: a fake Codex orchestrator launches a fake headless worker whose SessionEnd command is gbrain's
 * own; the detached probe resolves the speaker the way the hook does. Each fake runs detached from the test runner, so a
 * harness the suite itself runs under is not in its ancestry. The owner running codex exec stays the owner, a prompt's
 * own lines never pass for processes, and the npm wrapper that runs the native binary as its child is not a launcher.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildCodexSessionEndCommand } from '../src/core/bootstrap/codex-hooks.ts';
import { detectAgentLaunched, hookAncestry, type AncestorProcess } from '../src/core/context/session-speaker.ts';

setDefaultTimeout(60_000);

const SPEAKER = resolve(import.meta.dir, '../src/core/context/session-speaker.ts');
const BIG = 'Brief:\n' + 'x'.repeat(20_000);
const NUMBERED = 'Plan:\n1. read the code\n2. Use codex to check\n' + Array.from({ length: 12 }, (_, i) => `${i + 3}. step`).join('\n');
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'gb-codex-speaker-'));
  mkdirSync(join(dir, 'bin'));
  // A fake codex: "exec orchestrate <prompt>" launches a headless worker from a shell, as an orchestrator's shell tool
  // does; "exec work <prompt>" runs the SessionEnd command the way Codex does ($SHELL -lc, payload on stdin) and exits.
  writeFileSync(join(dir, 'bin', 'codex'), ['#!/bin/sh', 'case "$2" in',
    `  orchestrate) sh -c '"$0" exec work "$1"' "$0" "$3"; sleep 2 ;;`,
    '  work) printf "{\\"session_id\\":\\"s1\\"}" | sh -c "$HOOK_CMD" ;;', 'esac', ''].join('\n'));
  // A fake gbrain: waits until the hook's shells are gone, then resolves the speaker as the hook does.
  writeFileSync(join(dir, 'probe.ts'), [
    `import { resolveSessionSpeaker } from ${JSON.stringify(SPEAKER)};`,
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.PROBE_OUT!, JSON.stringify(resolveSessionSpeaker({ env: process.env })));", ''].join('\n'));
  writeFileSync(join(dir, 'bin', 'gbrain'), ['#!/bin/sh', 'sleep 0.5', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, 'probe.ts'))}`, ''].join('\n'));
  // The npm install: a node entry script that runs the native binary as its child with the same arguments.
  const pkg = join(dir, 'node_modules', '@openai', 'codex');
  mkdirSync(join(pkg, 'bin'), { recursive: true });
  mkdirSync(join(pkg, 'vendor', 'codex'), { recursive: true });
  writeFileSync(join(pkg, 'vendor', 'codex', 'codex'), readFileSync(join(dir, 'bin', 'codex')));
  writeFileSync(join(pkg, 'bin', 'codex.js'), `const r = require('node:child_process').spawnSync(${JSON.stringify(join(pkg, 'vendor', 'codex', 'codex'))}, process.argv.slice(2), { stdio: 'inherit' });\nprocess.exit(r.status ?? 1);\n`);
  writeFileSync(join(dir, 'bin', 'codex-npm'), ['#!/bin/sh', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(pkg, 'bin', 'codex.js'))} "$@"`, ''].join('\n'));
  for (const f of ['codex', 'gbrain', 'codex-npm']) chmodSync(join(dir, 'bin', f), 0o755);
  chmodSync(join(pkg, 'vendor', 'codex', 'codex'), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function sessionEnd(stage: 'orchestrate' | 'work', name: string, prompt = 'task', viaPs = false, codex = 'codex', extra: Record<string, string> = {}): Promise<unknown> {
  const out = join(dir, name);
  const hook = buildCodexSessionEndCommand(join(dir, 'bin', 'gbrain'));
  const env: Record<string, string | undefined> = { ...process.env, HOOK_CMD: viaPs ? hook.replaceAll('/proc/$p/stat', '/nonexistent/$p/stat') : hook, PROBE_OUT: out, ...extra };
  delete env.GBRAIN_SESSION_AGENT;
  delete env.GBRAIN_HOOK_ANCESTRY;
  // Started in the background of a shell that exits at once, so the fake codex leaves the test runner's ancestry.
  const started = spawnSync('/bin/sh', ['-c', '"$0" exec "$1" "$2" </dev/null >/dev/null 2>&1 &', join(dir, 'bin', codex), stage, prompt], { env, stdio: 'ignore' });
  expect(started.status).toBe(0);
  for (let i = 0; i < 150 && !existsSync(out); i++) await Bun.sleep(100);
  return JSON.parse(readFileSync(out, 'utf8'));
}

const AGENT = { kind: 'agent', principal: 'agent-launched', source: 'detected' };

describe.skipIf(process.platform === 'win32')('Codex SessionEnd speaker', () => {
  test('a headless worker another Codex launched is an agent\'s, though the banking process is detached', async () => {
    expect(await sessionEnd('orchestrate', 'worker.json')).toEqual(AGENT);
  });

  test('the owner running codex exec is still the owner', async () => {
    expect(await sessionEnd('work', 'owner.json')).toEqual({ kind: 'owner' });
  });

  test('a prompt\'s own numbered lines, one naming codex, never pass for processes', async () => {
    expect(await sessionEnd('work', 'owner-numbered.json', NUMBERED)).toEqual({ kind: 'owner' });
    expect(await sessionEnd('orchestrate', 'worker-numbered.json', NUMBERED)).toEqual(AGENT);
  });

  test('without /proc (macOS) one ps snapshot gives the same verdicts, whatever x the hook inherits', async () => {
    expect(await sessionEnd('orchestrate', 'worker-ps.json', NUMBERED, true)).toEqual(AGENT);
    expect(await sessionEnd('work', 'owner-ps.json', NUMBERED, true)).toEqual({ kind: 'owner' });
    expect(await sessionEnd('orchestrate', 'worker-ps-x.json', 'task', true, 'codex', { x: '999 1 bogus' })).toEqual(AGENT);
    // An inherited x stays exported unless unset; a process table larger than the exec limit then never reaches awk.
    const big = Array.from({ length: 6 }, () => Bun.spawn(['/bin/sh', '-c', 'sleep 60', '_', ...Array.from({ length: 5 }, () => 'a'.repeat(120_000))], { stdio: ['ignore', 'ignore', 'ignore'] }));
    try {
      expect(await sessionEnd('orchestrate', 'worker-ps-x-big.json', 'task', true, 'codex', { x: '1' })).toEqual(AGENT);
    } finally {
      for (const p of big) p.kill();
    }
  });

  test('a prompt of any length keeps the npm wrapper matched and the launcher in view', async () => {
    expect(await sessionEnd('work', 'owner-npm.json', BIG, false, 'codex-npm')).toEqual({ kind: 'owner' });
    expect(await sessionEnd('work', 'owner-npm-ps.json', BIG, true, 'codex-npm')).toEqual({ kind: 'owner' });
    expect(await sessionEnd('orchestrate', 'worker-big.json', BIG)).toEqual(AGENT);
  });
});

test('the npm codex wrapper running the native binary with the same arguments is not a launcher', () => {
  const native: AncestorProcess = { pid: 40, args: ['/x/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex', 'exec', '--json', '-'] };
  const wrapper: AncestorProcess = { pid: 39, args: ['node', '/x/node_modules/@openai/codex/bin/codex.js', 'exec', '--json', '-'] };
  const shell: AncestorProcess = { pid: 38, args: ['/bin/bash', '-lc', 'run-workers'] };
  const orchestrator: AncestorProcess = { pid: 30, args: ['/x/node_modules/@openai/codex/vendor/x86_64-unknown-linux-musl/codex/codex', 'exec', '--json', '-'] };
  expect(detectAgentLaunched([native, wrapper, { pid: 2, args: ['zsh'] }])).toBe(false);
  expect(detectAgentLaunched([native, wrapper, shell, orchestrator])).toBe(true);
  expect(detectAgentLaunched([native, shell, orchestrator])).toBe(true);
  expect(detectAgentLaunched([native, orchestrator, { pid: 2, args: ['zsh'] }])).toBe(true);
});

test('a recorded ancestry is read nearest first; a malformed, empty or unreadable record falls back to the live one', () => {
  const file = join(dir, 'ancestry');
  const hex = (s: string) => Buffer.from(s).toString('hex');
  writeFileSync(file, [`41 p ${hex('/opt/codex\0exec\0line one\nline two\0')}`, `12 s ${hex('  1 /bin/bash -lc run')}`, '0 p 00', '9 p zz', ''].join('\n'));
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: file })).toEqual([{ pid: 41, args: ['/opt/codex', 'exec', 'line one\nline two'] }, { pid: 12, args: ['/bin/bash', '-lc', 'run'] }]);
  writeFileSync(file, '');
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: file }).length).toBeGreaterThan(0);
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: join(dir, 'missing') }).length).toBeGreaterThan(0);
});

test.skipIf(process.platform === 'win32')('a record that is not a regular file is never read: no hang on a FIFO, no unbounded read of a device', () => {
  const fifo = join(dir, 'ancestry-fifo');
  expect(spawnSync('mkfifo', [fifo]).status).toBe(0);
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: fifo }).length).toBeGreaterThan(0);
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: '/dev/zero' }).length).toBeGreaterThan(0);
});
