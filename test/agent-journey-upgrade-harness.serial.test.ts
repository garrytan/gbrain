/**
 * Agent operator wave H4: upgrade fixture (3), split from test/agent-journey-upgrade.serial.test.ts, whose header lists
 * every row. A pre-surface Claude Code registration, a Codex config.toml registration and a bare-`gbrain` registration
 * answer initialize + tools/list + recall, and `doctor --only harness_wiring` reports each.
 *
 * Serial: subprocess CLIs and real MCP sessions over a temp PGLite brain.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { DoctorHome, GbrainRun } from './helpers/doctor-json-golden.ts';
import { CLI, MARKER, childEnv, cleanUp, run, upgradedBrain } from './helpers/agent-journey-upgrade.ts';

afterAll(cleanUp);

interface McpSession { client: Client; close: () => Promise<void> }

async function stdioSession(command: string, args: string[], env: Record<string, string>, cwd: string): Promise<McpSession> {
  const transport = new StdioClientTransport({ command, args, env, cwd, stderr: 'pipe' });
  const client = new Client({ name: 'registered-harness', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport, { timeout: 60_000 });
  return { client, close: () => client.close() };
}

function body(res: unknown): unknown {
  return JSON.parse((res as { content: Array<{ text: string }> }).content[0].text);
}

describe('(3) harness configs registered before the upgrade', () => {
  let h: DoctorHome;
  beforeAll(async () => {
    h = await upgradedBrain('upgrade-harness');
    writeFileSync(join(h.home, 'bin', 'gbrain'), `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${CLI}" "$@"\n`);
    chmodSync(join(h.home, 'bin', 'gbrain'), 0o755);
  }, 180_000);

  const clear = () => {
    rmSync(join(h.home, '.claude.json'), { force: true });
    rmSync(join(h.home, '.codex'), { recursive: true, force: true });
  };

  async function registeredRecall(command: string, args: string[], regEnv: Record<string, string>) {
    const s = await stdioSession(command, args, { ...childEnv(h), ...regEnv }, h.work);
    try {
      const tools = (await s.client.listTools()).tools.map(t => t.name);
      expect(tools).toContain('recall');
      expect(tools).not.toContain('gbrain_status');
      const res = await s.client.callTool({ name: 'recall', arguments: { query: MARKER } }) as { isError?: boolean };
      expect(res.isError).toBeFalsy();
      expect(JSON.stringify(body(res))).toContain(MARKER);
      return tools;
    } finally {
      await s.close();
    }
  }

  function harnessCheck(r: GbrainRun): Record<string, any> {
    const check = (r.json as { checks?: Array<Record<string, any>> } | null)?.checks?.find(c => c.name === 'harness_wiring');
    if (!check) throw new Error(`no harness_wiring check: ${r.stdout.slice(0, 500)} ${r.stderr.slice(0, 500)}`);
    return check;
  }

  /** The registration still answers; the only warning is the brain-first block an older install never wrote, and its fix clears it. */
  async function expectWiredThenBlockFixed(harness: 'claude-code' | 'codex') {
    const before = harnessCheck(await run(h, ['doctor', '--only', 'harness_wiring', '--json']));
    expect(before, JSON.stringify(before)).toMatchObject({ status: 'warn', details: { harness, reason: 'wired_running', smoke: 'smoke_passed', instructions: expect.arrayContaining([expect.objectContaining({ harness, state: 'missing' })]) }, fix: { argv: ['gbrain', 'setup', harness, '--instructions-only'] } });
    const fixed = await run(h, ['setup', harness, '--instructions-only', '--json']);
    expect(fixed.exitCode, fixed.stderr).toBe(0);
    const after = harnessCheck(await run(h, ['doctor', '--only', 'harness_wiring', '--json']));
    // The block is fixed; a registration written before the launcher (#8426) still starts serve in the session's directory, so doctor hands it to the user.
    expect(after, JSON.stringify(after)).toMatchObject({ status: 'warn', details: { harness, reason: 'wired_running', smoke: 'smoke_passed', code: 'hook_session_cwd', hook_launcher: { harness, lane: 'mcp', reason: 'session_cwd', owner: 'none' }, instructions: expect.arrayContaining([expect.objectContaining({ harness, state: 'current' })]) }, fix: { actor: 'user' } });
  }

  test('a pre-surface Claude Code registration (`serve`, no --surface) keeps the full catalog and recalls', async () => {
    clear();
    const regEnv = { GBRAIN_HOME: h.home, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    writeFileSync(join(h.home, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: { type: 'stdio', command: process.execPath, args: ['--no-env-file', CLI, 'serve'], env: regEnv } } }));
    const tools = await registeredRecall(process.execPath, ['--no-env-file', CLI, 'serve'], regEnv);
    expect(tools).toContain('search');
    await expectWiredThenBlockFixed('claude-code');
  }, 120_000);

  test('a Codex config.toml registration keeps working and doctor reports it', async () => {
    clear();
    mkdirSync(join(h.home, '.codex'), { recursive: true });
    writeFileSync(join(h.home, '.codex', 'config.toml'), [
      'model = "gpt-example"', '', '[mcp_servers.gbrain]', `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify(['--no-env-file', CLI, 'serve', '--surface', 'verbs'])}`,
      `env = { GBRAIN_HOME = ${JSON.stringify(h.home)}, GBRAIN_SKIP_STARTUP_HOOKS = "1" }`, '',
    ].join('\n'));
    await registeredRecall(process.execPath, ['--no-env-file', CLI, 'serve', '--surface', 'verbs'], { GBRAIN_HOME: h.home, GBRAIN_SKIP_STARTUP_HOOKS: '1' });
    await expectWiredThenBlockFixed('codex');
  }, 120_000);

  test('a bare `gbrain serve` registration still answers on a PATH that has gbrain; doctor flags it with the rewire fix', async () => {
    clear();
    writeFileSync(join(h.home, '.claude.json'), JSON.stringify({ mcpServers: { gbrain: { command: 'gbrain', args: ['serve'] } } }));
    await registeredRecall('gbrain', ['serve'], {});
    const check = harnessCheck(await run(h, ['doctor', '--only', 'harness_wiring', '--json']));
    expect(check).toMatchObject({ status: 'warn', details: { harness: 'claude-code', reason: 'bare_binary' } });
    expect(check.fix?.argv?.[0] ?? check.fix_unavailable_reason, JSON.stringify(check)).toBeTruthy();
  }, 120_000);
});
