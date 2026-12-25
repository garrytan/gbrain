/**
 * #8543: the stdio bridge's failure envelopes, driven in-process over an
 * in-memory MCP pair with the remote list/forward calls injected. Every
 * transport failure becomes the v1 agent envelope with a fix that never
 * widens the client, every line and envelope is free of URL secrets, and an
 * unexpected fault leaves the bridge serving.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema, McpError, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { RemoteMcpError, type ForwardRemoteToolOptions, type RemoteToolDefs } from '../src/core/mcp-client.ts';
import type { GBrainConfig } from '../src/core/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { startRemoteStdioBridge, type RemoteBridgeOptions } from '../src/mcp/remote-bridge.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const USERINFO = ['user', 's3cret'].join(':');
const SECRET_URL = `https://${USERINFO}@host.example/mcp?token=abc123#frag`;
const cfg = { engine: 'postgres', remote_mcp: { issuer_url: `https://${USERINFO}@host.example`, mcp_url: SECRET_URL,
  oauth_client_id: 'gbrain_cl_example', oauth_client_secret: 'client-secret-example' } } as unknown as GBrainConfig;
const HOST = { name: 'gbrain', version: '9.0.0.0' };
const TOOLS: RemoteToolDefs = { server: HOST, tools: ['get_page', 'put_page', 'query', 'whoami', 'request_tools', 'submit_job'].map(name => ({ name, inputSchema: { type: 'object' as const } })) };
const homes: string[] = [];

afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

type Forward = (c: GBrainConfig, name: string, args: Record<string, unknown>, o: ForwardRemoteToolOptions & { meta?: Record<string, unknown> }) => Promise<CallToolResult>;

async function startBridge(over: { cfg?: GBrainConfig; forward?: Forward; list?: () => Promise<RemoteToolDefs>; transport?: RemoteBridgeOptions['transport']; surface?: RemoteBridgeOptions['surface']; advertise?: RemoteBridgeOptions['advertise']; eofDrainMs?: number } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-bridge-unit-'));
  homes.push(home);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const logs: string[] = [];
  const exits: number[] = [];
  const stdin = Object.assign(new EventEmitter(), { isTTY: over.eofDrainMs === undefined });
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SURFACE: undefined }, () => startRemoteStdioBridge(over.cfg ?? cfg, {
    installFatalHandlers: false, mcpStdio: false, eofDrainMs: over.eofDrainMs ?? 0, ...(over.surface ? { surface: over.surface } : {}), ...(over.advertise ? { advertise: over.advertise } : {}),
    transport: over.transport ?? (() => serverSide),
    lifecycle: { stdin: stdin as never, signals: new EventEmitter() as never, log: (m: string) => { logs.push(m); }, exit: (c?: number) => { exits.push(c ?? 0); },
      getParentPid: () => 1, probeWatchdog: () => false },
    list: (async () => (over.list ? over.list() : TOOLS)) as never,
    forward: (over.forward ?? (async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }))) as never,
  }));
  const client = new Client({ name: 'bridge-unit', version: '1' }, { capabilities: {} });
  if (!over.transport) await client.connect(clientSide);
  return { client, logs, exits, home, stdin, close: () => client.close().catch(() => {}) };
}

const body = (r: unknown) => JSON.parse(((r as CallToolResult).content[0] as { text: string }).text);
const noSecrets = (s: string) => { expect(s).not.toContain('s3cret'); expect(s).not.toContain('abc123'); expect(s).not.toContain('client-secret-example'); expect(s).not.toContain('#frag'); };

const CASES: Array<[string, RemoteMcpError, string]> = [
  ['config', new RemoteMcpError('config', `bad config for ${SECRET_URL}`), 'config_error'],
  ['discovery', new RemoteMcpError('discovery', `no metadata at ${SECRET_URL}`, { mcp_url: SECRET_URL }), 'unavailable'],
  ['token', new RemoteMcpError('token', 'token endpoint 500', { mcp_url: SECRET_URL }), 'unavailable'],
  ['rate_limited', new RemoteMcpError('rate_limited', 'slow down', { mcp_url: SECRET_URL }), 'rate_limited'],
  ['auth', new RemoteMcpError('auth', 'bad creds', { mcp_url: SECRET_URL }), 'invalid_client'],
  ['auth_after_refresh', new RemoteMcpError('auth_after_refresh', 'still 401', { mcp_url: SECRET_URL }), 'invalid_client'],
  ['auth_after_refresh, member disabled', new RemoteMcpError('auth_after_refresh', 'member disabled', { mcp_url: SECRET_URL, status: 401, code: 'access_member_disabled' }), 'access_member_disabled'],
  ['network timeout', new RemoteMcpError('network', `timed out ${SECRET_URL}`, { mcp_url: SECRET_URL, kind: 'timeout' }), 'timeout'],
  ['network aborted', new RemoteMcpError('network', 'aborted', { mcp_url: SECRET_URL, kind: 'aborted' }), 'cancelled'],
  ['network unreachable', new RemoteMcpError('network', `ECONNREFUSED ${SECRET_URL}`, { mcp_url: SECRET_URL, kind: 'unreachable' }), 'unavailable'],
  ['parse', new RemoteMcpError('parse', 'bad json', { mcp_url: SECRET_URL }), 'internal_error'],
  ['tool_error', new RemoteMcpError('tool_error', 'odd', { mcp_url: SECRET_URL }), 'internal_error'],
];

describe('bridge call failures', () => {
  for (const [label, error, code] of CASES) {
    test(`${label} on a read → ${code}, secret-free, and no fix widens the client`, async () => {
      const b = await startBridge({ forward: async () => { throw error; } });
      try {
        const r = await b.client.callTool({ name: 'get_page', arguments: { slug: 'notes/x' } });
        expect(r.isError).toBe(true);
        const env = body(r);
        expect(env.code).toBe(code);
        expect(env.stage).toBe('call');
        noSecrets(JSON.stringify(r));
        noSecrets(b.logs.join('\n'));
        expect(JSON.stringify(env)).not.toMatch(/--scopes|rescope|register-client[^"]*admin/);
      } finally { await b.close(); }
    });
  }
});

describe('bridge list failures', () => {
  for (const [label, error, code] of CASES) {
    test(`${label} on tools/list → JSON-RPC error with the ${code} envelope and no side effects`, async () => {
      let calls = 0;
      const b = await startBridge({ list: async () => { calls++; throw error; } });
      try {
        let caught: unknown;
        try { await b.client.listTools(); } catch (e) { caught = e; }
        expect(caught).toBeInstanceOf(McpError);
        const data = (caught as McpError).data as Record<string, unknown>;
        expect(data.code).toBe(code);
        expect(data.side_effects).toBe('none');
        expect(typeof data.stage).toBe('string');
        noSecrets(JSON.stringify(data) + (caught as Error).message);
        expect(b.logs.some(l => l.includes(`code=${code}`) || l.includes(code))).toBe(true);
        noSecrets(b.logs.join('\n'));
        expect(calls).toBeGreaterThan(0);
      } finally { await b.close(); }
    });
  }
});

describe('write identity', () => {
  test('an accepted mutation whose answer was lost keeps its request_id and says the outcome is unknown', async () => {
    let sentId: unknown;
    const b = await startBridge({ forward: async (_c, _n, args) => {
      sentId = args.request_id;
      throw new RemoteMcpError('network', 'socket hang up', { mcp_url: SECRET_URL, kind: 'unreachable', request_id: args.request_id as string, submission_status: 'unknown' });
    } });
    try {
      const env = body(await b.client.callTool({ name: 'put_page', arguments: { slug: 'notes/x', content: 'x' } }));
      expect(env.code).toBe('write_outcome_unknown');
      expect(env.submission_status).toBe('unknown');
      expect(env.request_id).toBe(sentId);
      expect(env.retryable).toBe(false);
      expect(JSON.stringify(env)).toContain('get_write_request');
      expect(env.fix.argv).toEqual(['gbrain', 'write-request', '--', sentId]);
    } finally { await b.close(); }
  });

  test("#11606: a lost answer to a write sent under the caller's own printable request_id names that id, not a blind resend", async () => {
    // The forwarder reports a request_id only when it is a UUID.
    const b = await startBridge({ forward: async () => { throw new RemoteMcpError('network', 'socket hang up', { mcp_url: SECRET_URL, kind: 'unreachable', submission_status: 'unknown' }); } });
    try {
      const env = body(await b.client.callTool({ name: 'put_page', arguments: { slug: 'notes/x', content: 'x', request_id: 'put-notes-x-1' } }));
      expect(env).toMatchObject({ code: 'write_outcome_unknown', retryable: false, request_id: 'put-notes-x-1' });
      expect(env.fix.argv).toEqual(['gbrain', 'write-request', '--', 'put-notes-x-1']);
    } finally { await b.close(); }
  });

  test('#11606: a pending write is not retryable when the bridge, not the caller, chose its request_id', async () => {
    const b = await startBridge({ forward: async (_c, _n, args) => ({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'write_pending', code: 'write_pending', retryable: true, write_request: { request_id: args.request_id, state: 'queued' } }) }] }) });
    try {
      const unkeyed = body(await b.client.callTool({ name: 'put_page', arguments: { slug: 'notes/x', content: 'x' } }));
      expect(unkeyed).toMatchObject({ code: 'write_pending', retryable: false });
      expect(unkeyed.write_request.request_id).toMatch(/^[0-9a-f-]{36}$/);
      const keyed = body(await b.client.callTool({ name: 'put_page', arguments: { slug: 'notes/x', content: 'x', request_id: 'put-notes-x-1' } }));
      expect(keyed).toMatchObject({ code: 'write_pending', retryable: true });
    } finally { await b.close(); }
  });

  test('a mutation that was never sent is safe to resend', async () => {
    const b = await startBridge({ forward: async (_c, _n, args) => {
      throw new RemoteMcpError('network', 'ECONNREFUSED', { mcp_url: SECRET_URL, kind: 'unreachable', request_id: args.request_id as string, submission_status: 'not_sent' });
    } });
    try {
      const env = body(await b.client.callTool({ name: 'put_page', arguments: { slug: 'notes/x', content: 'x' } }));
      expect(env.code).toBe('unavailable');
      expect(env.submission_status).toBe('not_sent');
    } finally { await b.close(); }
  });

  test('a job submission whose answer was lost points at list_jobs, not a write receipt', async () => {
    const b = await startBridge({ forward: async () => {
      throw new RemoteMcpError('network', 'reset', { mcp_url: SECRET_URL, kind: 'unreachable', submission_status: 'unknown' });
    } });
    try {
      const env = body(await b.client.callTool({ name: 'submit_job', arguments: { name: 'sync' } }));
      expect(env.code).toBe('write_outcome_unknown');
      expect(JSON.stringify(env)).toContain('list_jobs');
      expect(JSON.stringify(env)).not.toContain('get_write_request');
    } finally { await b.close(); }
  });
});

for (const kind of testBackends()) describe(`lost ledger replies (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (kind === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      return;
    }
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => { if (close) await close(); else await engine?.disconnect(); });

  for (const name of ['policy_reserve', 'log_action']) {
    const args = { verb: 'spend', summary: 'Printer paper', currency: 'USD',
      ...(name === 'policy_reserve' ? { amount: 17 } : { spent: 17, estimated: true }) };
    const actionId = (out: CallToolResult) => name === 'policy_reserve' ? body(out).reservation.action_id : body(out).action_id;

    for (const request_id of [undefined, crypto.randomUUID()]) {
      test(`${name} after commit, ${request_id ? 'caller key' : 'no key'}: following recovery cannot record twice`, async () => {
        const committed: string[] = [];
        const b = await startBridge({
          surface: 'full',
          list: async () => ({ server: HOST, tools: [name, 'get_action', 'ledger_entries'].map(name => ({ name, inputSchema: { type: 'object' as const } })) }),
          forward: async (_c, tool, input) => {
            const out = await dispatchToolCall(engine, tool, input, { remote: true, transport: 'http', sourceId: 'default', surfaceCeiling: 'full' }) as CallToolResult;
            if (tool !== name || out.isError) return out;
            committed.push(actionId(out));
            if (committed.length === 1) throw new RemoteMcpError('network', 'reply lost', { kind: 'timeout', submission_status: 'unknown' });
            return out;
          },
        });
        try {
          await b.client.listTools();
          const call = { name, arguments: request_id ? { ...args, request_id } : args };
          const failure = body(await b.client.callTool(call));
          expect(committed).toHaveLength(1);
          expect(committed[0]).toMatch(/^actions\//);
          if (failure.retryable) await b.client.callTool(call);
          expect(new Set(committed).size).toBe(1);
          expect(failure).toMatchObject({ code: 'write_outcome_unknown', retryable: false, submission_status: 'unknown' });
          expect(failure.request_id).toBe(request_id);
          expect(JSON.stringify(failure)).not.toMatch(/get_write_request|is idempotent|write-request/);
          const lookup = failure.fix.mcp;
          expect(lookup.tool).toBe(request_id ? 'get_action' : 'ledger_entries');
          const readback = body(await b.client.callTool({ name: lookup.tool, arguments: lookup.arguments }));
          if (request_id) {
            expect(lookup.arguments).toEqual({ request_id });
            expect(readback.action_id).toBe(committed[0]);
            expect(failure.recovery).toContain('same request_id');
            const replay = await b.client.callTool(call) as CallToolResult;
            expect(body(replay).replayed).toBe(true);
            expect(actionId(replay)).toBe(committed[0]);
          } else {
            expect(failure.recovery).toContain('Do not resend');
            expect(readback.entries.map((e: { action_id: string }) => e.action_id)).toContain(committed[0]);
          }
        } finally { await b.close(); }
      });
    }
  }
});

test('only unsent ledger calls allow a bare retry; read failures retain their normal advice', async () => {
  const b = await startBridge({ forward: async (_c, name) => {
    throw new RemoteMcpError('network', 'interrupted', {
      kind: name === 'log_action' ? 'aborted' : 'unreachable', submission_status: name === 'policy_reserve' ? 'not_sent' : 'unknown',
    });
  } });
  try {
    const lost = body(await b.client.callTool({ name: 'log_action', arguments: { request_id: '  ' } }));
    expect(lost).toMatchObject({ code: 'write_outcome_unknown', retryable: false });
    expect(lost.request_id).toBeUndefined();
    expect(lost.suggestion).not.toContain('send the call again');
    const unsent = body(await b.client.callTool({ name: 'policy_reserve', arguments: {} }));
    expect(unsent).toMatchObject({ retryable: true, side_effects: 'none' });
    const read = body(await b.client.callTool({ name: 'get_action', arguments: { request_id: crypto.randomUUID() } }));
    expect(read).toMatchObject({ code: 'unavailable', retryable: true });
    expect(read.submission_status).toBeUndefined();
  } finally { await b.close(); }
});

test('an in-flight ledger write on EOF is checked by action, not the internal write receipt', async () => {
  const request_id = crypto.randomUUID();
  let started = false;
  const b = await startBridge({ eofDrainMs: 50, forward: async () => { started = true; return new Promise<CallToolResult>(() => {}); } });
  try {
    void b.client.callTool({ name: 'log_action', arguments: { request_id } }).catch(() => {});
    for (let i = 0; i < 200 && !started; i++) await Bun.sleep(5);
    b.stdin.emit('end');
    for (let i = 0; i < 400 && !b.exits.length; i++) await Bun.sleep(5);
    const line = b.logs.find(l => l.includes('code=write_outcome_unknown'));
    expect(line).toContain(request_id);
    expect(line).toContain('get_action');
    expect(line).not.toContain('write-request');
    expect(b.exits).toEqual([1]);
  } finally { await b.close(); }
  let startedBlank = false;
  const blank = await startBridge({ eofDrainMs: 50, forward: async () => { startedBlank = true; return new Promise<CallToolResult>(() => {}); } });
  try {
    void blank.client.callTool({ name: 'policy_reserve', arguments: { request_id: '   ' } }).catch(() => {});
    for (let i = 0; i < 200 && !startedBlank; i++) await Bun.sleep(5);
    blank.stdin.emit('end');
    for (let i = 0; i < 400 && !blank.exits.length; i++) await Bun.sleep(5);
    const line = blank.logs.find(l => l.includes('code=write_outcome_unknown'));
    expect(line).toContain('ledger_entries');
    expect(line).not.toContain('request_id=');
    expect(line).not.toContain('write-request');
    expect(blank.exits).toEqual([1]);
  } finally { await blank.close(); }
});

describe('unexpected faults', () => {
  test('a thrown non-remote error becomes internal_error with a 0600 trace, and the next call still works', async () => {
    let n = 0;
    const b = await startBridge({ forward: async () => {
      if (n++ === 0) throw new Error(`kaboom at ${SECRET_URL}`);
      return { content: [{ type: 'text', text: '{"ok":true}' }] };
    } });
    try {
      const first = await b.client.callTool({ name: 'get_page', arguments: { slug: 'notes/x' } });
      expect(first.isError).toBe(true);
      const env = body(first);
      expect(env.code).toBe('internal_error');
      const trace = b.logs.map(l => /trace=(\S+)/.exec(l)?.[1]).find(Boolean);
      expect(trace && existsSync(trace)).toBe(true);
      expect(statSync(trace!).mode & 0o777).toBe(0o600);
      noSecrets(await Bun.file(trace!).text());
      noSecrets(JSON.stringify(first) + b.logs.join('\n'));
      const second = await b.client.callTool({ name: 'get_page', arguments: { slug: 'notes/x' } });
      expect(second.isError ?? false).toBe(false);
      expect(body(second)).toEqual({ ok: true });
    } finally { await b.close(); }
  });

  test('stdin EOF whose drain bound expires with a write in flight logs write_outcome_unknown and exits 1', async () => {
    let started = false;
    const b = await startBridge({ eofDrainMs: 50, forward: async () => { started = true; return await new Promise<CallToolResult>(() => {}); } });
    try {
      void b.client.callTool({ name: 'put_page', arguments: { slug: 'notes/eof-example', content: 'x' } }).catch(() => {});
      for (let i = 0; i < 200 && !started; i++) await Bun.sleep(5);
      b.stdin.emit('end');
      for (let i = 0; i < 400 && !b.exits.length; i++) await Bun.sleep(5);
      const unknown = b.logs.filter(l => l.includes('code=write_outcome_unknown'));
      expect(unknown).toHaveLength(1);
      expect(unknown[0]).toMatch(/tool=put_page submission_status=unknown request_id=[0-9a-f-]{36} fix="gbrain write-request -- [0-9a-f-]{36}"/);
      expect(b.exits[0]).toBe(1);
    } finally { await b.close(); }
  });

  test('a startup failure exits 1 with one secret-free stderr line', async () => {
    const b = await startBridge({ transport: () => { throw new Error(`cannot open ${SECRET_URL}`); } });
    expect(b.exits).toEqual([1]);
    const fatal = b.logs.filter(l => l.includes('code=internal_error'));
    expect(fatal).toHaveLength(1);
    expect(fatal[0]).toContain('stage=startup');
    noSecrets(b.logs.join('\n'));
  });
});

describe('audience', () => {
  test('an audience-bearing call to a host too old to enforce it is refused before it is sent', async () => {
    let sent = 0;
    const b = await startBridge({ forward: async (_c, _n, _a, o) => {
      const refused = o.admit?.({ name: 'gbrain', version: '0.60.500.0' });
      if (refused) return refused;
      sent++;
      return { content: [{ type: 'text', text: '{}' }] };
    } });
    try {
      const env = body(await b.client.callTool({ name: 'query', arguments: { query: 'x' }, _meta: { on_behalf_of: ['alice-example'] } }));
      expect(env.code).toBe('host_upgrade_required');
      expect(env.min_host_version).toBe('0.60.543.0');
      expect(sent).toBe(0);
    } finally { await b.close(); }
  });

  test('a read answer that does not report its audience is withheld', async () => {
    const b = await startBridge({ forward: async (_c, _n, _a, o) => {
      expect(o.meta).toEqual({ on_behalf_of: ['alice-example'], session_id: 's-1' });
      return { content: [{ type: 'text', text: '{"rows":["canary-row-8543"]}' }] };
    } });
    try {
      const r = await b.client.callTool({ name: 'query', arguments: { query: 'x' }, _meta: { on_behalf_of: ['alice-example'], session_id: 's-1' } });
      expect(body(r).code).toBe('host_upgrade_required');
      expect(JSON.stringify(r)).not.toContain('canary-row-8543');
    } finally { await b.close(); }
  });

  test('a read answer that reports its audience is relayed unchanged', async () => {
    const answer: CallToolResult = { content: [{ type: 'text', text: '{"rows":[]}' }], _meta: { access: { audience: ['alice-example'] } } };
    const b = await startBridge({ forward: async () => answer });
    try {
      const r = await b.client.callTool({ name: 'query', arguments: { query: 'x' }, _meta: { on_behalf_of: ['alice-example'] } });
      expect(r).toEqual(answer);
    } finally { await b.close(); }
  });

  test('a non-object _meta is never relayed (the protocol layer drops the frame before any handler)', async () => {
    let sent = 0;
    const b = await startBridge({ forward: async () => { sent++; return { content: [] }; } });
    try {
      let failed = false;
      try { await b.client.request({ method: 'tools/call', params: { name: 'query', arguments: { query: 'x' }, _meta: 'alice-example' as never } }, CallToolResultSchema, { timeout: 1000 }); }
      catch { failed = true; }
      expect(failed).toBe(true);
      expect(sent).toBe(0);
      expect((await b.client.callTool({ name: 'query', arguments: { query: 'x' } })).isError ?? false).toBe(false);
      expect(sent).toBe(1);
    } finally { await b.close(); }
  });
});

describe('request_tools schemas the host describes enter the bridge tool list', () => {
  const hostVerbsOnly: RemoteToolDefs = { server: HOST, tools: ['query', 'request_tools'].map(name => ({ name, inputSchema: { type: 'object' as const } })) };
  const described = { content: [{ type: 'text' as const, text: JSON.stringify({ tools: [{ name: 'get_page', description: 'Read a page', inputSchema: { type: 'object', properties: { slug: { type: 'string' } } } }] }) }] };

  for (const advertise of [undefined, 'verbs'] as const) {
    test(`a tool the host lists only after request_tools is listed next time (advertise=${advertise ?? 'none'})`, async () => {
      const b = await startBridge({ list: async () => hostVerbsOnly, forward: async () => described, ...(advertise ? { advertise } : {}) });
      try {
        expect((await b.client.listTools()).tools.map(x => x.name)).not.toContain('get_page');
        const r = await b.client.callTool({ name: 'request_tools', arguments: { tools: ['get_page'] } });
        expect(r.isError ?? false).toBe(false);
        const after = (await b.client.listTools()).tools;
        expect(after.map(x => x.name)).toContain('get_page');
        expect(after.find(x => x.name === 'get_page')?.inputSchema).toEqual({ type: 'object', properties: { slug: { type: 'string' } } });
      } finally { await b.close(); }
    });
  }

  test('GST-4958: non-widenable narrow bridge filters catalogs, resolves {area} locally without an existence oracle, strips hidden did_you_mean, and tolerates malformed groups', async () => {
    const lockedCfg = { ...cfg, mcp: { allow_session_widen: false } } as unknown as GBrainConfig;
    const newHostNote = 'Call request_tools {tools: ["name", ...]} for full schemas, {area: "name"} or {detail: "full"} for per-tool summaries, or {surface: "starter"|"full"} to persist a wider tool surface.';
    const compactPayload = {
      catalog: [
        { area: 'pages', one_line: 'Pages.', tools: ['get_page', 'purge_deleted_pages'] },
        { area: 'admin', one_line: 'Admin.', tools: ['get_health'] },
        { area: 'schema', one_line: 'Schema.', tools: ['schema_lint'] },
        { area: 'malformed', one_line: 'Bad.', tools: 'not-an-array' },
      ],
      total_tools: 4,
      note: newHostNote,
    };
    const fullPayload = {
      catalog: [
        { area: 'pages', one_line: 'Pages.', tools: [{ name: 'get_page', one_line: 'Read.' }, { name: 'purge_deleted_pages', one_line: 'Purge.' }] },
        { area: 'admin', one_line: 'Admin.', tools: [{ name: 'get_health', one_line: 'Health.' }] },
        { area: 'schema', one_line: 'Schema.', tools: [{ name: 'schema_lint', one_line: 'Lint.' }] },
        { area: 'malformed', one_line: 'Bad.', tools: null },
      ],
      total_tools: 4,
      note: newHostNote,
    };
    const forwardedArgs: Array<Record<string, unknown>> = [];
    const b = await startBridge({
      cfg: lockedCfg,
      surface: 'starter',
      forward: async (_c, _n, args) => {
        forwardedArgs.push(args);
        if (Array.isArray(args.tools)) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                tools: [],
                did_you_mean: ['get_health', 'get_page'],
                catalog: compactPayload.catalog,
                total_tools: 4,
                note: `None of the requested names is a tool this connection can call. The closest callable names are in did_you_mean; the catalog lists every tool you can call. ${newHostNote}`,
              }),
            }],
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(args.detail === 'full' ? fullPayload : compactPayload) }],
        };
      },
    });
    try {
      const compactRes = body(await b.client.callTool({ name: 'request_tools', arguments: {} }));
      expect(compactRes.catalog).toEqual([{ area: 'pages', one_line: 'Pages.', tools: ['get_page'] }]);
      expect(compactRes.total_tools).toBe(1);
      expect(compactRes.note).not.toContain('{surface:');
      expect(compactRes.note).toContain('{area:');

      const fullRes = body(await b.client.callTool({ name: 'request_tools', arguments: { detail: 'full' } }));
      expect(fullRes.catalog).toEqual([{ area: 'pages', one_line: 'Pages.', tools: [{ name: 'get_page', one_line: 'Read.' }] }]);
      expect(fullRes.total_tools).toBe(1);

      // Visible area drill-down keeps per-tool one_lines (default) or names-only (detail:'summary').
      const pagesArea = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'pages' } }));
      expect(pagesArea.catalog).toEqual([{ area: 'pages', one_line: 'Pages.', tools: [{ name: 'get_page', one_line: 'Read.' }] }]);
      expect(pagesArea.total_tools).toBe(1);
      expect(pagesArea.did_you_mean).toBeUndefined();
      const pagesSummary = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'pages', detail: 'summary' } }));
      expect(pagesSummary.catalog).toEqual([{ area: 'pages', one_line: 'Pages.', tools: ['get_page'] }]);
      expect(pagesSummary.total_tools).toBe(1);

      // Host-only area vs nonexistent area must be byte-identical (zero existence oracle).
      const hiddenArea = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'schema' } }));
      const nonexistentArea = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'zzqx_nonexistent' } }));
      expect(hiddenArea).toEqual(nonexistentArea);
      expect(hiddenArea.catalog).toEqual([{ area: 'pages', one_line: 'Pages.', tools: ['get_page'] }]);
      expect(hiddenArea.total_tools).toBe(1);
      expect(hiddenArea.did_you_mean).toBeUndefined();

      // Typo near hidden host area must never suggest it; typo near visible area suggests only visible area.
      const hiddenTypo = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'schemz' } }));
      expect(hiddenTypo.did_you_mean).toBeUndefined();
      const visibleTypo = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'pagez' } }));
      expect(visibleTypo.did_you_mean).toEqual(['pages']);

      // Host did_you_mean on {tools} misses is filtered against allowedOps (hidden get_health stripped).
      const toolMiss = body(await b.client.callTool({ name: 'request_tools', arguments: { tools: ['get_healt'] } }));
      expect(toolMiss.did_you_mean).toEqual(['get_page']);
      expect(JSON.stringify(toolMiss)).not.toContain('get_health');

      // Narrow bridge stripped area before relaying to host.
      expect(forwardedArgs.every(a => a.area === undefined)).toBe(true);
    } finally { await b.close(); }
  });

  test('GST-4958: bridge validates detail before widening, forwards detail with {surface, tools}, and avoids advertising {area}/{detail} on older hosts', async () => {
    const seenArgs: Array<Record<string, unknown>> = [];
    const oldHostNote = 'Call request_tools {tools: ["name", ...]} for full schemas, or {surface: "starter"|"full"} to persist a wider tool surface.';
    const b = await startBridge({
      surface: 'starter',
      forward: async (_c, _n, args) => {
        seenArgs.push(args);
        return {
          content: [{ type: 'text', text: JSON.stringify({ catalog: [{ area: 'pages', tools: [{ name: 'get_page', one_line: 'Read.' }] }], total_tools: 1, note: oldHostNote }) }],
        };
      },
    });
    try {
      // Older host without {area:} in its note: bridge note does not advertise {area} or {detail}.
      const oldRes = body(await b.client.callTool({ name: 'request_tools', arguments: {} }));
      expect(oldRes.note).not.toContain('{area:');
      expect(oldRes.note).not.toContain('{detail:');

      // Invalid detail with {surface: 'full'} rejects before widening the session.
      const bad = await b.client.callTool({ name: 'request_tools', arguments: { surface: 'full', detail: 'bogus' } });
      expect(bad.isError).toBe(true);
      expect(body(bad).code).toBe('invalid_params');
      // Session stayed at starter (get_health still refused by bridge).
      const stillNarrow = await b.client.callTool({ name: 'get_health', arguments: {} });
      expect(stillNarrow.isError).toBe(true);
      expect(body(stillNarrow).code).toBe('unknown_tool');

      // Valid {surface: 'full', tools: [], detail: 'full'} widens and forwards detail to host.
      const ok = await b.client.callTool({ name: 'request_tools', arguments: { surface: 'full', tools: [], detail: 'full' } });
      expect(ok.isError ?? false).toBe(false);
      expect(seenArgs[seenArgs.length - 1]).toEqual({ tools: [], detail: 'full' });
    } finally { await b.close(); }
  });

  test('GST-4958: narrow bridge strips all-hidden did_you_mean and rewrites note cleanly', async () => {
    const lockedCfg = { ...cfg, mcp: { allow_session_widen: false } } as unknown as GBrainConfig;
    const newHostNote = 'Call request_tools {tools: ["name", ...]} for full schemas, {area: "name"} or {detail: "full"} for per-tool summaries, or {surface: "starter"|"full"} to persist a wider tool surface.';
    const b = await startBridge({
      cfg: lockedCfg,
      surface: 'starter',
      forward: async () => ({
        content: [{
          type: 'text',
          text: JSON.stringify({
            tools: [],
            did_you_mean: ['get_health'],
            catalog: [{ area: 'pages', one_line: 'Pages.', tools: ['get_page'] }],
            total_tools: 1,
            note: `None of the requested names is a tool this connection can call. The closest callable names are in did_you_mean; the catalog lists every tool you can call. ${newHostNote}`,
          }),
        }],
      }),
    });
    try {
      const res = body(await b.client.callTool({ name: 'request_tools', arguments: { tools: ['get_healt'] } }));
      expect(res.did_you_mean).toBeUndefined();
      expect(res.note).not.toContain('did_you_mean');
      expect(res.note).toContain('None of the requested names');
      expect(res.note).not.toContain('{surface:');
    } finally { await b.close(); }
  });

});

describe('GST-4958: narrow bridge against real dispatchToolCall', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
  });

  test('normalizes null/empty optional idioms, preserves sibling/security keys, and honors GBRAIN_MCP_FORCE_SURFACE', async () => {
    const lockedCfg = { ...cfg, mcp: { allow_session_widen: false } } as unknown as GBrainConfig;
    const seenCaps: Array<readonly string[] | undefined> = [];
    const hostForward: Forward = async (_c, name, args, opts) => {
      seenCaps.push(opts.clientCapabilities);
      const res = await dispatchToolCall(engine, name, args, {
        remote: true,
        transport: 'http',
        sourceId: 'default',
        surfaceCeiling: 'full',
        ...(opts.meta ? { meta: opts.meta } : {}),
      });
      return res as CallToolResult;
    };
    const b = await startBridge({ cfg: lockedCfg, surface: 'starter', forward: hostForward });
    try {
      // Optional null/empty idioms must engage localAreaFilter (no existence oracle, non-empty starter catalog).
      const control = body(await b.client.callTool({ name: 'request_tools', arguments: { area: 'zzqx_none', detail: null } }));
      expect(control.total_tools).toBeGreaterThan(20);
      expect(control.did_you_mean).toBeUndefined();
      for (const variant of [
        { area: 'schema', detail: null },
        { area: 'schema', detail: '' },
        { area: 'schema', tools: null },
        { area: 'schema', surface: '' },
        { area: 'schema', surface: null },
      ]) {
        const got = body(await b.client.callTool({ name: 'request_tools', arguments: variant }));
        expect(got).toEqual(control);
      }

      // surface: null / '' alone does not hit widenSession invalid_params.
      const nullSurface = await b.client.callTool({ name: 'request_tools', arguments: { surface: null } });
      expect(nullSurface.isError ?? false).toBe(false);
      expect(body(nullSurface).total_tools).toBe(control.total_tools);

      // Sibling unknown keys still reach host strict validation (mutating op rejects unknown params).
      const unknownKey = await b.client.callTool({ name: 'request_tools', arguments: { area: 'pages', unknown_foo: 1 } });
      expect(unknownKey.isError).toBe(true);
      expect(body(unknownKey).code).toBe('invalid_params');

      // Sibling on_behalf_of inside arguments still triggers host fail-closed refusal.
      const oboInArgs = await b.client.callTool({ name: 'request_tools', arguments: { area: 'pages', on_behalf_of: ['alice-example'] } });
      expect(oboInArgs.isError).toBe(true);
      expect(body(oboInArgs).code).toBe('on_behalf_of_in_arguments');

      // Sibling _meta.hot_memory:'off' is preserved through area rewrite.
      const noHot = await b.client.callTool({ name: 'request_tools', arguments: { area: 'pages', _meta: { hot_memory: 'off' } } });
      expect(noHot.isError ?? false).toBe(false);
      expect((noHot._meta as Record<string, unknown> | undefined)?.brain_hot_memory).toBeUndefined();

      // Upgraded bridge advertises compact-catalog capability so upgraded hosts serve compact string[] catalogs.
      expect(seenCaps.length).toBeGreaterThan(0);
      for (const caps of seenCaps) expect(caps).toEqual(['compact-catalog']);
    } finally { await b.close(); }

    // Widenable bridge accepts detail: null / '' with {surface: 'full'}.
    const wide = await startBridge({ surface: 'starter', forward: hostForward });
    try {
      const rNull = await wide.client.callTool({ name: 'request_tools', arguments: { surface: 'full', detail: null } });
      expect(rNull.isError ?? false).toBe(false);
      expect(body(rNull).surface).toBe('full');
      const rEmpty = await wide.client.callTool({ name: 'request_tools', arguments: { surface: 'full', detail: '' } });
      expect(rEmpty.isError ?? false).toBe(false);
    } finally { await wide.close(); }

    // GBRAIN_MCP_FORCE_SURFACE=starter with default allow_session_widen=true filters catalog and {area} locally.
    await withEnv({ GBRAIN_MCP_FORCE_SURFACE: 'starter' }, async () => {
      const clamped = await startBridge({ surface: 'starter', forward: hostForward });
      try {
        const schemaRes = body(await clamped.client.callTool({ name: 'request_tools', arguments: { area: 'schema' } }));
        const noneRes = body(await clamped.client.callTool({ name: 'request_tools', arguments: { area: 'zzqx_none' } }));
        expect(schemaRes).toEqual(noneRes);
        expect(schemaRes.total_tools).toBeGreaterThan(20);
        expect(schemaRes.note).not.toContain('{surface:');
      } finally { await clamped.close(); }
    });
  }, 60_000);
});

describe('core surface bridge enforces parameter narrowing and omits request_tools hints', () => {
  const fullHostTools: RemoteToolDefs = {
    server: HOST,
    tools: [
      {
        name: 'get_page',
        description: 'Read a page',
        inputSchema: {
          type: 'object' as const,
          properties: {
            slug: { type: 'string' },
            include_deleted: { type: 'boolean' },
          },
          required: ['slug'],
        },
      },
      { name: 'get_health', description: 'Health check', inputSchema: { type: 'object' as const } },
      { name: 'request_tools', description: 'Discover tools', inputSchema: { type: 'object' as const } },
    ],
  };

  test('strips full-only params from listed schemas and refuses them locally without forwarding', async () => {
    const forwardedNames: string[] = [];
    const b = await startBridge({
      surface: 'core',
      list: async () => fullHostTools,
      forward: async (_c, name) => { forwardedNames.push(name); return { content: [{ type: 'text', text: '{}' }] }; },
    });
    try {
      const listed = (await b.client.listTools()).tools;
      expect(listed.map(t => t.name)).toEqual(['get_page']);
      const props = (listed[0]!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      expect(Object.keys(props)).toEqual(['slug']);
      forwardedNames.length = 0;

      const badParam = await b.client.callTool({ name: 'get_page', arguments: { slug: 'a', include_deleted: true } });
      expect(badParam.isError).toBe(true);
      expect(body(badParam).code).toBe('param_not_on_surface');
      expect(JSON.stringify(badParam)).not.toContain('request_tools');
      expect(forwardedNames).toEqual([]);

      const hiddenTool = await b.client.callTool({ name: 'get_health', arguments: {} });
      expect(hiddenTool.isError).toBe(true);
      expect(body(hiddenTool).code).toBe('unknown_tool');
      expect(JSON.stringify(hiddenTool)).not.toContain('request_tools');
      expect(forwardedNames).toEqual([]);

      const ok = await b.client.callTool({ name: 'get_page', arguments: { slug: 'a' } });
      expect(ok.isError ?? false).toBe(false);
      expect(forwardedNames).toEqual(['get_page']);
    } finally { await b.close(); }
  });

  test('resolves missing core descriptors from a verbs-advertising host via request_tools without listing request_tools', async () => {
    const verbsHost: RemoteToolDefs = {
      server: HOST,
      tools: [
        { name: 'recall', description: 'Recall', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } } } },
        { name: 'request_tools', description: 'Discover', inputSchema: { type: 'object' as const } },
      ],
    };
    const b = await startBridge({
      surface: 'core',
      list: async () => verbsHost,
      forward: async (_c, name, args) => {
        if (name === 'request_tools' && Array.isArray(args.tools)) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                tools: [
                  { name: 'search', description: 'Search', inputSchema: { type: 'object', properties: { query: { type: 'string' }, include_deleted: { type: 'boolean' } } } },
                  { name: 'get_page', description: 'Get page', inputSchema: { type: 'object', properties: { slug: { type: 'string' }, include_deleted: { type: 'boolean' } } } },
                ],
              }),
            }],
          };
        }
        return { content: [{ type: 'text', text: '{}' }] };
      },
    });
    try {
      const listed = (await b.client.listTools()).tools;
      expect(listed.map(t => t.name).sort()).toEqual(['get_page', 'recall', 'search']);
      const getPageProps = Object.keys((listed.find(t => t.name === 'get_page')!.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(getPageProps).toEqual(['slug']);
    } finally { await b.close(); }
  });

  test('preserves strict-host passthrough fields (_meta, dry_run, room) while stripping full-only and prototype keys', async () => {
    const strictHost: RemoteToolDefs = {
      server: HOST,
      tools: [
        {
          name: 'put_page',
          description: 'Write page',
          inputSchema: {
            type: 'object' as const,
            properties: {
              slug: { type: 'string' },
              content: { type: 'string' },
              drop_timeline: { type: 'boolean' },
              _meta: { type: 'object' },
              dry_run: { type: 'boolean' },
              room: { type: 'array' },
              constructor: { type: 'string' },
              toString: { type: 'string' },
            },
            required: ['slug', 'content', 'constructor'],
            additionalProperties: false,
          } as RemoteToolDefs['tools'][number]['inputSchema'],
        },
      ],
    };
    const b = await startBridge({ surface: 'core', list: async () => strictHost });
    try {
      const listed = (await b.client.listTools()).tools;
      expect(listed.map(t => t.name)).toEqual(['put_page']);
      const schema = listed[0]!.inputSchema as { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
      expect(Object.keys(schema.properties ?? {}).sort()).toEqual(['_meta', 'content', 'dry_run', 'room', 'slug']);
      expect(schema.required).toEqual(['slug', 'content']);
      expect(schema.additionalProperties).toBe(false);
    } finally { await b.close(); }
  });

  test('retries core discovery on the next tools/list after a transient timeout, error, or malformed payload and logs a warning', async () => {
    const verbsHost: RemoteToolDefs = {
      server: HOST,
      tools: [
        { name: 'recall', description: 'Recall', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } } } },
        { name: 'request_tools', description: 'Discover', inputSchema: { type: 'object' as const } },
      ],
    };
    let attempt = 0;
    const b = await startBridge({
      surface: 'core',
      list: async () => verbsHost,
      forward: async (_c, name) => {
        if (name === 'request_tools') {
          attempt++;
          if (attempt === 1) throw new Error('ETIMEDOUT');
          if (attempt === 2) return { isError: true, content: [{ type: 'text', text: '{"code":"timeout"}' }] };
          if (attempt === 3) return { content: [{ type: 'text', text: 'not-json' }] };
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                tools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
              }),
            }],
          };
        }
        return { content: [{ type: 'text', text: '{}' }] };
      },
    });
    try {
      expect((await b.client.listTools()).tools.map(t => t.name)).toEqual(['recall']);
      expect((await b.client.listTools()).tools.map(t => t.name)).toEqual(['recall']);
      expect((await b.client.listTools()).tools.map(t => t.name)).toEqual(['recall']);
      expect(b.logs.filter(l => l.includes('core tool discovery')).length).toBe(3);

      const recovered = (await b.client.listTools()).tools;
      expect(recovered.map(t => t.name).sort()).toEqual(['recall', 'search']);
      expect(attempt).toBe(4);

      const cached = (await b.client.listTools()).tools;
      expect(cached.map(t => t.name).sort()).toEqual(['recall', 'search']);
      expect(attempt).toBe(4);
    } finally { await b.close(); }
  });

  test('shares one in-flight core discovery request across concurrent tools/list calls', async () => {
    const verbsHost: RemoteToolDefs = {
      server: HOST,
      tools: [
        { name: 'recall', description: 'Recall', inputSchema: { type: 'object' as const, properties: { query: { type: 'string' } } } },
        { name: 'request_tools', description: 'Discover', inputSchema: { type: 'object' as const } },
      ],
    };
    let forwardCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const b = await startBridge({
      surface: 'core',
      list: async () => verbsHost,
      forward: async (_c, name) => {
        if (name === 'request_tools') {
          forwardCalls++;
          await gate;
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                tools: [{ name: 'search', description: 'Search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
              }),
            }],
          };
        }
        return { content: [{ type: 'text', text: '{}' }] };
      },
    });
    try {
      const p1 = b.client.listTools();
      const p2 = b.client.listTools();
      await new Promise(r => setTimeout(r, 25));
      release();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(forwardCalls).toBe(1);
      expect(r1.tools.map(t => t.name).sort()).toEqual(['recall', 'search']);
      expect(r2.tools.map(t => t.name).sort()).toEqual(['recall', 'search']);
    } finally { await b.close(); }
  });
});
