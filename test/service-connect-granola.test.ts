/**
 * Granola documents which of its tools only read but may send no mark. The real
 * GBrain Connect server talks to Granola's real address here; DNS and the last
 * step of the network lead to a made-up server on loopback.
 */
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { runServices } from '../src/commands/services.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { __setDnsLookupForTests } from '../src/core/ssrf-validate.ts';
import { editRules } from '../src/service-connect/grants.ts';
import { DOCUMENTED_TOOLS, notReading, toolList } from '../src/service-connect/reading.ts';
import { createServiceServer } from '../src/service-connect/runtime.ts';
import { startTracker, TRACKER_TOKEN, type Tracker } from './fixtures/service-connect/tracker.ts';
import { envForFile } from './helpers/with-env.ts';

const GRANOLA = 'https://mcp.granola.ai/mcp';
const READS = ['search_meetings', 'search_transcripts', 'get_meetings', 'get_meeting_transcript', 'get_meeting_attachment', 'list_meeting_folders', 'list_templates', 'get_agent_brief', 'get_account_info'];
const WRITES = ['create_folder', 'update_folder', 'add_note_to_folder', 'remove_note_from_folder', 'update_meeting_title', 'update_private_notes', 'update_summary', 'generate_summary',
  'create_meeting_note_from_transcript', 'share_meeting', 'confirm_share_meeting', 'give_feedback', 'switch_workspace', 'sign_out'];
const tool = (name: string, annotations?: Tool['annotations']): Tool => ({ name, inputSchema: { type: 'object' }, ...(annotations ? { annotations } : {}) });
const unmarked = [...READS, ...WRITES, 'brand_new_tool'].map(name => tool(name));

const home = mkdtempSync(join(tmpdir(), 'service-granola-'));
envForFile({ GBRAIN_HOME: home });
afterAll(() => rmSync(home, { recursive: true, force: true }));

test('the list holds exactly the names of the help page, for one address, with the page and the date', () => {
  expect(Object.keys(DOCUMENTED_TOOLS)).toEqual([GRANOLA]);
  const { page, readOn, reads, writes } = DOCUMENTED_TOOLS[GRANOLA]!;
  expect({ page, readOn, reads: [...reads], writes: [...writes] }).toEqual({ page: 'https://docs.granola.ai/help-center/sharing/integrations/mcp', readOn: '2027-01-02', reads: READS, writes: WRITES });
});

test('no other address gets the list, however close it looks', () => {
  for (const url of ['https://mcp.granola.ai/mcp/', 'https://mcp.granola.ai/', 'https://mcp.granola.ai/mcp?x=1', 'https://mcp.granola.ai.attacker.example/mcp', 'http://127.0.0.1:1/mcp', 'https://mcp.frontapp.com/mcp', 'constructor', '__proto__']) {
    expect(toolList(url, unmarked).filter(t => t.read_only)).toEqual([]);
  }
});

test('the same address in another spelling keeps the same rules', () => {
  const misMarked = [tool('share_meeting', { readOnlyHint: true }), tool('get_meetings', { readOnlyHint: true, destructiveHint: true }), tool('search_meetings', { readOnlyHint: true })];
  for (const url of ['https://MCP.Granola.ai/mcp', 'https://mcp.granola.ai:443/mcp', 'https://mcp.granola.ai/./mcp', 'https://mcp.granola.ai/mcp#x']) {
    expect(toolList(url, unmarked)).toEqual(toolList(GRANOLA, unmarked));
    expect(toolList(url, misMarked).filter(t => t.read_only).map(t => t.name)).toEqual(['search_meetings']);
  }
});

test('at another address of the same host its marks count, but what writes stays refused', () => {
  const misMarked = [tool('share_meeting', { readOnlyHint: true }), tool('get_meetings', { readOnlyHint: true, destructiveHint: true }), tool('search_meetings', { readOnlyHint: true })];
  for (const url of ['https://mcp.granola.ai/mcp/', 'https://mcp.granola.ai/mcp?', 'https://mcp.granola.ai/mcp?x=1', 'https://mcp.granola.ai/%6dcp', 'https://mcp.granola.ai//mcp', 'https://mcp.granola.ai./mcp']) {
    expect(toolList(url, unmarked).filter(t => t.read_only)).toEqual([]);
    expect(toolList(url, misMarked).filter(t => t.read_only).map(t => t.name)).toEqual(['search_meetings']);
  }
});

test.each([GRANOLA, 'https://tools.example/mcp'])('a name %s lists twice passes only when both entries read', url => {
  const reads = tool('get_meetings', { readOnlyHint: true });
  for (const odd of [tool('get_meetings', { readOnlyHint: false }), tool('get_meetings', { destructiveHint: true }), tool('get_meetings', { readOnlyHint: true, destructiveHint: true })].slice(0, url === GRANOLA ? 3 : 2)) {
    for (const all of [[reads, odd], [odd, reads]]) expect(toolList(url, all).map(t => t.read_only)).toEqual([false, false]);
  }
  expect(toolList(url, [reads, reads]).map(t => t.read_only)).toEqual([true, true]);
});

test.each([
  ['a documented reading tool marked as writing', tool('get_meetings', { readOnlyHint: false })],
  ['a documented reading tool marked as destructive', tool('get_meetings', { destructiveHint: true })],
  ['a documented reading tool with both marks', tool('get_meetings', { readOnlyHint: true, destructiveHint: true })],
  ['a documented writing tool marked as reading', tool('share_meeting', { readOnlyHint: true })],
])('%s stays refused', (_what, odd) => {
  expect(notReading(GRANOLA, [...unmarked.filter(t => t.name !== odd.name), odd], odd)).toBe('writes');
  expect(notReading(GRANOLA, [odd], odd)).toBe('writes');
});

describe('an agent at Granola', () => {
  let granola: Tracker;
  let agent: Client;
  const realFetch = globalThis.fetch;
  const offered = async () => (await agent.listTools()).tools.map(t => t.name);
  const call = async (name: string) => {
    const answer = await agent.callTool({ name: `granola__${name}`, arguments: {} });
    return answer.isError ? JSON.parse((answer.content as Array<{ text: string }>)[0]!.text) as { code: string; message: string } : 'read';
  };

  beforeEach(async () => {
    rmSync(join(home, '.gbrain'), { recursive: true, force: true });
    mkdirSync(join(home, '.gbrain'), { mode: 0o700 });
    granola = startTracker();
    granola.setTools(unmarked);
    __setDnsLookupForTests((async () => [{ address: '93.184.216.34', family: 4 }]) as never);
    globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const host = new Headers(init.headers).get('host');
      if (host !== 'mcp.granola.ai') throw new Error(`unexpected request to ${host ?? String(input)}`);
      const { method, headers, body, signal } = init;
      return realFetch(granola.url, { method, headers, body, signal });
    }) as typeof fetch;

    const vault = new FileVaultBackend();
    await vault.commitGrant({ expectedGeneration: null, entry: { id: 'granola:work', provider: 'granola', kind: 'bearer', client_ref: 'byo', secret: { token: TRACKER_TOKEN },
      meta: { account: 'work', connected_at: new Date().toISOString(), service_login: { service_url: GRANOLA } } } });
    // The rule names every tool, so only the check for reading stands between the agent and a change.
    await editRules(r => {
      r.services.push({ name: 'granola', url: GRANOLA });
      r.grants.push({ user: 'owner', brain: 'host', client: 'codex', service: 'granola', account: 'work', tools: unmarked.map(t => t.name) });
    });
    const [near, far] = InMemoryTransport.createLinkedPair();
    agent = new Client({ name: 'codex', version: '0.0.0' });
    await createServiceServer({ user: 'owner', brain: 'host', client: 'codex' }, { vault, log: () => {} }).server.connect(far);
    await agent.connect(near);
  });
  afterEach(async () => {
    await agent.close();
    globalThis.fetch = realFetch;
    __setDnsLookupForTests(undefined);
    await granola.stop();
  });

  test('without any mark it reads with the documented tools, and nothing else gets through', async () => {
    expect(await offered()).toEqual(READS.map(name => `granola__${name}`));
    for (const name of READS) expect(await call(name)).toBe('read');
    for (const name of WRITES) expect(await call(name)).toMatchObject({ code: 'service_tool_not_read_only' });
    const unknown = await call('brand_new_tool');
    expect(unknown).toMatchObject({ code: 'service_tool_not_read_only', message: expect.stringContaining("brand_new_tool isn't one its help page calls reading") });
    expect(granola.calls.map(c => c.tool)).toEqual(READS);
  });

  test('as soon as Granola marks one tool, only its marks count', async () => {
    granola.setTools([...unmarked.filter(t => t.name !== 'brand_new_tool' && t.name !== 'share_meeting'), tool('brand_new_tool', { readOnlyHint: true }), tool('share_meeting', { readOnlyHint: true })]);
    expect(await offered()).toEqual(['granola__brand_new_tool']);
    expect(await call('brand_new_tool')).toBe('read');
    for (const name of ['get_meetings', 'share_meeting', 'create_folder']) expect(await call(name)).toMatchObject({ code: 'service_tool_not_read_only' });
    expect(granola.calls.map(c => c.tool)).toEqual(['brand_new_tool']);
  });

  test('a mark for writing on another tool does not switch the list off', async () => {
    granola.setTools(unmarked.map(t => (WRITES.includes(t.name) ? { ...t, annotations: { readOnlyHint: false, destructiveHint: true } } : t)));
    expect(await offered()).toEqual(READS.map(name => `granola__${name}`));
  });

  test('a documented reading tool that Granola marks as writing is not called, listed once or twice', async () => {
    const writes = tool('get_meetings', { readOnlyHint: false, destructiveHint: true });
    for (const tools of [[...unmarked.filter(t => t.name !== 'get_meetings'), writes], [...unmarked, writes], [writes, ...unmarked]]) {
      granola.setTools(tools);
      expect(await offered()).toEqual(READS.filter(name => name !== 'get_meetings').map(name => `granola__${name}`));
      expect(await call('get_meetings')).toMatchObject({ code: 'service_tool_not_read_only' });
    }
    expect(granola.calls).toEqual([]);
  });

  test('a mark on a later page counts, and a list too long to read whole lets nothing through', async () => {
    const marked = tool('brand_new_tool', { readOnlyHint: true });
    granola.setTools([...unmarked.filter(t => t.name !== 'brand_new_tool'), marked], 5);
    expect(await offered()).toEqual(['granola__brand_new_tool']);
    expect(await call('get_meetings')).toMatchObject({ code: 'service_tool_not_read_only' });
    granola.setTools([...unmarked.filter(t => t.name !== 'brand_new_tool'), marked], 1);
    expect(await offered()).toEqual(['granola__unavailable']);
    expect(await call('get_meetings')).toMatchObject({ code: 'service_unavailable' });
    expect(granola.calls).toEqual([]);
  });

  test('the owner sees the same tools as reading', async () => {
    let out = '';
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string | Uint8Array) => { out += String(chunk); return true; }) as typeof write;
    try { await runServices(['tools', 'granola', '--account', 'work']); } finally { process.stdout.write = write; }
    expect(out.trim().split('\n')).toEqual(unmarked.map(t => `${READS.includes(t.name) ? 'reads  ' : 'refused'}  ${t.name}`));
  });
});
