/**
 * `mcp.advertised_surface` narrows what tools/list shows without narrowing
 * what can be called. On stdio: a tool outside the listed set is still
 * callable, and once request_tools describes it, it joins this session's
 * list (tools/list_changed). The callable ceiling (--surface) still blocks.
 * Initialize instructions name request_tools when tools are left unlisted.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { operations } from '../src/core/operations.ts';
import { advertisedOps, filterOpsForSurface, paramCallable, parseAdvertiseFlag, resolveAdvertisedSurface } from '../src/mcp/surface.ts';
import { VERB_NAMES } from '../src/core/verbs.ts';
import { buildMcpInstructions } from '../src/mcp/instructions.ts';
import { keylessBrainEnv } from './helpers/provider-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const VERBS = filterOpsForSurface(operations, 'verbs').map(o => o.name);
/** What a verbs listing shows on a wider callable surface: the seven verbs, correct (GST-4058) and request_tools. */
const VERBS_LISTING = [...VERBS, 'correct', 'request_tools'].sort();
let home: string;

function childEnv(): Record<string, string> {
  return keylessBrainEnv(process.env, home, {
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined,
    GBRAIN_NON_INTERACTIVE: '1', GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_NO_BANNER: '1', NO_COLOR: '1',
  });
}

async function gbrain(args: string[]): Promise<{ code: number; out: string }> {
  const proc = Bun.spawn([process.execPath, '--no-env-file', CLI, ...args], { cwd: home, env: childEnv(), stdin: Bun.file('/dev/null'), stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, out: `${stdout}\n${stderr}` };
}

async function session<T>(serveArgs: string[], fn: (client: Client, changed: () => number) => Promise<T>): Promise<T> {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--no-env-file', CLI, 'serve', ...serveArgs], env: childEnv(), cwd: home, stderr: 'pipe' });
  const client = new Client({ name: 'advertised-surface', version: '1' }, { capabilities: {} });
  let changes = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { changes++; });
  await client.connect(transport);
  try { return await fn(client, () => changes); } finally { await client.close().catch(() => {}); }
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-advertised-'));
  const init = await gbrain(['init', '--pglite', '--no-embedding']);
  if (init.code !== 0) throw new Error(`init failed: ${init.out}`);
  const set = await gbrain(['config', 'set', 'mcp.advertised_surface', 'verbs']);
  if (set.code !== 0) throw new Error(`config set failed: ${set.out}`);
}, 180_000);
afterAll(() => { rmSync(home, { recursive: true, force: true }); });

describe('advertised surface (pure)', () => {
  test('narrows the callable list, never widens it, and keeps request_tools so the rest stays reachable', () => {
    const full = filterOpsForSurface(operations, 'full');
    expect(advertisedOps(full, 'full', 'verbs').map(o => o.name).sort()).toEqual(VERBS_LISTING);
    expect(advertisedOps(full.filter(o => o.name !== 'request_tools'), 'full', 'verbs').map(o => o.name)).not.toContain('request_tools');
    const verbs = filterOpsForSurface(operations, 'verbs');
    expect(advertisedOps(verbs, 'verbs', 'full')).toBe(verbs);
    expect(advertisedOps(full, 'full', null)).toBe(full);
  });

  test('GST-4058: a verbs listing on a wider callable surface adds correct; the verbs surface itself stays the seven frozen verbs', () => {
    const starter = filterOpsForSurface(operations, 'starter');
    expect(advertisedOps(starter, 'starter', 'verbs').map(o => o.name).sort()).toEqual(VERBS_LISTING);
    expect(advertisedOps(starter.filter(o => o.name !== 'correct'), 'starter', 'verbs').map(o => o.name)).not.toContain('correct');
    expect(VERB_NAMES.length).toBe(7);
    expect(VERBS.sort()).toEqual([...VERB_NAMES].sort());
    expect(VERBS).not.toContain('correct');
    const verbs = filterOpsForSurface(operations, 'verbs');
    expect(advertisedOps(verbs, 'verbs', 'verbs').map(o => o.name).sort()).toEqual([...VERB_NAMES].sort());
  });

  test('GST-4058: a starter caller can follow the resume call a stopped correction names as its next step', () => {
    const correct = operations.find(o => o.name === 'correct')!;
    expect(paramCallable(correct, 'resume', 'starter')).toBe(true);
    expect(paramCallable(correct, 'scope', 'starter')).toBe(false);
  });

  test('the --advertise flag wins over both config planes', async () => {
    const engine = { getConfig: async (k: string) => (k === 'mcp.advertised_surface' ? 'starter' : null) } as never;
    expect(await resolveAdvertisedSurface(engine, { mcp: { advertised_surface: 'starter' } } as never, 'verbs')).toBe('verbs');
    expect(await resolveAdvertisedSurface(engine, null, null)).toBe('starter');
    expect(parseAdvertiseFlag(['--surface', 'full', '--advertise', 'verbs'])).toBe('verbs');
    expect(parseAdvertiseFlag(['--surface', 'full'])).toBeNull();
    expect(() => parseAdvertiseFlag(['--advertise', 'everything'])).toThrow('--advertise takes verbs, core, starter or full');
    expect(() => parseAdvertiseFlag(['--advertise'])).toThrow('--advertise takes verbs, core, starter or full');
    expect(parseAdvertiseFlag(['--advertise=verbs'])).toBe('verbs');
    expect(() => parseAdvertiseFlag(['--advertise=everything'])).toThrow('--advertise takes verbs, core, starter or full');
  });

  test('the database plane wins over the file plane; unrecognized values advertise everything', async () => {
    const engine = { getConfig: async (k: string) => (k === 'mcp.advertised_surface' ? 'starter' : null) } as never;
    expect(await resolveAdvertisedSurface(engine, { mcp: { advertised_surface: 'verbs' } } as never)).toBe('starter');
    expect(await resolveAdvertisedSurface(null, { mcp: { advertised_surface: 'verbs' } } as never)).toBe('verbs');
    const junk = { getConfig: async () => 'everything' } as never;
    expect(await resolveAdvertisedSurface(junk, { mcp: { advertised_surface: 'verbs' } } as never)).toBeNull();
  });

  test('instructions name request_tools only when tools are unlisted and request_tools is callable', () => {
    expect(buildMcpInstructions({ tools: { callable: () => true, hiddenCallable: 130 } })).toContain('130 more are callable. Call request_tools');
    expect(buildMcpInstructions({ tools: { callable: () => true } })).not.toContain('more are callable');
    expect(buildMcpInstructions({ tools: { callable: n => n !== 'request_tools', hiddenCallable: 5 } })).not.toContain('more are callable');
    // GST-6468 PR 1a: hidden edit_page cue appears ONLY when edit_page is actually unlisted-callable (never leaks to read-only grants).
    expect(buildMcpInstructions({ tools: { callable: n => n === 'request_tools', unlistedCallable: n => n === 'get_page' || n === 'edit_page', hiddenCallable: 25 } })).toContain('["get_page", "edit_page"]');
    expect(buildMcpInstructions({ tools: { callable: n => n === 'request_tools', unlistedCallable: n => n === 'search', hiddenCallable: 5 } })).not.toContain('edit_page');
  });
});

describe('stdio session', () => {
  test('lists the verbs, calls an unlisted tool, and lists it once request_tools describes it', async () => {
    await session([], async (client, changed) => {
      const listed = (await client.listTools()).tools.map(t => t.name);
      expect(listed.sort()).toEqual(VERBS_LISTING);
      expect(listed).not.toContain('put_page');
      const put = await client.callTool({ name: 'put_page', arguments: { slug: 'notes/advertised', content: '---\ntype: note\ntitle: Advertised\n---\nHidden but callable.\n' } });
      expect(put.isError).toBeFalsy();
      const req = await client.callTool({ name: 'request_tools', arguments: { tools: ['put_page'] } });
      expect(req.isError).toBeFalsy();
      for (let i = 0; i < 50 && changed() === 0; i++) await Bun.sleep(50);
      expect(changed()).toBe(1);
      expect((await client.listTools()).tools.map(t => t.name)).toContain('put_page');
    });
  }, 120_000);

  test('search rows carry id when fetch is callable: callable full / advertised starter yes, a starter session only after request_tools widens it', async () => {
    const rowsOf = (res: unknown) => JSON.parse((res as { content: Array<{ text: string }> }).content[0].text) as Array<Record<string, unknown>>;
    const advertise = await gbrain(['config', 'set', 'mcp.advertised_surface', 'starter']);
    expect(advertise.code).toBe(0);
    try {
      await session([], async (client) => {
        const listed = (await client.listTools()).tools.map(t => t.name);
        expect(listed).toContain('search');
        expect(listed).not.toContain('fetch');
        const put = await client.callTool({ name: 'put_page', arguments: { slug: 'notes/lean-id', content: '---\ntype: note\ntitle: Lean id\n---\nThe quokka ledger lives here.\n' } });
        expect(put.isError).toBeFalsy();
        const rows = rowsOf(await client.callTool({ name: 'search', arguments: { query: 'quokka ledger' } }));
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(r => typeof r.id === 'string')).toBe(true);
      });
      await session(['--surface', 'starter'], async (client) => {
        const before = rowsOf(await client.callTool({ name: 'search', arguments: { query: 'quokka ledger' } }));
        expect(before.length).toBeGreaterThan(0);
        expect(before.some(r => 'id' in r)).toBe(false);
        expect(before.every(r => typeof r.slug === 'string' && typeof r.source_id === 'string')).toBe(true);
        const widen = await client.callTool({ name: 'request_tools', arguments: { surface: 'full' } });
        expect(widen.isError).toBeFalsy();
        const after = rowsOf(await client.callTool({ name: 'search', arguments: { query: 'quokka ledger' } }));
        expect(after.every(r => typeof r.id === 'string')).toBe(true);
        const fetched = await client.callTool({ name: 'fetch', arguments: { id: after[0].id } });
        expect(fetched.isError).toBeFalsy();
      });
    } finally {
      const restore = await gbrain(['config', 'set', 'mcp.advertised_surface', 'verbs']);
      expect(restore.code).toBe(0);
    }
  }, 180_000);

  test('serve --surface full --advertise verbs (an explicit full registration) lists the verbs and request_tools over any config, instructs from that list, and keeps every operation callable', async () => {
    const advertise = await gbrain(['config', 'set', 'mcp.advertised_surface', 'full']);
    expect(advertise.code).toBe(0);
    try {
      await session(['--surface', 'full', '--advertise', 'verbs'], async (client) => {
        const listed = (await client.listTools()).tools.map(t => t.name);
        expect(listed.sort()).toEqual(VERBS_LISTING);
        const instructions = client.getInstructions() ?? '';
        expect(instructions).toContain('Use `recall` before external lookup');
        expect(instructions).toContain('more are callable. Call request_tools');
        expect(instructions).not.toContain('Use `search` or `query` before external lookup');
        const put = await client.callTool({ name: 'put_page', arguments: { slug: 'notes/advertise-flag', content: '---\ntype: note\ntitle: Advertise flag\n---\nCallable while unlisted.\n' } });
        expect(put.isError).toBeFalsy();
        const described = await client.callTool({ name: 'request_tools', arguments: { tools: ['search'] } });
        expect(described.isError).toBeFalsy();
        expect(JSON.parse((described as { content: Array<{ text: string }> }).content[0].text).tools.map((t: { name: string }) => t.name)).toEqual(['search']);
      });
      await session(['--surface', 'full'], async (client) => {
        expect((await client.listTools()).tools.map(t => t.name)).toContain('put_page');
      });
    } finally {
      const restore = await gbrain(['config', 'set', 'mcp.advertised_surface', 'verbs']);
      expect(restore.code).toBe(0);
    }
  }, 180_000);

  test('serve --surface starter --advertise verbs (the registration default) lists the verbs, correct and request_tools and keeps the starter tools callable', async () => {
    await session(['--surface', 'starter', '--advertise', 'verbs'], async (client) => {
      const listed = (await client.listTools()).tools.map(t => t.name);
      expect(listed.sort()).toEqual(VERBS_LISTING);
      expect(client.getInstructions() ?? '').toContain('Use `recall` before external lookup');
      const searched = await client.callTool({ name: 'search', arguments: { query: 'advertise flag' } });
      expect(searched.isError).toBeFalsy();
      const described = await client.callTool({ name: 'request_tools', arguments: { tools: ['search'] } });
      expect(described.isError).toBeFalsy();
      expect(JSON.parse((described as { content: Array<{ text: string }> }).content[0].text).tools.map((t: { name: string }) => t.name)).toEqual(['search']);
      const corrected = await client.callTool({ name: 'correct', arguments: { rule: 'Always call alice-example by her first name.' } });
      expect(corrected.isError, JSON.stringify(corrected.content)).toBeFalsy();
      expect(JSON.parse((corrected as { content: Array<{ text: string }> }).content[0].text).receipt_id).toEqual(expect.any(String));
    });
  }, 120_000);

  test('cold-start --surface starter --advertise verbs & --advertise starter: initialize -> request_tools -> get_page -> revision-less edit_page.section with zero turn-1 bounce', async () => {
    // 1. Default --surface starter --advertise verbs cold start
    await session(['--surface', 'starter', '--advertise', 'verbs'], async (client) => {
      const instructions = client.getInstructions() ?? '';
      expect(instructions).toContain('more are callable. Call request_tools');
      expect(instructions).toContain('["get_page", "edit_page"]');
      const req = await client.callTool({ name: 'request_tools', arguments: { tools: ['get_page', 'edit_page'] } });
      expect(req.isError).toBeFalsy();
      const tools = JSON.parse((req as { content: Array<{ text: string }> }).content[0].text).tools as Array<{ name: string; inputSchema: { required?: string[]; properties: Record<string, { description?: string }> } }>;
      const editSchema = tools.find(t => t.name === 'edit_page')!;
      expect(editSchema.inputSchema.required).toEqual(['slug']);
      expect(editSchema.inputSchema.properties.request_id.description).toContain('Required UUID when omitting expected_revision');

      const seed = await client.callTool({ name: 'put_page', arguments: { slug: 'notes/verbs-handoff', content: '---\ntype: note\ntitle: Verbs Handoff\n---\n\n## Status\n\n- Seeded\n' } });
      expect(seed.isError).toBeFalsy();
      const read = await client.callTool({ name: 'get_page', arguments: { slug: 'notes/verbs-handoff', include_content: true } });
      expect(read.isError).toBeFalsy();
      const edit = await client.callTool({
        name: 'edit_page',
        arguments: {
          slug: 'notes/verbs-handoff',
          request_id: crypto.randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Added via verbs cold start' },
        },
      });
      expect(edit.isError, JSON.stringify(edit.content)).toBeFalsy();
      const verify = await client.callTool({ name: 'get_page', arguments: { slug: 'notes/verbs-handoff', section: 'Status' } });
      expect(verify.isError).toBeFalsy();
      expect((verify as { content: Array<{ text: string }> }).content[0].text).toContain('- Added via verbs cold start');
    });

    // 2. --surface starter --advertise starter cold start
    await session(['--surface', 'starter', '--advertise', 'starter'], async (client) => {
      const listed = (await client.listTools()).tools;
      const editSchema = listed.find(t => t.name === 'edit_page')!;
      expect(editSchema.inputSchema.required).toEqual(['slug']);
      expect((editSchema.inputSchema.properties as Record<string, { description?: string }>).request_id.description).toContain('Required UUID when omitting expected_revision');
      const edit = await client.callTool({
        name: 'edit_page',
        arguments: {
          slug: 'notes/verbs-handoff',
          request_id: crypto.randomUUID(),
          section: { heading: 'Status', mode: 'append', content: '- Added via starter cold start' },
        },
      });
      expect(edit.isError, JSON.stringify(edit.content)).toBeFalsy();
    });
  }, 180_000);

  test('the callable ceiling still blocks, and --surface verbs lists and calls only the seven frozen verbs', async () => {
    await session(['--surface', 'verbs'], async (client) => {
      expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual([...VERB_NAMES].sort());
      const put = await client.callTool({ name: 'put_page', arguments: { slug: 'notes/blocked', content: 'x' } });
      expect(put.isError).toBe(true);
      const corrected = await client.callTool({ name: 'correct', arguments: { rule: 'Never list this rule.' } });
      expect(corrected.isError).toBe(true);
    });
    await session(['--surface', 'verbs', '--advertise', 'verbs'], async (client) => {
      expect((await client.listTools()).tools.map(t => t.name).sort()).toEqual([...VERB_NAMES].sort());
    });
  }, 120_000);
});
