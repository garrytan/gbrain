/**
 * Bare `gbrain serve` (no --surface, no GBRAIN_SURFACE, no config mcp_surface) still defaults to
 * the full surface for backward compatibility, but emits a clear stderr warning pointing callers
 * at `--surface core` (25 memory tools, <5K tokens) and `gbrain config set mcp_surface core`.
 * Explicit --surface full / --surface core / GBRAIN_SURFACE / config mcp_surface stay silent.
 * Stdout stays pure JSON-RPC in every mode.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CORE_OPS } from '../src/mcp/surface.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');

let home = '';
let baseEnv: Record<string, string | undefined> = {};

async function probeServe(serveArgs: string[], extraEnv: Record<string, string | undefined> = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--no-env-file', CLI, 'serve', ...serveArgs],
    env: { ...baseEnv, ...extraEnv } as Record<string, string>,
    cwd: home,
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk: Buffer | Uint8Array) => { stderr += Buffer.from(chunk).toString('utf8'); });
  const client = new Client({ name: 'serve-warning-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  try {
    const listed = (await client.listTools()).tools;
    return { tools: listed, stderr };
  } finally {
    await client.close().catch(() => {});
  }
}

describe('gbrain serve bare-default warning and --surface core stdio round-trip', () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-serve-warn-'));
    baseEnv = keylessBrainEnv(process.env, home, {
      DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SURFACE: undefined,
      GBRAIN_NON_INTERACTIVE: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_BANNER: '1', NO_COLOR: '1',
    });
    const init = Bun.spawn([process.execPath, '--no-env-file', CLI, 'init', '--pglite', '--no-embedding'], {
      cwd: home, env: baseEnv as Record<string, string>, stdin: Bun.file('/dev/null'), stdout: 'pipe', stderr: 'pipe',
    });
    expect(await init.exited).toBe(0);
  }, 120_000);

  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  test('bare gbrain serve defaults to full, keeps stdout JSON-RPC clean, and emits a stderr warning naming --surface core', async () => {
    const res = await probeServe([]);
    expect(res.tools.length).toBeGreaterThan(150);
    expect(res.stderr).toContain('[gbrain serve] surface=full (source: default)');
    expect(res.stderr).toContain('[gbrain serve] WARNING:');
    expect(res.stderr).toContain('--surface core');
    expect(res.stderr).toContain('<5K tokens');
    expect(res.stderr).toContain('mcp_surface core');
  }, 90_000);

  test('explicit --surface full emits no default-full warning on stderr', async () => {
    const res = await probeServe(['--surface', 'full']);
    expect(res.tools.length).toBeGreaterThan(150);
    expect(res.stderr).toContain('[gbrain serve] surface=full (source: --surface)');
    expect(res.stderr).not.toContain('[gbrain serve] WARNING:');
  }, 90_000);

  test('GBRAIN_SURFACE=full emits no default-full warning on stderr', async () => {
    const res = await probeServe([], { GBRAIN_SURFACE: 'full' });
    expect(res.tools.length).toBeGreaterThan(150);
    expect(res.stderr).toContain('[gbrain serve] surface=full (source: env GBRAIN_SURFACE)');
    expect(res.stderr).not.toContain('[gbrain serve] WARNING:');
  }, 90_000);

  test('--surface core lists the exact 25 core memory tools with no warning and refuses non-core ops', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--no-env-file', CLI, 'serve', '--surface', 'core'],
      env: baseEnv as Record<string, string>,
      cwd: home,
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer | Uint8Array) => { stderr += Buffer.from(chunk).toString('utf8'); });
    const client = new Client({ name: 'serve-core-test', version: '1.0.0' }, { capabilities: {} });
    await client.connect(transport);
    try {
      const listed = (await client.listTools()).tools;
      expect(listed.map(t => t.name).sort()).toEqual([...CORE_OPS].sort());
      expect(stderr).toContain('[gbrain serve] surface=core (source: --surface)');
      expect(stderr).not.toContain('[gbrain serve] WARNING:');
      const who = await client.callTool({ name: 'whoami', arguments: {} });
      expect(who.isError ?? false).toBe(false);
      const blocked = await client.callTool({ name: 'request_tools', arguments: {} });
      expect(blocked.isError).toBe(true);
      const skillsBlocked = await client.callTool({ name: 'list_skills', arguments: {} });
      expect(skillsBlocked.isError).toBe(true);
    } finally {
      await client.close().catch(() => {});
    }
  }, 90_000);

  test('gbrain config set mcp_surface core writes the file plane so bare serve switches to core silently, and unset restores full', async () => {
    const cfgPath = join(home, '.gbrain', 'config.json');
    const orig = readFileSync(cfgPath, 'utf8');
    const runCfg = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, 'config', ...args], {
        cwd: home, env: baseEnv as Record<string, string>, stdin: Bun.file('/dev/null'), stdout: 'pipe', stderr: 'pipe',
      });
      const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { code, stdout, stderr };
    };
    try {
      const bad = await runCfg(['set', 'mcp_surface', 'bogus']);
      expect(bad.code).not.toBe(0);
      expect(bad.stderr).toContain('verbs, core, starter or full');

      const setCore = await runCfg(['set', 'mcp_surface', 'core']);
      expect(setCore.code, setCore.stderr).toBe(0);
      expect(JSON.parse(readFileSync(cfgPath, 'utf8')).mcp_surface).toBe('core');

      const servedCore = await probeServe([]);
      expect(servedCore.tools.map(t => t.name).sort()).toEqual([...CORE_OPS].sort());
      expect(servedCore.stderr).toContain('[gbrain serve] surface=core (source: config)');
      expect(servedCore.stderr).not.toContain('[gbrain serve] WARNING:');

      const setFull = await runCfg(['set', 'mcp_surface', 'full']);
      expect(setFull.code, setFull.stderr).toBe(0);
      const servedFull = await probeServe([]);
      expect(servedFull.tools.length).toBeGreaterThan(150);
      expect(servedFull.stderr).toContain('[gbrain serve] surface=full (source: config)');
      expect(servedFull.stderr).not.toContain('[gbrain serve] WARNING:');

      const unset = await runCfg(['unset', 'mcp_surface']);
      expect(unset.code, unset.stderr).toBe(0);
      expect(JSON.parse(readFileSync(cfgPath, 'utf8')).mcp_surface).toBeUndefined();
    } finally {
      writeFileSync(cfgPath, orig);
    }
  }, 120_000);
});
