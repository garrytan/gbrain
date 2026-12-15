/**
 * #8543: forwardRemoteToolCall, the stdio bridge's relay. It returns the
 * host's CallToolResult unchanged (refusals and pending receipts included),
 * keeps a journaled mutation's request_id across the single 401
 * re-mint, never resends after any other failure, and says whether a failed
 * call may have reached the host.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { callRemoteTool, forwardRemoteToolCall, RemoteMcpError, _clearMcpClientTokenCache } from '../src/core/mcp-client.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { startRemoteStdioBridge } from '../src/mcp/remote-bridge.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { VERSION } from '../src/version.ts';

let server: ReturnType<typeof Bun.serve>;
let port = 0;
let tokenMints = 0;
let tokenStatus = 200;
let callAttempts = 0;
let callStatus: (attempt: number) => number | undefined = () => undefined;
let answer: (params: any) => unknown = () => ({ content: [{ type: 'text', text: '{"ok":true}' }] });
let calls: any[] = [];
let headers: Array<string | null> = [];

beforeAll(() => {
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === '/.well-known/oauth-authorization-server') return Response.json({ token_endpoint: `http://127.0.0.1:${port}/token`, issuer: `http://127.0.0.1:${port}` });
    if (path === '/token') {
      tokenMints++;
      return tokenStatus === 200 ? Response.json({ access_token: `t-${tokenMints}`, token_type: 'bearer', expires_in: 3600, scope: 'read write' })
        : Response.json({ error: 'server_error' }, { status: tokenStatus });
    }
    if (path === '/mcp' && req.method === 'POST') {
      const body = await req.json() as { id?: number; method: string; params?: any };
      headers.push(req.headers.get('x-gbrain-client'));
      if (body.id === undefined) return new Response(null, { status: 202 });
      if (body.method === 'initialize') {
        return Response.json({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: body.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'gbrain', version: '0.60.600.0' } } });
      }
      if (body.method === 'tools/call') {
        callAttempts++;
        calls.push(body.params);
        const status = callStatus(callAttempts);
        if (status !== undefined) return new Response('fixture', { status });
        const result = await answer(body.params);
        return result instanceof Response ? result : Response.json({ jsonrpc: '2.0', id: body.id, result });
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
    }
    return new Response(null, { status: path === '/mcp' ? 405 : 404 });
  } });
  port = server.port!;
});

afterAll(async () => { await server.stop(true); });

beforeEach(() => {
  tokenMints = 0; tokenStatus = 200; callAttempts = 0; calls = []; headers = [];
  callStatus = () => undefined;
  answer = () => ({ content: [{ type: 'text', text: '{"ok":true}' }] });
  _clearMcpClientTokenCache();
});

const cfg = (): GBrainConfig => ({ engine: 'postgres', remote_mcp: { issuer_url: `http://127.0.0.1:${port}`, mcp_url: `http://127.0.0.1:${port}/mcp`,
  oauth_client_id: 'cid', oauth_client_secret: 'csecret' } }) as GBrainConfig;

async function failure(p: Promise<unknown>): Promise<RemoteMcpError> {
  try { await p; } catch (e) { if (e instanceof RemoteMcpError) return e; throw e; }
  throw new Error('expected a RemoteMcpError');
}

describe('forwardRemoteToolCall', () => {
  test('returns the host\'s refusal and pending receipt unchanged instead of throwing', async () => {
    const refusal: CallToolResult = { isError: true, content: [{ type: 'text', text: '{"code":"insufficient_scope","fix":{"argv":["gbrain"]}}' }] };
    answer = () => refusal;
    expect(await forwardRemoteToolCall(cfg(), 'get_page', { slug: 'x' })).toEqual(refusal);
    const pending: CallToolResult = { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'unavailable', write_error: 'write_pending', write_request: { request_id: 'd7599b95-65c2-4d54-aa4e-cb5745af90cf', state: 'queued', retry_after_ms: 1000 } }) }] };
    answer = () => pending;
    expect(await forwardRemoteToolCall(cfg(), 'put_page', { slug: 'x', content: 'y' })).toEqual(pending);
  });

  test('one HTTP 401 re-mints once and resends the same request_id', async () => {
    callStatus = (n) => n === 1 ? 401 : undefined;
    const result = await forwardRemoteToolCall(cfg(), 'put_page', { slug: 'x', content: 'y' });
    expect(result.isError ?? false).toBe(false);
    expect(tokenMints).toBe(2);
    expect(calls).toHaveLength(2);
    expect(calls[0].arguments.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1].arguments.request_id).toBe(calls[0].arguments.request_id);
  });

  test('any other failure after the call was sent is never resent and keeps its identity as unknown', async () => {
    callStatus = () => 502;
    const e = await failure(forwardRemoteToolCall(cfg(), 'put_page', { slug: 'x', content: 'y' }));
    expect(calls).toHaveLength(1);
    expect(e.detail?.submission_status).toBe('unknown');
    expect(e.detail?.request_id).toBe(calls[0].arguments.request_id);
  });

  test('a failure before the call is sent says not_sent', async () => {
    tokenStatus = 500;
    const e = await failure(forwardRemoteToolCall(cfg(), 'put_page', { slug: 'x', content: 'y', request_id: 'c96cbb61-b862-4f8a-92bb-e79113f8ff19' }));
    expect(calls).toHaveLength(0);
    expect(e.detail?.submission_status).toBe('not_sent');
    expect(e.detail?.request_id).toBe('c96cbb61-b862-4f8a-92bb-e79113f8ff19');
  });

  test('reads and dry runs carry no injected request_id', async () => {
    await forwardRemoteToolCall(cfg(), 'get_page', { slug: 'x' });
    await forwardRemoteToolCall(cfg(), 'put_page', { slug: 'x', content: 'y', dry_run: true });
    expect(calls.map(c => c.arguments.request_id)).toEqual([undefined, undefined]);
  });

  test('the thin CLI still generates and retains a revision-less section request_id', async () => {
    const args: Record<string, unknown> = { slug: 'notes/handoff', section: { heading: 'Status', mode: 'append', content: '- CLI' } };
    await callRemoteTool(cfg(), 'edit_page', args);
    expect(args.request_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[0].arguments.request_id).toBe(args.request_id);
  });

  test('_meta reaches the host unchanged', async () => {
    const meta = { on_behalf_of: ['alice-example'], session_id: 's-1', hot_memory: false };
    await forwardRemoteToolCall(cfg(), 'query', { query: 'x' }, { meta });
    expect(calls[0]._meta).toEqual(meta);
  });

  test('the client name is the caller\'s, and the default stays the thin CLI\'s', async () => {
    await forwardRemoteToolCall(cfg(), 'get_page', { slug: 'x' }, { clientName: 'gbrain-stdio-bridge' });
    expect(new Set(headers)).toEqual(new Set([`gbrain-stdio-bridge/${VERSION}`]));
    headers = [];
    await forwardRemoteToolCall(cfg(), 'get_page', { slug: 'x' }, { clientName: 'gbrain-stdio-bridge', clientCapabilities: ['compact-catalog'] });
    expect(new Set(headers)).toEqual(new Set([`gbrain-stdio-bridge/${VERSION}+compact-catalog`]));
    headers = [];
    await forwardRemoteToolCall(cfg(), 'get_page', { slug: 'x' });
    expect(new Set(headers)).toEqual(new Set([`gbrain-remote-cli/${VERSION}`]));
  });

  test('admit sees the host\'s serverInfo and a refusal is returned without sending the call', async () => {
    const refused: CallToolResult = { isError: true, content: [{ type: 'text', text: '{"code":"host_upgrade_required"}' }] };
    let seen: unknown;
    const result = await forwardRemoteToolCall(cfg(), 'query', { query: 'x' }, { admit: (host) => { seen = host; return refused; } });
    expect(result).toEqual(refused);
    expect(seen).toMatchObject({ name: 'gbrain', version: '0.60.600.0' });
    expect(calls).toHaveLength(0);
  });
});

describe('stdio bridge through the default HTTP forwarder to a PGLite host', () => {
  let engine: PGLiteEngine;
  const client = new Client({ name: 'bridge-test', version: '1' }, { capabilities: {} });
  const slug = 'notes/handoff';
  const section = { heading: 'Status', mode: 'append', content: '- Added' };
  const snapshot = async () => {
    const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    return { body: snap!.page.compiled_truth, revision: snap!.revision };
  };
  const call = async (args: Record<string, unknown>, name = 'edit_page') => {
    const result = await client.callTool({ name, arguments: { slug, ...args } }) as CallToolResult;
    return { isError: result.isError === true, ...JSON.parse((result.content[0] as { text: string }).text) };
  };
  const dispatch = ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) =>
    dispatchToolCall(engine, name, args, { remote: true, transport: 'http', sourceId: 'default' });

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite' });
    await engine.initSchema();
    await engine.setConfig('schema_pack', 'gbrain-base');
    await registerLocalWriter(engine, 'stdio');
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await startRemoteStdioBridge(cfg(), {
      surface: 'full', installFatalHandlers: false, mcpStdio: false, transport: () => serverSide,
      lifecycle: { stdin: Object.assign(new EventEmitter(), { isTTY: true }) as never, signals: new EventEmitter() as never,
        exit() {}, log() {}, getParentPid: () => 1, probeWatchdog: () => false },
    });
    await client.connect(clientSide);
    answer = dispatch;
    expect(await call({ content: '---\ntitle: Handoff\ntype: note\n---\n\n## Status\n\n- Initial\n' }, 'put_page')).toMatchObject({ isError: false });
    expect(calls.at(-1).arguments.request_id).toMatch(/^[0-9a-f-]{36}$/);
  }, 60_000);

  beforeEach(() => { answer = dispatch; });

  afterAll(async () => {
    await client.close();
    await engine.disconnect();
  });

  for (const revision of [{}, { expected_revision: null }, { expected_revision: '' }]) {
    test(`missing caller request_id cannot append with ${JSON.stringify(revision)}`, async () => {
      const before = await snapshot();
      const result = await call({ section, ...revision });
      expect({ isError: result.isError, code: result.code, request_id: calls[0].arguments.request_id, stored: await snapshot() })
        .toEqual({ isError: true, code: 'invalid_params', request_id: undefined, stored: before });
      expect(result.message).toContain('request_id');
    });
  }

  test('a lost response after commit and retry with the same caller request_id append exactly once', async () => {
    const request_id = crypto.randomUUID();
    const args = { section: { ...section, content: '- Retry marker' }, request_id };
    answer = async params => {
      const result = await dispatch(params);
      return result.isError ? result : new Response(null, { status: 502 });
    };
    expect(await call(args)).toMatchObject({ code: 'write_outcome_unknown', request_id });
    const committed = await snapshot();
    expect(committed.body.match(/Retry marker/g)).toHaveLength(1);
    answer = dispatch;
    expect(await call(args)).toMatchObject({ isError: false });
    expect(calls.map(c => c.arguments.request_id)).toEqual([request_id, request_id]);
    expect(await snapshot()).toEqual(committed);
  });

  test('strict edits still get IDs, dry runs do not', async () => {
    for (const args of [{ section: { ...section, mode: 'replace' } }, { section: { ...section, occurrence: 1 } },
      { section, force: true }, { edits: [{ old_text: 'Initial', new_text: 'Updated' }] }]) {
      expect(await call(args)).toMatchObject({ isError: true, code: 'invalid_params' });
      expect(calls.at(-1).arguments.request_id).toMatch(/^[0-9a-f-]{36}$/);
    }
    for (const args of [{ section }, { section: { ...section, mode: 'replace' } }, { section: { ...section, occurrence: 1, content: '- Numbered' } },
      { edits: [{ old_text: 'Added', new_text: 'Updated' }] }]) {
      expect(await call({ ...args, expected_revision: (await snapshot()).revision })).toMatchObject({ isError: false });
      expect(calls.at(-1).arguments.request_id).toMatch(/^[0-9a-f-]{36}$/);
    }
    const before = await snapshot();
    await call({ section, expected_revision: before.revision, dry_run: true });
    expect(calls.at(-1).arguments.request_id).toBeUndefined();
    expect(await snapshot()).toEqual(before);
  });
});
