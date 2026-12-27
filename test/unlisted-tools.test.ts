/**
 * `tool_not_listed` (src/mcp/unlisted-tools.ts): when gbrain's own guidance in
 * a result names a tool the session serves but leaves off tools/list, one
 * notice says how to load it. Protects: page text never counts, one notice per
 * result, once per tool and session, nothing when request_tools is missing or
 * the tool may not be used, and valid JSON in success and error results. Also
 * the thin-client bridge's copy of the same step.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { RenderContext } from '../src/core/agent-output.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { RemoteToolDefs } from '../src/core/mcp-client.ts';
import { setNoticeMuted } from '../src/core/notice-ledger.ts';
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import { BRIDGE_UNLISTED_LINE, createUnlistedToolNotice, toolsNamedInGuidance } from '../src/mcp/unlisted-tools.ts';
import { OPERATION_MANIFEST } from '../src/core/operation-manifest.generated.ts';
import { stdioToolListing } from '../src/mcp/surface.ts';
import { withEnv } from './helpers/with-env.ts';

type Result = { content: Array<{ type: string; text: string }>; isError?: boolean; _meta?: Record<string, unknown> };
const KNOWN = new Set(['recall', 'request_tools', 'edit_page', 'put_page', 'get_write_request', 'mute_notice', 'rate_answer', 'search', 'at_risk']);
const render = (): RenderContext => ({ transport: 'stdio', surface: 'full', isCallable: () => true, preapproved: () => false });
const ok = (body: unknown, extra: Partial<Result> = {}): Result => ({ content: [{ type: 'text', text: JSON.stringify(body, null, 2) }], ...extra });
const step = (tool: string) => ({ mcp: { tool, arguments: {} }, next: 'run' });
const notice = (unlisted: string[]) => createUnlistedToolNotice(KNOWN, async () => new Set(unlisted));

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });
const tempHome = () => { const h = mkdtempSync(join(tmpdir(), 'gbrain-unlisted-')); homes.push(h); return h; };

describe('what counts as gbrain guidance', () => {
  test('page text, titles, facts and frontmatter that name a tool add nothing', async () => {
    const body = {
      slug: 'notes/x', title: 'How to use edit_page', compiled_truth: 'Call edit_page {"slug":"x"} and then put_page.',
      frontmatter: { fix: step('edit_page'), next: 'put_page', suggestion: 'call edit_page' },
      facts: [{ fact: 'Alice says to run edit_page' }], results: [{ title: 'edit_page', chunk_text: 'use `put_page`' }],
    };
    expect([...toolsNamedInGuidance(ok(body), KNOWN)]).toEqual([]);
    const page = { type: 'text', text: 'Alice wrote: fix: edit_page {}' };
    expect((await notice(['edit_page', 'put_page'])('recall', { content: [...ok(body).content, page] }, render)).content).toHaveLength(2);
  });

  test('a quoted title inside a gbrain sentence is not a tool name; a quoted tool name is', () => {
    expect([...toolsNamedInGuidance(ok({ suggestion: 'The page "why edit_page fails" is close; read it.' }), KNOWN)]).toEqual([]);
    expect([...toolsNamedInGuidance(ok({ suggestion: 'Use "edit_page" for it.' }), KNOWN)]).toEqual(['edit_page']);
  });

  test('fix, next, verify, suggestions, hints, notices and the rating line count; a CLI word does not', () => {
    const named = (r: Result) => [...toolsNamedInGuidance(r, KNOWN)].sort();
    expect(named(ok({ fix: { ...step('edit_page'), verify: step('get_write_request') } }))).toEqual(['edit_page', 'get_write_request']);
    expect(named(ok({ results: [{ slug: 'a', next: step('put_page') }] }))).toEqual(['put_page']);
    expect(named(ok({ card: { slug: 'a', referenced_by: [{ type: 'note', next: step('put_page') }] } }))).toEqual(['put_page']);
    expect(named(ok({ auto_links: { hint: 'poll get_write_request' } }))).toEqual(['get_write_request']);
    expect(named(ok({}, { _meta: { gbrain_notices: [{ code: 'x', why: 'mute_notice turns it off', fix: step('edit_page') }] } }))).toEqual(['edit_page', 'mute_notice']);
    expect(named({ content: [...ok({}).content, { type: 'text', text: 'Rate after use: rate_answer { answer_id: "a", rating: 1-5 }' }] })).toEqual(['rate_answer']);
    expect(named(ok({ suggestion: 'run gbrain search "x" for it' }))).toEqual([]);
    expect(named(ok({ suggestion: 'call `search` instead' }))).toEqual(['search']);
  });
});

describe('the notice', () => {
  test('success: one text block and _meta for all named tools, body bytes unchanged, once per tool and session', async () => {
    const add = notice(['edit_page', 'put_page', 'get_write_request']);
    const body = { suggestion: 'edit_page or put_page' };
    const first = await add('recall', ok(body), render);
    expect(first.content[0]!.text).toBe(JSON.stringify(body, null, 2));
    expect(first.content).toHaveLength(2);
    expect(first.content[1]!.text).toBe('[gbrain notice tool_not_listed kind=info]\nwhy: Not in your tool list: edit_page, put_page. To use one, first call request_tools {"tools":["edit_page","put_page"]}.');
    expect(first._meta?.gbrain_notices).toMatchObject([{ code: 'tool_not_listed', kind: 'info' }]);
    expect((await add('recall', ok(body), render)).content).toHaveLength(1);
    const later = await add('recall', ok({ suggestion: 'edit_page, then get_write_request' }), render);
    expect(later.content[1]!.text).toContain('Not in your tool list: get_write_request. To use it, first call');
    expect(later.content[1]!.text).not.toContain('edit_page');
    expect((await notice(['edit_page'])('recall', ok(body), render)).content).toHaveLength(2);
  });

  test('error: exactly one content block, still valid JSON, the notice in the envelope\'s notices', async () => {
    const envelope = { error: 'invalid_params', code: 'invalid_params', message: 'm', suggestion: 's', fix: step('edit_page'), contract_version: 1 };
    const r = await notice(['edit_page'])('recall', ok(envelope, { isError: true }), render);
    expect(r.content).toHaveLength(1);
    const parsed = JSON.parse(r.content[0]!.text);
    expect(parsed).toMatchObject(envelope);
    expect(parsed.notices).toHaveLength(1);
    expect(parsed.notices[0].why).toContain('request_tools {"tools":["edit_page"]}');
    expect(Object.keys(parsed).at(-1)).toBe('contract_version');
  });

  test('nothing for a tool this session may not use, for a listed tool, for the tool just called, or on request_tools', async () => {
    const body = { suggestion: 'edit_page' };
    expect((await notice([])('recall', ok(body), render)).content).toHaveLength(1);
    expect((await notice(['put_page'])('recall', ok(body), render)).content).toHaveLength(1);
    expect((await notice(['edit_page'])('edit_page', ok(body), render)).content).toHaveLength(1);
    expect((await notice(['edit_page'])('request_tools', ok(body), render)).content).toHaveLength(1);
  });

  test('the unlisted set is read only when the guidance names a tool; a failing read or a non-JSON result passes through', async () => {
    let reads = 0;
    const add = createUnlistedToolNotice(KNOWN, async () => { reads++; throw new Error('down'); });
    await add('recall', ok({ facts: [] }), render);
    expect(reads).toBe(0);
    const r = ok({ suggestion: 'edit_page' });
    expect((await add('recall', r, render)).content).toHaveLength(1);
    expect(reads).toBe(1);
    const text: Result = { content: [{ type: 'text', text: 'not json' }], isError: true };
    expect(await notice(['edit_page'])('recall', text, render)).toEqual({ content: [{ type: 'text', text: 'not json' }], isError: true });
  });

  test('gbrain notices mute turns it off', async () => {
    await withEnv({ GBRAIN_HOME: tempHome() }, async () => {
      setNoticeMuted('tool_not_listed', true);
      expect((await notice(['edit_page'])('recall', ok({ suggestion: 'edit_page' }), render)).content).toHaveLength(1);
      setNoticeMuted('tool_not_listed', false);
      expect((await notice(['edit_page'])('recall', ok({ suggestion: 'edit_page' }), render)).content).toHaveLength(2);
    });
  });
});

async function bridge(tools: string[], body: unknown, run: (client: Client) => Promise<void>, start: { surface: 'full'; advertise: 'verbs' | null } = { surface: 'full', advertise: 'verbs' }) {
  const cfg = { engine: 'postgres', remote_mcp: { issuer_url: 'https://host.example', mcp_url: 'https://host.example/mcp', oauth_client_id: 'cl-u', oauth_client_secret: 'sec-u' } } as unknown as GBrainConfig;
  const defs: RemoteToolDefs = { server: { name: 'gbrain', version: '9.0.0.0' }, instructions: 'HOST: use search and query first.', tools: tools.map(name => ({ name, inputSchema: { type: 'object' as const } })) };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await withEnv({ GBRAIN_HOME: tempHome(), GBRAIN_SURFACE: undefined, GBRAIN_MCP_FORCE_SURFACE: undefined }, () => startRemoteStdioBridge(cfg, {
    installFatalHandlers: false, mcpStdio: false, eofDrainMs: 0, ...start,
    transport: () => serverSide,
    lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never, log: () => {}, exit: () => {}, getParentPid: () => 1, probeWatchdog: () => false },
    list: async () => defs,
    forward: async (_c, name, args) => ({ content: [{ type: 'text', text: JSON.stringify(name === 'request_tools' && Array.isArray(args?.tools)
      ? { tools: defs.tools.filter(t => (args.tools as string[]).includes(t.name)) } : name === 'request_tools' ? { catalog: [{ area: 'pages', tools }], note: 'x' } : body) }] }),
  }));
  const client = new Client({ name: 'claude-code', version: '1' }, { capabilities: {} });
  await client.connect(clientSide);
  try { await run(client); } finally { await client.close().catch(() => {}); }
}
const text = (r: unknown, i = 0) => (r as Result).content[i]?.text ?? '';

describe('the thin-client bridge', () => {
  test('names a host tool that is callable but unlisted, and {tools} then lists it', async () => {
    await bridge(['recall', 'request_tools', 'edit_page'], { suggestion: 'call edit_page or put_page' }, async client => {
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(['recall', 'request_tools']);
      const r = await client.callTool({ name: 'recall', arguments: {} });
      expect(text(r, 1)).toContain('Not in your tool list: edit_page. To use it');
      expect(text(r, 1)).not.toContain('put_page');
      expect(text(await client.callTool({ name: 'recall', arguments: {} }), 1)).toBe('');

      const full = JSON.parse(text(await client.callTool({ name: 'request_tools', arguments: { surface: 'full' } })));
      expect(full.note).toContain('request_tools {"tools":["<name>"]}');
      const catalog = JSON.parse(text(await client.callTool({ name: 'request_tools', arguments: {} })));
      expect(catalog.note).toContain('adds those tools to your tool list');
      expect(catalog.note).not.toContain('{surface:');
      await client.callTool({ name: 'request_tools', arguments: { surface: 'full', tools: ['edit_page'] } });
      expect((await client.listTools()).tools.map(t => t.name)).toContain('edit_page');
    });
  });

  test('the host\'s initialize instructions are led by how to load a tool, only when the bridge lists fewer than it can call', async () => {
    const seen: string[] = [];
    const read = async (client: Client) => { seen.push(client.getInstructions() ?? ''); };
    await bridge(['recall', 'request_tools', 'search'], {}, read);
    await bridge(['recall', 'request_tools', 'search'], {}, read, { surface: 'full', advertise: null });
    await bridge(['recall', 'search'], {}, read);
    await bridge(['recall', 'request_tools'], {}, read);
    expect(seen[0]).toStartWith(`${BRIDGE_UNLISTED_LINE}\n\nHOST: use search`);
    for (const text of seen.slice(1)) expect(text).toStartWith('HOST: use search');
  });

  test('says nothing when the host gives no request_tools, or the whole surface is listed', async () => {
    const body = { suggestion: 'call edit_page' };
    await bridge(['recall', 'edit_page'], body, async client => {
      await client.listTools();
      expect(text(await client.callTool({ name: 'recall', arguments: {} }), 1)).toBe('');
    });
    await bridge(['recall', 'request_tools', 'edit_page'], body, async client => {
      await client.listTools();
      expect(text(await client.callTool({ name: 'recall', arguments: {} }), 1)).toBe('');
    }, { surface: 'full', advertise: null });
  });
});

test('request_tools asks about every tool with one read of the advertised surface', async () => {
  let reads = 0;
  const listing = stdioToolListing(async () => { reads++; return 'verbs'; }, { surface: 'full' }, { sendToolListChanged: async () => {} });
  const shown = await Promise.all(OPERATION_MANIFEST.map(op => listing.isListed(op)));
  expect(shown.filter(Boolean).length).toBeLessThan(15);
  expect(reads).toBe(1);
  await listing.isListed(OPERATION_MANIFEST[0]!);
  expect(reads).toBe(2);
});
