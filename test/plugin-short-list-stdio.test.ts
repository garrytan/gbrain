/**
 * The Claude Code plugin's real start line: the committed manifest's command
 * and args, run through the committed launcher over a real MCP stdio session
 * on a keyless PGLite brain, for the plugin and both variants.
 *
 * Protects: tools/list shows the same short list `gbrain setup claude-code`
 * gives, request_tools {tools} adds a tool to it, request_tools {surface}
 * says that it adds nothing and how to load by name, GBRAIN_SURFACE keeps the
 * list the user chose, the ambient-writeback rule names no unlisted tool, and
 * a fix that names one says how to load it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { STARTER_PROFILE } from '../src/core/mcp-registration.ts';
import { operations } from '../src/core/operations.ts';
import { advertisedOps, filterOpsForSurface, type McpSurface } from '../src/mcp/surface.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';
import { waitFor } from './helpers/wait-for.ts';

const ROOT = join(import.meta.dir, '..');
const surfaceNames = (s: McpSurface) => filterOpsForSurface(operations, s).map(o => o.name);
const SHORT = advertisedOps(filterOpsForSurface(operations, STARTER_PROFILE.surface), STARTER_PROFILE.surface, STARTER_PROFILE.advertise).map(o => o.name).sort();

let home: string;
let env: Record<string, string>;
const cli = (args: string[]) => spawnSync('bun', ['--no-env-file', 'run', 'src/cli.ts', ...args], { cwd: ROOT, env, encoding: 'utf8' });

interface Session { client: Client; instructions: string; listChanged: () => number; close: () => Promise<void> }

async function plugin(extraEnv: Record<string, string> = {}, root = ROOT): Promise<Session> {
  const server = JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')).mcpServers.gbrain as { command: string; args: string[]; cwd: string };
  const at = (s: string) => s.replace('${CLAUDE_PLUGIN_ROOT}', root);
  const transport = new StdioClientTransport({ command: at(server.command), args: server.args, cwd: at(server.cwd), env: { ...env, ...extraEnv }, stderr: 'ignore' });
  const client = new Client({ name: 'claude-code', version: '1.0.0' }, { capabilities: {} });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changed++; });
  await client.connect(transport);
  return { client, instructions: client.getInstructions() ?? '', listChanged: () => changed, close: async () => { await client.close().catch(() => {}); await transport.close().catch(() => {}); } };
}
const names = async (s: Session) => (await s.client.listTools()).tools.map(t => t.name).sort();
type Result = { content: Array<{ text: string }>; isError?: boolean; _meta?: { gbrain_notices?: Array<{ code: string }> } };
const call = async (s: Session, name: string, args: Record<string, unknown> = {}) => await s.client.callTool({ name, arguments: args }) as unknown as Result;

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-plugin-short-list-'));
  const bin = join(home, 'gbrain-under-test');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" --no-env-file run "${join(ROOT, 'src/cli.ts')}" "$@"\n`);
  chmodSync(bin, 0o755);
  env = keylessBrainEnv(process.env, home, { DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_REMOTE_CLIENT_SECRET: undefined, GBRAIN_SURFACE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined, GBRAIN_NO_ONBOARD_NUDGE: '1', GBRAIN_BIN: bin });
  delete env.GBRAIN_SOURCE;
  expect(cli(['init', '--pglite', '--no-embedding', '--non-interactive']).status).toBe(0);
}, 120_000);

afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

describe('the Claude Code plugin start line', () => {
  test('lists what gbrain setup claude-code lists; {tools} adds one, {surface} explains itself', async () => {
    const s = await plugin();
    try {
      expect(await names(s)).toEqual(SHORT);
      expect(SHORT.length).toBeLessThan(15);
      const calledSurface = JSON.parse((await call(s, 'request_tools', { surface: 'full' })).content[0]!.text);
      expect(calledSurface).toMatchObject({ surface: 'full', widened: false });
      expect(calledSurface.note).toContain('This call added nothing to your tool list. To add the tools you need, name them: request_tools {"tools":["<name>"]}.');
      expect(await names(s)).toEqual(SHORT);
      const catalog = JSON.parse((await call(s, 'request_tools')).content[0]!.text);
      expect(catalog.note).toContain('it also adds those tools to your tool list');
      expect(catalog.note).not.toContain('{surface:');

      const loaded = JSON.parse((await call(s, 'request_tools', { tools: ['put_pages'] })).content[0]!.text);
      expect(loaded).toMatchObject({ listed: true });
      await waitFor(() => s.listChanged() > 0, { timeoutMs: 10_000 });
      expect(await names(s)).toEqual([...SHORT, 'put_pages'].sort());

      const combined = JSON.parse((await call(s, 'request_tools', { surface: 'full', tools: ['onboarding_off'] })).content[0]!.text);
      expect(combined).toMatchObject({ listed: true, tools: [{ name: 'onboarding_off' }] });
      expect(await names(s)).toEqual([...SHORT, 'put_pages', 'onboarding_off'].sort());
    } finally {
      await s.close();
    }
  }, 120_000);

  test('a fix that names an unlisted tool says how to load it, once; a page that names one does not', async () => {
    const s = await plugin();
    try {
      await names(s);
      const saved = await call(s, 'put_page', { slug: 'notes/tools', content: '---\ntype: note\ntitle: Tools\n---\nUse edit_page or `takes_list` to change this.\n', wait_ms: 20_000 });
      expect(saved.isError).toBeFalsy();
      const read = await call(s, 'get_page', { slug: 'notes/tools' });
      expect(JSON.stringify(read)).toContain('takes_list');
      expect(read.content.some(c => c.text.includes('tool_not_listed'))).toBe(false);

      const refused = await call(s, 'get_page', { slug: 'notes/tools', as_of: '2020-01-01' });
      expect(refused.isError).toBe(true);
      expect(refused.content).toHaveLength(1);
      const envelope = JSON.parse(refused.content[0]!.text) as { notices?: Array<{ code: string; why: string }> };
      const told = envelope.notices?.filter(n => n.code === 'tool_not_listed') ?? [];
      expect(told).toHaveLength(1);
      expect(told[0]!.why).toMatch(/request_tools \{"tools":\["[a-z_",]+"\]\}/);
      const again = JSON.parse((await call(s, 'get_page', { slug: 'notes/tools', as_of: '2020-01-01' })).content[0]!.text) as { notices?: Array<{ code: string }> };
      expect(again.notices?.some(n => n.code === 'tool_not_listed') ?? false).toBe(false);
    } finally {
      await s.close();
    }
  }, 120_000);

  test('with automatic capture on, the server instructions name no unlisted tool', async () => {
    expect(cli(['config', 'set', 'memory.auto_writeback', 'salient']).status).toBe(0);
    try {
      const s = await plugin();
      const full = await (async () => { try { return s.instructions; } finally { await s.close(); } })();
      expect(full).toContain('Ambient memory writeback');
      expect(full).not.toContain('extract_facts');
      const wide = await plugin({ GBRAIN_SURFACE: 'full' });
      try { expect(wide.instructions).toContain('extract_facts'); } finally { await wide.close(); }
    } finally {
      cli(['config', 'set', 'memory.auto_writeback', 'off']);
    }
  }, 120_000);

  test('GBRAIN_SURFACE keeps the list the user chose', async () => {
    for (const surface of ['full', 'starter', 'verbs'] as const) {
      const s = await plugin({ GBRAIN_SURFACE: surface });
      try {
        const listed = await names(s);
        if (surface === 'full') {
          expect(listed.length).toBeGreaterThan(150);
          expect(listed).toContain('put_pages');
        } else {
          expect(listed.length).toBeGreaterThan(5);
          expect(listed.filter(n => !surfaceNames(surface).includes(n))).toEqual([]);
          if (surface === 'starter') expect(listed.length).toBeGreaterThan(SHORT.length);
        }
      } finally {
        await s.close();
      }
    }
  }, 120_000);

  for (const variant of ['gbrain-coding', 'gbrain-daily']) {
    test(`${variant} lists the same`, async () => {
      const s = await plugin({}, join(ROOT, 'plugin-variants', variant));
      try { expect(await names(s)).toEqual(SHORT); } finally { await s.close(); }
    }, 60_000);
  }
});
