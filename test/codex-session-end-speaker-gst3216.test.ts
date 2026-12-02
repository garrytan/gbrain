/**
 * GST-3216 PR 4: Codex's SessionEnd hook detaches the gbrain process that banks the session, so that process has no
 * Codex above it and agent-launch detection read every headless worker as the owner (HARN-1's owner-identity run:
 * 4 of 4 detected-launch Codex worker briefs filed as the owner's). The hook's shell now records its ancestry before it
 * detaches. Fail-first: a fake Codex orchestrator launches a fake headless worker whose SessionEnd command is gbrain's
 * own; the detached probe resolves the speaker the way the hook does. The owner running codex exec stays the owner, and
 * the npm wrapper that runs the native binary as its child is not a launcher.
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
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'gb-codex-speaker-'));
  mkdirSync(join(dir, 'bin'));
  // A fake codex: "exec orchestrate" launches a headless worker from a shell, as an orchestrator's shell tool does;
  // "exec work" runs the SessionEnd command the way Codex does ($SHELL -lc, payload on stdin) and exits.
  writeFileSync(join(dir, 'bin', 'codex'), ['#!/bin/sh', 'case "$2" in',
    '  orchestrate) sh -c "\"$0\" exec work"; sleep 2 ;;',
    '  work) printf "{\\"session_id\\":\\"s1\\"}" | sh -c "$HOOK_CMD" ;;', 'esac', ''].join('\n'));
  // A fake gbrain: waits until the hook's shells are gone, then resolves the speaker as the hook does.
  writeFileSync(join(dir, 'probe.ts'), [
    `import { resolveSessionSpeaker } from ${JSON.stringify(SPEAKER)};`,
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.PROBE_OUT!, JSON.stringify(resolveSessionSpeaker({ env: process.env })));", ''].join('\n'));
  writeFileSync(join(dir, 'bin', 'gbrain'), ['#!/bin/sh', 'sleep 0.5', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(dir, 'probe.ts'))}`, ''].join('\n'));
  for (const f of ['codex', 'gbrain']) chmodSync(join(dir, 'bin', f), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function sessionEnd(stage: 'orchestrate' | 'work', out: string): Promise<unknown> {
  const env: Record<string, string | undefined> = { ...process.env, HOOK_CMD: buildCodexSessionEndCommand(join(dir, 'bin', 'gbrain')), PROBE_OUT: out };
  delete env.GBRAIN_SESSION_AGENT;
  delete env.GBRAIN_HOOK_ANCESTRY;
  expect(spawnSync('/bin/sh', [join(dir, 'bin', 'codex'), 'exec', stage], { env, stdio: 'ignore' }).status).toBe(0);
  for (let i = 0; i < 150 && !existsSync(out); i++) await Bun.sleep(100);
  return JSON.parse(readFileSync(out, 'utf8'));
}

describe.skipIf(process.platform === 'win32')('Codex SessionEnd speaker', () => {
  test('a headless worker another Codex launched is an agent\'s, though the banking process is detached', async () => {
    expect(await sessionEnd('orchestrate', join(dir, 'worker.json'))).toEqual({ kind: 'agent', principal: 'agent-launched', source: 'detected' });
  });

  test('the owner running codex exec is still the owner', async () => {
    expect(await sessionEnd('work', join(dir, 'owner.json'))).toEqual({ kind: 'owner' });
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
});

test('a recorded ancestry is read nearest first; an empty or unreadable record falls back to the live one', () => {
  const file = join(dir, 'ancestry');
  writeFileSync(file, '41 /opt/codex exec --json -\n12 /bin/bash -lc run\n0 bogus\n');
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: file })).toEqual([{ pid: 41, args: ['/opt/codex', 'exec', '--json', '-'] }, { pid: 12, args: ['/bin/bash', '-lc', 'run'] }]);
  writeFileSync(file, '');
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: file }).length).toBeGreaterThan(0);
  expect(hookAncestry({ GBRAIN_HOOK_ANCESTRY: join(dir, 'missing') }).length).toBeGreaterThan(0);
});
