import { afterEach, describe, expect, test } from 'bun:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RelayMcpHandler } from '../src/relay/mcp-server.ts';
import { openRelayStore } from '../src/relay/store.ts';
import { RELAY_ENDPOINT_PATH, RELAY_MAX_BODY_BYTES } from '../src/relay/types.ts';
import {
  RELAY_V2_EMPTY_SHA256,
  signRelayV2Ed25519Request,
} from '../src/relay-session/auth.ts';
import {
  computeRelayV2ConfigHash,
  computeRelayV2ReleaseSha,
} from '../src/relay-session/canary-v2.ts';
import {
  callRelayV2McpTool,
  streamRelayV2SessionEvents,
} from '../src/relay-session/client.ts';
import { startCombinedRelayServer } from '../src/relay-session/combined-server.ts';
import {
  createLocalDriverBridge,
  MockDriver,
} from '../src/relay-session/drivers/mock-driver.ts';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import {
  RelayV2HttpHandler,
  startRelayV2Server,
  type RelayV2ServerHandle,
} from '../src/relay-session/mcp-server.ts';
import {
  RELAY_V2_SESSION_SCOPED_TOOLS,
  RELAY_V2_SESSIONLESS_TOOLS,
  RELAY_V2_SUPPORTED_MCP_VERSIONS,
  RelayV2PubSub,
} from '../src/relay-session/operations.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';
import {
  createSessionApproval,
  storeVerifiedArtifactInStore,
} from '../src/relay-session/store-ops.ts';

const cleanupFns: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    try {
      await fn();
    } catch { // best-effort cleanup
    }
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  cleanupFns.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeStore(dir: string, name = 'relay-v2.sqlite'): { store: RelayV2Store; dbPath: string } {
  const dbPath = join(dir, name);
  const store = openRelayV2Store({ dbPath });
  cleanupFns.push(() => {
    try { store.close(); } catch {}
  });
  return { store, dbPath };
}

async function postMcp(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; json: Record<string, unknown> | null; text: string }> {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...headers,
    },
    body: raw,
  });
  const text = await res.text();
  let json: Record<string, unknown> | null = null;
  try {
    json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, json, text };
}

async function readSseEvents(
  url: string,
  headers: Record<string, string>,
  count: number,
  timeoutMs = 5_000,
): Promise<{ status: number; events: Array<{ id?: string; event?: string; data: string }> }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const events: Array<{ id?: string; event?: string; data: string }> = [];
  try {
    const res = await fetch(url, { method: 'GET', headers: { accept: 'text/event-stream', ...headers }, signal: ac.signal });
    if (!res.ok || !res.body) return { status: res.status, events };
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let curId: string | undefined;
    let curEv: string | undefined;
    let dataLines: string[] = [];
    while (events.length < count) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          if (dataLines.length > 0) {
            events.push({ id: curId, event: curEv, data: dataLines.join('\n') });
            curId = undefined;
            curEv = undefined;
            dataLines = [];
            if (events.length >= count) break;
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        const c = line.indexOf(':');
        const k = c === -1 ? line : line.slice(0, c);
        const v = c === -1 ? '' : line.slice(c + 1).replace(/^ /, '');
        if (k === 'id') curId = v;
        else if (k === 'event') curEv = v;
        else if (k === 'data') dataLines.push(v);
      }
    }
    await reader.cancel().catch(() => {});
    return { status: res.status, events };
  } catch {
    return { status: 200, events };
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
}

function startTestServer(store: RelayV2Store, extra: Partial<Parameters<typeof startRelayV2Server>[0]> = {}): RelayV2ServerHandle {
  const srv = startRelayV2Server({
    store,
    hostname: '127.0.0.1',
    port: 0,
    dataVersionPollMs: 50,
    ...extra,
  });
  cleanupFns.push(() => srv.stop());
  return srv;
}

describe('Agent Relay v2 Dual-Era MCP wire goldens (2025-* + 2026-07-28 GA)', () => {
  test('enforces HTTP framing, mandatory Origin 403, Mcp-Session-Id 400, and dual-era negotiation', async () => {
    const dir = makeTempDir('relay-v2-wire-');
    const { store } = makeStore(dir);
    const srv = startTestServer(store);
    const issued = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'admin',
      require_route: 'loopback',
    });
    const auth = { authorization: 'Bearer ' + issued.token! };

    // GET and DELETE return 405 with Allow: POST
    const getRes = await fetch(srv.mcpUrl, { method: 'GET', headers: auth });
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get('allow')).toBe('POST');
    const delRes = await fetch(srv.mcpUrl, { method: 'DELETE', headers: auth });
    expect(delRes.status).toBe(405);
    expect(delRes.headers.get('allow')).toBe('POST');

    // OPTIONS -> 403
    const optRes = await fetch(srv.mcpUrl, { method: 'OPTIONS', headers: auth });
    expect(optRes.status).toBe(403);

    // Invalid Origin and Sec-Fetch-* -> mandatory 403
    const originRes = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { ...auth, origin: 'https://evil.example' });
    expect(originRes.status).toBe(403);
    const secFetchRes = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { ...auth, 'sec-fetch-site': 'cross-site' });
    expect(secFetchRes.status).toBe(403);

    // Mcp-Session-Id rejected 400
    const sidRes = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { ...auth, 'mcp-session-id': 'ses_legacy' });
    expect(sidRes.status).toBe(400);

    // Accept missing application/json -> 406; application/json alone -> 200
    const badAccept = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { ...auth, accept: 'text/html' });
    expect(badAccept.status).toBe(406);
    const jsonOnlyAccept = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 1, method: 'ping' }, { ...auth, accept: 'application/json' });
    expect(jsonOnlyAccept.status).toBe(200);

    // Header vs _meta protocol version mismatch -> 400 / JSON-RPC -32020
    const mismatch = await postMcp(
      srv.mcpUrl,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } },
      },
      { ...auth, 'mcp-protocol-version': '2026-07-28' },
    );
    expect(mismatch.status).toBe(400);
    expect((mismatch.json?.error as { code?: number })?.code).toBe(-32020);

    // Unsupported protocol version -> -32022 with data.supported & data.requested
    const unsup = await postMcp(
      srv.mcpUrl,
      { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
      { ...auth, 'mcp-protocol-version': '2099-01-01' },
    );
    expect(unsup.status).toBe(400);
    const unsupErr = unsup.json?.error as { code?: number; data?: { supported?: string[]; requested?: string } };
    expect(unsupErr.code).toBe(-32022);
    expect(unsupErr.data?.requested).toBe('2099-01-01');
    expect(unsupErr.data?.supported).toEqual([...RELAY_V2_SUPPORTED_MCP_VERSIONS]);

    // Legacy Era 1 initialize negotiates highest mutually supported 2025-* (never -32022)
    const legacyInit = await postMcp(
      srv.mcpUrl,
      { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } },
      auth,
    );
    expect(legacyInit.status).toBe(200);
    expect((legacyInit.json?.result as { protocolVersion?: string }).protocolVersion).toBe('2025-11-25');

    // Era 1 notifications/initialized -> HTTP 202 empty body
    const notif1 = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', method: 'notifications/initialized' }, { ...auth, 'mcp-protocol-version': '2025-11-25' });
    expect(notif1.status).toBe(202);
    expect(notif1.text).toBe('');

    // Era 1 tools/list omits x-mcp-header
    const listEra1 = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} }, { ...auth, 'mcp-protocol-version': '2025-11-25' });
    expect(listEra1.status).toBe(200);
    const toolsEra1 = (listEra1.json?.result as { tools: Array<{ name: string; inputSchema: { properties: Record<string, Record<string, unknown>> } }> }).tools;
    expect(toolsEra1.length).toBe(10);
    for (const t of toolsEra1) {
      expect(t.inputSchema.properties.session_id?.['x-mcp-header']).toBeUndefined();
    }

    // Era 2 server/discover returns resultType='complete', _meta serverInfo, CacheableResult, exact annotations & x-mcp-header ONLY on 7 tools
    const discover = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 6, method: 'server/discover', params: {} }, auth);
    expect(discover.status).toBe(200);
    const discRes = discover.json?.result as Record<string, unknown>;
    expect(discRes.resultType).toBe('complete');
    expect(discRes.protocolVersion).toBe('2026-07-28');
    expect(discRes.ttlMs).toBe(300000);
    expect(discRes.cacheScope).toBe('private');
    expect((discRes._meta as Record<string, unknown>)['io.modelcontextprotocol/serverInfo']).toEqual({ name: 'gbrain-relay-v2', version: '2' });
    const toolsEra2 = discRes.tools as Array<{ name: string; annotations: Record<string, boolean>; inputSchema: { properties: Record<string, Record<string, unknown>> } }>;
    expect(toolsEra2.length).toBe(10);
    for (const t of toolsEra2) {
      if (RELAY_V2_SESSION_SCOPED_TOOLS.has(t.name)) {
        expect(t.inputSchema.properties.session_id?.['x-mcp-header']).toBe('Session-Id');
      } else {
        expect(RELAY_V2_SESSIONLESS_TOOLS.has(t.name)).toBe(true);
        expect(t.inputSchema.properties.session_id).toBeUndefined();
      }
      expect(typeof t.annotations.readOnlyHint).toBe('boolean');
      expect(typeof t.annotations.idempotentHint).toBe('boolean');
      expect(typeof t.annotations.destructiveHint).toBe('boolean');
      expect(typeof t.annotations.openWorldHint).toBe('boolean');
    }

    // Era 2 rejects removed initialize and ping with -32601
    const era2Init = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 7, method: 'initialize', params: {} }, { ...auth, 'mcp-protocol-version': '2026-07-28' });
    expect((era2Init.json?.error as { code?: number }).code).toBe(-32601);
    const era2Ping = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 8, method: 'ping', params: {} }, { ...auth, 'mcp-protocol-version': '2026-07-28' });
    expect((era2Ping.json?.error as { code?: number }).code).toBe(-32601);

    // Era 2 notification -> HTTP 202 empty body (no resultType)
    const era2Notif = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'r1' } }, { ...auth, 'mcp-protocol-version': '2026-07-28' });
    expect(era2Notif.status).toBe(202);
    expect(era2Notif.text).toBe('');

    // Era 2 Mcp-Method & Mcp-Name mismatches -> 400
    const badMethod = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }, { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' });
    expect(badMethod.status).toBe(400);
    const badName = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'session_capabilities', arguments: {} } }, { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-name': 'session_list' });
    expect(badName.status).toBe(400);

    // Era 2 SEP-2243: unexpected Mcp-Param-Session-Id on all 3 sessionless tools -> 400
    for (const toolName of ['session_capabilities', 'session_start', 'session_list']) {
      const r = await postMcp(
        srv.mcpUrl,
        { jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: toolName, arguments: {} } },
        { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-param-session-id': 'ses_unexpected' },
      );
      expect(r.status).toBe(400);
    }

    // Era 2 SEP-2243: session-scoped tool enforces match when present, tolerates omission
    const badSidHdr = await postMcp(
      srv.mcpUrl,
      { jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'session_status', arguments: { session_id: 'ses_a' } } },
      { ...auth, 'mcp-protocol-version': '2026-07-28', 'mcp-param-session-id': 'ses_b' },
    );
    expect(badSidHdr.status).toBe(400);
    const omittedSidHdr = await postMcp(
      srv.mcpUrl,
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'session_status', arguments: { session_id: 'ses_missing' } } },
      { ...auth, 'mcp-protocol-version': '2026-07-28' },
    );
    expect(omittedSidHdr.status).toBe(200);
    expect((omittedSidHdr.json?.result as { resultType?: string }).resultType).toBe('complete');

    // Forbidden methods rejected -32601 in both eras
    for (const bad of ['resources/list', 'prompts/list', 'completion/complete', 'sampling/createMessage']) {
      const r1 = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 14, method: bad, params: {} }, { ...auth, 'mcp-protocol-version': '2025-11-25' });
      expect((r1.json?.error as { code?: number }).code).toBe(-32601);
      const r2 = await postMcp(srv.mcpUrl, { jsonrpc: '2.0', id: 15, method: bad, params: {} }, { ...auth, 'mcp-protocol-version': '2026-07-28' });
      expect((r2.json?.error as { code?: number }).code).toBe(-32601);
    }
  });
});

describe('Real @modelcontextprotocol/sdk client interop & end-to-end MockDriver slice', () => {
  test('connects real @modelcontextprotocol/sdk Client and runs start -> steer -> tail -> stop on MockDriver', async () => {
    const dir = makeTempDir('relay-v2-sdk-');
    const { store } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const driver = new MockDriver({
      scenario: {
        deltaChunks: (p) => ['ChunkA:', p, ':ChunkB'],
        planOnStart: () => ({ steps: [{ title: 'Run tests', status: 'done' }] }),
      },
    });
    const bridge = await createLocalDriverBridge({
      store,
      driver,
      target_id: 'local-mock',
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanupFns.push(() => bridge.close());
    const bridges = new Map([[bridge.target_id, bridge]]);
    const srv = startTestServer(store, { pubsub, driverBridges: bridges });
    const issued = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:read', 'session:control', 'session:approve'],
      require_route: 'loopback',
    });

    const transport = new StreamableHTTPClientTransport(new URL(srv.mcpUrl), {
      requestInit: { headers: { authorization: 'Bearer ' + issued.token! } },
    });
    const client = new Client({ name: 'gbrain-test-sdk-client', version: '1.0.0' });
    await client.connect(transport);
    cleanupFns.push(() => client.close());

    await client.ping();
    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name).sort()).toEqual([
      'session_approve', 'session_artifact', 'session_capabilities', 'session_handoff',
      'session_list', 'session_start', 'session_status', 'session_steer', 'session_stop', 'session_tail',
    ]);

    const capRes = await client.callTool({ name: 'session_capabilities', arguments: {} });
    const caps = capRes.structuredContent as { principal_id: string; online_targets: Array<{ target_id: string }> };
    expect(caps.principal_id).toBe('alice-example');
    expect(caps.online_targets.some((t) => t.target_id === 'local-mock')).toBe(true);

    const startRes = await client.callTool({
      name: 'session_start',
      arguments: { harness: 'mock', prompt: 'hello-sdk', idempotency_key: 'idem_sdk_1' },
    });
    const started = startRes.structuredContent as { session_id: string; status: string };
    expect(started.session_id).toStartWith('sess_');
    expect(started.status).toBe('idle');

    const tailCompact = await client.callTool({
      name: 'session_tail',
      arguments: { session_id: started.session_id, after_seq: 0, view: 'compact' },
    });
    const compactDoc = tailCompact.structuredContent as { events: Array<{ kind: string; payload: { text?: string } }>; next_after_seq: number };
    expect(compactDoc.events.some((e) => e.kind === 'message.delta')).toBe(false);
    const completeEv = compactDoc.events.find((e) => e.kind === 'message.complete');
    expect(completeEv?.payload?.text).toBe('ChunkA:hello-sdk:ChunkB');
    expect(compactDoc.next_after_seq).toBeGreaterThan(0);

    const steerRes = await client.callTool({
      name: 'session_steer',
      arguments: { session_id: started.session_id, text: 'follow-up', mode: 'auto', idempotency_key: 'idem_sdk_2' },
    });
    expect((steerRes.structuredContent as { command_kind: string }).command_kind).toBe('steer');

    const stopRes = await client.callTool({
      name: 'session_stop',
      arguments: { session_id: started.session_id, mode: 'stop_session', idempotency_key: 'idem_sdk_3' },
    });
    expect((stopRes.structuredContent as { status: string }).status).toBe('cancelled');
  });
});

describe('Approvals, compact message.in_progress upsert, RBAC, and AGENT_OPERATOR_v1 errors', () => {
  test('enforces session:approve scope, canonical_action_sha256, awaiting_approval, and bound_session_id isolation', async () => {
    const dir = makeTempDir('relay-v2-rbac-');
    const { store } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const approvalDriver = new MockDriver({
      capabilities: { can_enforce_approvals: true },
      scenario: {
        approvalOnStart: () => ({
          native_request_id: 'nat_cmd_1',
          action_kind: 'command',
          action: { argv: ['bun', 'test'], cwd_rel: '.', env_keys: ['PATH'] },
        }),
      },
    });
    const bridge = await createLocalDriverBridge({
      store,
      driver: approvalDriver,
      target_id: 'sandbox-iso',
      isolation_level: 'os_isolated',
      trust_tier: 'sandboxed',
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanupFns.push(() => bridge.close());
    const srv = startTestServer(store, { pubsub, driverBridges: new Map([[bridge.target_id, bridge]]) });

    const agentController = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:read', 'session:control'], // intentionally lacks session:approve
      require_route: 'loopback',
    });
    const humanApprover = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:read', 'session:control', 'session:approve'],
      require_route: 'loopback',
    });
    const bobObserver = issueRelayV2Grant(store, {
      principal_id: 'bob-example',
      role: 'observer',
      scopes: ['session:read'],
      require_route: 'loopback',
    });

    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const agentCfg = { coreUrl: baseUrl, token: agentController.token! };
    const humanCfg = { coreUrl: baseUrl, token: humanApprover.token! };
    const bobCfg = { coreUrl: baseUrl, token: bobObserver.token! };

    // Start session with mcp_passthrough_profile to mint bound_session_id observer grant
    const s1 = await callRelayV2McpTool(agentCfg, 'session_start', {
      harness: 'mock',
      prompt: 'run build',
      mcp_passthrough_profile: 'readonly-relay',
      idempotency_key: 'req-a1',
    });
    expect(s1.ok).toBe(true);
    const sid1 = String(s1.structuredContent!.session_id);
    expect(s1.structuredContent!.effective_status).toBe('awaiting_approval');
    const pending = s1.structuredContent!.pending_approvals as Array<{ approval_id: string; canonical_action_sha256: string; risk_tier: string }>;
    expect(pending.length).toBe(1);
    expect(pending[0]!.risk_tier).toBe('high');

    // Start a second session to test bound_session_id cross-session invisibility
    const s2 = await callRelayV2McpTool(agentCfg, 'session_start', {
      harness: 'mock',
      prompt: 'second session',
      idempotency_key: 'req-a2',
    });
    const sid2 = String(s2.structuredContent!.session_id);

    // Mint an explicit bound_session_id observer grant for sid1 and verify sid2 is indistinguishable session_not_found
    const boundGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'observer',
      bound_session_id: sid1,
      taint_flags: ['agent_in_session'],
      require_route: 'loopback',
    });
    const boundCfg = { coreUrl: baseUrl, token: boundGrant.token! };
    const boundList = await callRelayV2McpTool(boundCfg, 'session_list', {});
    expect((boundList.structuredContent!.sessions as Array<{ session_id: string }>).map((x) => x.session_id)).toEqual([sid1]);
    const crossStatus = await callRelayV2McpTool(boundCfg, 'session_status', { session_id: sid2 });
    expect(crossStatus.ok).toBe(false);
    expect(crossStatus.structuredContent?.code).toBe('session_not_found');
    const crossStart = await callRelayV2McpTool(boundCfg, 'session_start', { harness: 'mock', prompt: 'escape', idempotency_key: 'k_esc' });
    expect(crossStart.ok).toBe(false);
    expect(crossStart.structuredContent?.code).toBe('forbidden');

    // Bob cannot read Alice's session
    const bobRead = await callRelayV2McpTool(bobCfg, 'session_status', { session_id: sid1 });
    expect(bobRead.ok).toBe(false);
    expect(bobRead.structuredContent?.code).toBe('session_not_found');

    // Steering while awaiting_approval returns AGENT_OPERATOR_v1 relay_session_awaiting_approval
    const blockedSteer = await callRelayV2McpTool(agentCfg, 'session_steer', {
      session_id: sid1,
      text: 'do something else',
      idempotency_key: 'idem_steer_blocked',
    });
    expect(blockedSteer.ok).toBe(false);
    expect(blockedSteer.structuredContent?.code).toBe('relay_session_awaiting_approval');
    expect((blockedSteer.structuredContent?.fix as { next?: string })?.next).toBe('ask_user');

    // Agent controller WITHOUT session:approve scope gets forbidden
    const agentApprove = await callRelayV2McpTool(agentCfg, 'session_approve', {
      session_id: sid1,
      approval_id: pending[0]!.approval_id,
      decision: 'approve',
      expected_canonical_sha256: pending[0]!.canonical_action_sha256,
      idempotency_key: 'idem_agent_apr',
    });
    expect(agentApprove.ok).toBe(false);
    expect(agentApprove.structuredContent?.code).toBe('forbidden');

    // Wrong canonical_action_sha256 is refused
    const badHashApprove = await callRelayV2McpTool(humanCfg, 'session_approve', {
      session_id: sid1,
      approval_id: pending[0]!.approval_id,
      decision: 'approve',
      expected_canonical_sha256: '0'.repeat(64),
      idempotency_key: 'idem_bad_hash',
    });
    expect(badHashApprove.ok).toBe(false);
    expect(badHashApprove.structuredContent?.code).toBe('canonical_action_sha256_mismatch');

    // Human approver with matching hash succeeds and resolves approval -> idle
    const okApprove = await callRelayV2McpTool(humanCfg, 'session_approve', {
      session_id: sid1,
      approval_id: pending[0]!.approval_id,
      decision: 'approve',
      expected_canonical_sha256: pending[0]!.canonical_action_sha256,
      idempotency_key: 'idem_human_apr',
    });
    expect(okApprove.ok).toBe(true);
    expect(okApprove.structuredContent?.decision).toBe('approved');
    expect(okApprove.structuredContent?.effective_status).toBe('idle');

    // Stale expected_epoch returns AGENT_OPERATOR_v1 relay_epoch_mismatch
    const badEpoch = await callRelayV2McpTool(agentCfg, 'session_steer', {
      session_id: sid1,
      text: 'stale epoch',
      expected_epoch: 99,
      idempotency_key: 'idem_bad_epoch',
    });
    expect(badEpoch.ok).toBe(false);
    expect(badEpoch.structuredContent?.code).toBe('relay_epoch_mismatch');

    // Strict steer_now on idle returns AGENT_OPERATOR_v1 relay_turn_already_ended
    const endedSteer = await callRelayV2McpTool(agentCfg, 'session_steer', {
      session_id: sid1,
      text: 'too late',
      mode: 'steer_now',
      idempotency_key: 'idem_ended',
    });
    expect(endedSteer.ok).toBe(false);
    expect(endedSteer.structuredContent?.code).toBe('relay_turn_already_ended');

    // Secret in steer text is blocked with relay_secret_blocked and zero write
    const secretSteer = await callRelayV2McpTool(agentCfg, 'session_steer', {
      session_id: sid1,
      text: 'use gbrain_rs_' + 'a'.repeat(64),
      idempotency_key: 'idem_secret_steer',
    });
    expect(secretSteer.ok).toBe(false);
    expect(secretSteer.structuredContent?.code).toBe('relay_secret_blocked');

    // Verified artifact read + outbound rescan
    storeVerifiedArtifactInStore(store, {
      session_id: sid1,
      artifact_ref: 'art_diff_1',
      kind: 'diff',
      parts: ['diff --git a/src/app.ts b/src/app.ts\n+const x = 1;\n'],
    });
    const artRes = await callRelayV2McpTool(agentCfg, 'session_artifact', {
      session_id: sid1,
      artifact_ref: 'art_diff_1',
      part: 1,
    });
    expect(artRes.ok).toBe(true);
    expect(String(artRes.structuredContent?.content)).toContain('+const x = 1;');
  });

  test('reconstructs synthetic message.in_progress with item_id upsert in compact view and replaces on message.complete', async () => {
    const dir = makeTempDir('relay-v2-compact-');
    const { store } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const openDriver = new MockDriver({
      scenario: { deltaChunks: () => [], leaveTurnOpen: true },
    });
    const bridge = await createLocalDriverBridge({ store, driver: openDriver, notifySession: (sid) => pubsub.notifySession(sid) });
    cleanupFns.push(() => bridge.close());
    const srv = startTestServer(store, { pubsub, driverBridges: new Map([[bridge.target_id, bridge]]) });
    const issued = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
    const cfg = { coreUrl: srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, ''), token: issued.token! };

    const started = await callRelayV2McpTool(cfg, 'session_start', { harness: 'mock', prompt: 'stream', idempotency_key: 'idem_c1' });
    const sid = String(started.structuredContent!.session_id);
    // Commit sanitized in-progress deltas directly (modeling chunks already past the 16 KiB hold-back window)
    const nowTs = new Date().toISOString();
    store.appendEvents(sid, 1, [
      { event_id: 'ev_open_1', ts: nowTs, kind: 'message.delta', turn_id: 'turn_1', item_id: 'item_1', payload_json: JSON.stringify({ delta: 'Hello ' }) },
      { event_id: 'ev_open_2', ts: nowTs, kind: 'message.delta', turn_id: 'turn_1', item_id: 'item_1', payload_json: JSON.stringify({ delta: 'streaming ' }) },
      { event_id: 'ev_open_3', ts: nowTs, kind: 'message.delta', turn_id: 'turn_1', item_id: 'item_1', payload_json: JSON.stringify({ delta: 'world' }) },
    ]);

    const tail1 = await callRelayV2McpTool(cfg, 'session_tail', { session_id: sid, after_seq: 0, view: 'compact' });
    const evs1 = tail1.structuredContent!.events as Array<{ kind: string; item_id: string | null; synthetic?: boolean; upsert?: boolean; payload: { text?: string } }>;
    expect(evs1.some((e) => e.kind === 'message.delta')).toBe(false);
    const inProg = evs1.find((e) => e.kind === 'message.in_progress');
    expect(inProg).toBeDefined();
    expect(inProg!.synthetic).toBe(true);
    expect(inProg!.upsert).toBe(true);
    expect(inProg!.item_id).toBe('item_1');
    expect(inProg!.payload.text).toBe('Hello streaming world');
    const nextAfter = Number(tail1.structuredContent!.next_after_seq);
    expect(nextAfter).toBeGreaterThanOrEqual(4);

    // Append message.complete for item_1 -> subsequent compact tail emits message.complete, no message.in_progress
    store.appendEvents(sid, 1, [
      {
        event_id: 'ev_final_item_1',
        ts: new Date().toISOString(),
        kind: 'message.complete',
        turn_id: 'turn_1',
        item_id: 'item_1',
        payload_json: JSON.stringify({ text: 'Hello streaming world!', item_id: 'item_1', turn_id: 'turn_1' }),
      },
    ]);
    const tail2 = await callRelayV2McpTool(cfg, 'session_tail', { session_id: sid, after_seq: nextAfter, view: 'compact' });
    const evs2 = tail2.structuredContent!.events as Array<{ kind: string; item_id: string | null }>;
    expect(evs2.map((e) => e.kind)).toEqual(['message.complete']);
    expect(evs2[0]!.item_id).toBe('item_1');
  });
});

describe('Dedicated SSE + Long-Poll Endpoint, Live Revocation & Secret Redaction', () => {
  test('honors Last-Event-ID > after_seq, Ed25519 empty-body GET, long-poll wake, maxSsePerGrant, cross-process revocation, and outbound secret redaction', async () => {
    const dir = makeTempDir('relay-v2-sse-');
    const { store, dbPath } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const bridge = await createLocalDriverBridge({ store, driver: new MockDriver(), notifySession: (sid) => pubsub.notifySession(sid) });
    cleanupFns.push(() => bridge.close());
    const srv = startTestServer(store, {
      pubsub,
      driverBridges: new Map([[bridge.target_id, bridge]]),
      sseLimits: { maxSsePerGrant: 2, keepaliveMs: 250, dataVersionPollMs: 40 },
    });

    const grantBoth = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      authMode: 'both',
      scopes: ['session:read', 'session:control'],
      require_route: 'loopback',
    });
    const grantSecond = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      role: 'controller',
      scopes: ['session:read', 'session:control'],
      require_route: 'loopback',
    });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const started = await callRelayV2McpTool({ coreUrl: baseUrl, token: grantBoth.token! }, 'session_start', {
      harness: 'mock',
      prompt: 'sse-test',
      idempotency_key: 'idem_sse_1',
    });
    const sid = String(started.structuredContent!.session_id);
    const eventsBase = baseUrl + '/relay/v2/sessions/' + sid + '/events';

    // Origin on SSE returns mandatory 403
    const badOrigin = await fetch(eventsBase, { headers: { authorization: 'Bearer ' + grantBoth.token!, origin: 'https://evil.example' } });
    expect(badOrigin.status).toBe(403);

    // Ed25519 empty-body GET auth works without Content-Length
    const edHeaders = signRelayV2Ed25519Request({
      audience: baseUrl,
      method: 'GET',
      rawPathWithQuery: '/relay/v2/sessions/' + sid + '/events?after_seq=1',
      grantId: grantBoth.grant.grant_id,
      privateKeyPem: grantBoth.ed25519_private_key_pem!,
      nonce: randomBytes(16).toString('hex'),
      body: '',
    });
    expect(edHeaders['x-gbrain-body-sha256']).toBe(RELAY_V2_EMPTY_SHA256);
    // Last-Event-ID=2 takes strict precedence over ?after_seq=1
    const sseRes = await readSseEvents(eventsBase + '?after_seq=1', { ...edHeaders, 'last-event-id': '2' }, 2);
    expect(sseRes.status).toBe(200);
    expect(sseRes.events.length).toBeGreaterThanOrEqual(2);
    expect(Number(sseRes.events[0]!.id)).toBe(3);

    // Long-poll ?mode=poll&wait_ms=1500 wakes promptly when a new event is appended
    const lastSeq = store.getSession(sid)!.last_seq;
    setTimeout(() => {
      store.appendEvents(sid, 1, [{
        event_id: 'ev_poll_wake',
        ts: new Date().toISOString(),
        kind: 'notice',
        payload_json: JSON.stringify({ message: 'woke-up' }),
      }]);
      pubsub.notifySession(sid);
    }, 60);
    const pollRes = await fetch(eventsBase + '?mode=poll&after_seq=' + lastSeq + '&wait_ms=1500', {
      headers: { authorization: 'Bearer ' + grantBoth.token!, accept: 'application/json' },
    });
    expect(pollRes.status).toBe(200);
    const pollJson = (await pollRes.json()) as { events: Array<{ event_id: string }> };
    expect(pollJson.events.map((e) => e.event_id)).toEqual(['ev_poll_wake']);

    // Outbound secret redaction over SSE: even if a raw secret row existed in SQLite, SSE emits redacted=true, payload=null
    const rawLeak = 'gbrain_rs_' + 'f'.repeat(64);
    const nextSeq = store.getSession(sid)!.last_seq + 1;
    store.db.prepare(
      "INSERT INTO relay_v2_session_events (session_id, seq, event_id, payload_sha256, lease_epoch, ts, kind, redacted, payload_json, bytes) VALUES (?, ?, 'ev_injected_secret', ?, 1, ?, 'notice', 0, ?, 96)",
    ).run(sid, nextSeq, createHash('sha256').update(rawLeak).digest('hex'), new Date().toISOString(), JSON.stringify({ secret: rawLeak }));
    store.db.prepare('UPDATE relay_v2_sessions SET last_seq = ? WHERE session_id = ?').run(nextSeq, sid);
    const redRes = await readSseEvents(eventsBase + '?after_seq=' + (nextSeq - 1), { authorization: 'Bearer ' + grantBoth.token! }, 1);
    expect(redRes.events.length).toBe(1);
    expect(redRes.events[0]!.data).not.toContain(rawLeak);
    expect(JSON.parse(redRes.events[0]!.data).redacted).toBe(true);
    expect(JSON.parse(redRes.events[0]!.data).payload).toBeNull();

    // maxSsePerGrant (2): third concurrent stream gets 429
    const c1 = new AbortController();
    const c2 = new AbortController();
    const r1 = await fetch(eventsBase + '?after_seq=' + nextSeq, { headers: { authorization: 'Bearer ' + grantSecond.token!, accept: 'text/event-stream' }, signal: c1.signal });
    const r2 = await fetch(eventsBase + '?after_seq=' + nextSeq, { headers: { authorization: 'Bearer ' + grantSecond.token!, accept: 'text/event-stream' }, signal: c2.signal });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const r3 = await fetch(eventsBase + '?after_seq=' + nextSeq, { headers: { authorization: 'Bearer ' + grantSecond.token!, accept: 'text/event-stream' } });
    expect(r3.status).toBe(429);

    // Cross-process PRAGMA data_version live revocation: revoke grantSecond from a SEPARATE SQLite connection
    // Controller revoke closes SSE with event: revoked WITHOUT stopping sessions owned by other grants!
    const revEventPromise = (async () => {
      const reader = r1.body!.getReader();
      const dec = new TextDecoder();
      let acc = '';
      const start = Date.now();
      while (Date.now() - start < 3_000) {
        const { value, done } = await reader.read();
        if (value) acc += dec.decode(value, { stream: true });
        if (acc.includes('event: revoked') || done) break;
      }
      return acc;
    })();
    const extStore = openRelayV2Store({ dbPath });
    try {
      extStore.revokeGrant(grantSecond.grant.grant_id, { stopSessions: false });
    } finally {
      extStore.close();
    }
    const revChunk = await revEventPromise;
    expect(revChunk).toContain('event: revoked');
    c1.abort();
    c2.abort();
    // Session owned by grantBoth was NOT stopped by revoking grantSecond
    expect(store.getSession(sid)!.status).toBe('idle');

    // Canary admission refusal when requireCanary=true without matching receipt, then pass once recorded
    expect(() => startRelayV2Server({ store, hostname: '127.0.0.1', port: 0, requireCanary: true })).toThrow(/canary receipt required/i);
    const relSha = computeRelayV2ReleaseSha();
    const cfgHash = computeRelayV2ConfigHash({ host: '127.0.0.1', port: 0 });
    store.recordCanaryRun({
      release_sha: relSha,
      driver_digests: {},
      trust_mode: 'loopback',
      config_hash: cfgHash,
      passed: true,
      owner_brain_reads: 0,
      cross_profile_leaks: 0,
      sentinel_bytes_leaked: 0,
      checks: [{ name: 'test', passed: true }],
      recorded_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 3600_000).toISOString(),
    });
    const admitted = startTestServer(store, { requireCanary: true, releaseSha: relSha });
    expect(admitted.port).toBeGreaterThan(0);
  });
});

describe('--surface both coexistence, pre-auth 32 KiB v1 cap, WAL isolation & statement finalization', () => {
  test('coexists on one host/port with zero auth/state leak, preserves 32 KiB v1 cap, and keeps v1 relay_send p99 unaffected under 8 concurrent SSE streams', async () => {
    const dir = makeTempDir('relay-both-');
    const v1Store = openRelayStore({ dbPath: join(dir, 'relay.sqlite') });
    cleanupFns.push(() => v1Store.close());
    const { store: v2Store } = makeStore(dir, 'relay-v2.sqlite');
    const pubsub = new RelayV2PubSub();
    const bridge = await createLocalDriverBridge({ store: v2Store, driver: new MockDriver(), notifySession: (sid) => pubsub.notifySession(sid) });
    cleanupFns.push(() => bridge.close());

    // Refuses empty hostname on --surface both
    const v1Handler = new RelayMcpHandler({ store: v1Store, hostname: '127.0.0.1', port: 0 }, '127.0.0.1');
    const v2Handler = new RelayV2HttpHandler({
      store: v2Store,
      hostname: '127.0.0.1',
      port: 0,
      pubsub,
      driverBridges: new Map([[bridge.target_id, bridge]]),
      sseLimits: { maxSsePerGrant: 16, keepaliveMs: 20_000, dataVersionPollMs: 100 },
    });
    expect(() => startCombinedRelayServer({
      hostname: '',
      port: 0,
      v1: { handle: (r, p) => v1Handler.handle(r, p), setPort: (p) => { v1Handler.port = p; }, shutdown: () => v1Handler.shutdown(), maxBodyBytes: RELAY_MAX_BODY_BYTES, endpointPath: RELAY_ENDPOINT_PATH },
      v2: v2Handler,
    })).toThrow(/explicit --host/i);

    const combined = startCombinedRelayServer({
      hostname: '127.0.0.1',
      port: 0,
      v1: {
        handle: (r, p) => v1Handler.handle(r, p),
        setPort: (p) => { v1Handler.port = p; },
        shutdown: () => v1Handler.shutdown(),
        maxBodyBytes: RELAY_MAX_BODY_BYTES,
        endpointPath: RELAY_ENDPOINT_PATH,
      },
      v2: v2Handler,
    });
    cleanupFns.push(() => combined.stop());
    expect(v1Handler.port).toBe(combined.port);

    // Mint disjoint v1 (gbrain_rl_) and v2 (gbrain_rs_) tokens
    const v1Tok = v1Store.mintToken({ device_id: 'dev-a', child_id: 'child-a', role: 'kid_agent' });
    const v2Grant = issueRelayV2Grant(v2Store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });

    // Cross-surface tokens get 401 on the opposite surface
    const v1OnV2 = await postMcp(combined.v2McpUrl, { jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} }, { authorization: 'Bearer ' + v1Tok.token });
    expect(v1OnV2.status).toBe(401);
    const v2OnV1 = await postMcp(combined.v1Url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: 'Bearer ' + v2Grant.token! });
    expect(v2OnV1.status).toBe(401);

    // Strict 32768-byte pre-auth cap enforced on /relay/mcp BEFORE auth/body read
    const bigBody = 'x'.repeat(RELAY_MAX_BODY_BYTES + 128);
    const v1Oversize = await fetch(combined.v1Url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'content-length': String(bigBody.length) },
      body: bigBody,
    });
    expect(v1Oversize.status).toBe(413);

    // Both surfaces succeed concurrently on the same port
    const v1Ping = await postMcp(combined.v1Url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { authorization: 'Bearer ' + v1Tok.token });
    expect(v1Ping.status).toBe(200);
    const v2Start = await callRelayV2McpTool({ coreUrl: 'http://127.0.0.1:' + combined.port, token: v2Grant.token! }, 'session_start', {
      harness: 'mock',
      prompt: 'load-test',
      idempotency_key: 'req-l1',
    });
    expect(v2Start.ok).toBe(true);
    const sid = String(v2Start.structuredContent!.session_id);

    // 8 concurrent SSE streams + rapid v2 WAL writes while timing v1 relay_send calls
    const sseControllers: AbortController[] = [];
    const sseUrl = 'http://127.0.0.1:' + combined.port + '/relay/v2/sessions/' + sid + '/events?after_seq=0';
    for (let i = 0; i < 8; i++) {
      const ac = new AbortController();
      sseControllers.push(ac);
      const r = await fetch(sseUrl, { headers: { authorization: 'Bearer ' + v2Grant.token!, accept: 'text/event-stream' }, signal: ac.signal });
      expect(r.status).toBe(200);
    }
    const v2Writer = (async () => {
      for (let i = 0; i < 40; i++) {
        v2Store.appendEvents(sid, 1, [{
          event_id: 'load_ev_' + i,
          ts: new Date().toISOString(),
          kind: 'notice',
          payload_json: JSON.stringify({ step: i }),
        }]);
        pubsub.notifySession(sid);
      }
    })();
    const v1Latencies: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t0 = performance.now();
      const r = await postMcp(
        combined.v1Url,
        {
          jsonrpc: '2.0',
          id: i + 10,
          method: 'tools/call',
          params: {
            name: 'relay_send',
            arguments: {
              intent: 'ask_dad',
              payload: { kind: 'more_time', minutes: 10 },
              idempotency_key: 'v1_load_' + i,
            },
          },
        },
        { authorization: 'Bearer ' + v1Tok.token },
      );
      v1Latencies.push(performance.now() - t0);
      expect(r.status).toBe(200);
    }
    await v2Writer;
    for (const ac of sseControllers) ac.abort();
    v1Latencies.sort((a, b) => a - b);
    const p99 = v1Latencies[Math.min(v1Latencies.length - 1, Math.floor(v1Latencies.length * 0.99))]!;
    expect(p99).toBeLessThan(500);
  });

  test('finalizes prepared statements synchronously under open/write/close stress (zero WAL SIGBUS)', async () => {
    const dir = makeTempDir('relay-v2-stress-');
    let completedCycles = 0;
    for (let i = 0; i < 15; i++) {
      const dbPath = join(dir, 'stress-' + i + '.sqlite');
      const s = openRelayV2Store({ dbPath });
      const bridge = await createLocalDriverBridge({ store: s, driver: new MockDriver() });
      const g = issueRelayV2Grant(s, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
      const srv = startRelayV2Server({ store: s, hostname: '127.0.0.1', port: 0, driverBridges: new Map([[bridge.target_id, bridge]]) });
      const cfg = { coreUrl: 'http://127.0.0.1:' + srv.port, token: g.token! };
      const started = await callRelayV2McpTool(cfg, 'session_start', { harness: 'mock', prompt: 'stress-' + i, idempotency_key: 'idem_' + i });
      const sid = String(started.structuredContent!.session_id);
      createSessionApproval(s, {
        session_id: sid,
        lease_epoch: 1,
        worker_incarnation_id: 'inc_stress',
        native_request_id: 'req_' + i,
        action_kind: 'file_change',
        action: { path_rel: 'src/index.ts', op: 'modify', diff_sha256: 'a'.repeat(64) },
      });
      await callRelayV2McpTool(cfg, 'session_list', { limit: 10 });
      await callRelayV2McpTool(cfg, 'session_status', { session_id: sid });
      await callRelayV2McpTool(cfg, 'session_tail', { session_id: sid, view: 'compact' });
      await callRelayV2McpTool(cfg, 'session_stop', { session_id: sid, idempotency_key: 'stop_' + i });
      await srv.stop();
      await bridge.close();
      s.close();
      completedCycles += 1;
    }
    expect(completedCycles).toBe(15);
  });

  test('client SSE helper streams events and stops cleanly on terminal session.state', async () => {
    const dir = makeTempDir('relay-v2-client-');
    const { store } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const bridge = await createLocalDriverBridge({ store, driver: new MockDriver(), notifySession: (sid) => pubsub.notifySession(sid) });
    cleanupFns.push(() => bridge.close());
    const srv = startTestServer(store, { pubsub, driverBridges: new Map([[bridge.target_id, bridge]]) });
    const g = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
    const tokenFile = join(dir, 'op.token');
    writeFileSync(tokenFile, g.token! + '\n', { mode: 0o600 });
    chmodSync(tokenFile, 0o600);

    const cfg = { coreUrl: 'http://127.0.0.1:' + srv.port, token: g.token! };
    const started = await callRelayV2McpTool(cfg, 'session_start', { harness: 'mock', prompt: 'client-stream', idempotency_key: 'idem_cli_1' });
    const sid = String(started.structuredContent!.session_id);
    await callRelayV2McpTool(cfg, 'session_stop', { session_id: sid, idempotency_key: 'idem_cli_stop' });

    const seen: string[] = [];
    await streamRelayV2SessionEvents(cfg, sid, {
      afterSeq: 0,
      view: 'compact',
      onEvent: (ev) => {
        seen.push(ev.event ?? '');
        if (ev.event === 'session.state' && ev.data.includes('"cancelled"')) return false;
      },
    });
    expect(seen).toContain('message.complete');
    expect(seen).toContain('session.state');
  });
});

describe('Handoff, tree stop cascade, SSE compact interrupt flush, pagination, taint auto-deny & CLI E2E', () => {
  test('handles planned handoff, lid-closed unverified fork, tree stop cascade, cursor pagination, and SSE compact interrupted flush', async () => {
    const dir = makeTempDir('relay-v2-extra-');
    const { store } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const bridgeA = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ capabilities: { can_enforce_approvals: true } }),
      target_id: 'target-a',
      isolation_level: 'os_isolated',
      trust_tier: 'sandboxed',
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    const bridgeB = await createLocalDriverBridge({
      store,
      driver: new MockDriver({ capabilities: { can_enforce_approvals: true } }),
      target_id: 'target-b',
      isolation_level: 'os_isolated',
      trust_tier: 'sandboxed',
      notifySession: (sid) => pubsub.notifySession(sid),
    });
    cleanupFns.push(() => bridgeA.close());
    cleanupFns.push(() => bridgeB.close());
    const srv = startTestServer(store, {
      pubsub,
      driverBridges: new Map([[bridgeA.target_id, bridgeA], [bridgeB.target_id, bridgeB]]),
    });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const admin = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
    const cfg = { coreUrl: baseUrl, token: admin.token! };

    // 1. Start parent + child session and verify tree: true stop cascade & bound grant revocation
    const parentRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock', target_id: 'target-a', prompt: 'parent', mcp_passthrough_profile: 'readonly-relay', idempotency_key: 'idem_p1',
    });
    const parentId = String(parentRes.structuredContent!.session_id);
    const childRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock', target_id: 'target-a', parent_session_id: parentId, prompt: 'child', idempotency_key: 'idem_c1',
    });
    const childId = String(childRes.structuredContent!.session_id);
    const thirdRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock', target_id: 'target-a', prompt: 'third', idempotency_key: 'idem_t3',
    });
    const thirdId = String(thirdRes.structuredContent!.session_id);

    // Cursor pagination across 3 sessions with limit=2
    const page1 = await callRelayV2McpTool(cfg, 'session_list', { limit: 2 });
    const p1Sessions = page1.structuredContent!.sessions as Array<{ session_id: string }>;
    expect(p1Sessions.length).toBe(2);
    expect(typeof page1.structuredContent!.next_cursor).toBe('string');
    const page2 = await callRelayV2McpTool(cfg, 'session_list', { limit: 2, cursor: String(page1.structuredContent!.next_cursor) });
    const p2Sessions = page2.structuredContent!.sessions as Array<{ session_id: string }>;
    expect(p2Sessions.length).toBe(1);
    expect(new Set([...p1Sessions.map((s) => s.session_id), ...p2Sessions.map((s) => s.session_id)]).size).toBe(3);

    // Stop tree cascades to child and revokes parent's injected bound_session_id observer grant
    const treeStop = await callRelayV2McpTool(cfg, 'session_stop', {
      session_id: parentId, mode: 'stop_session', tree: true, idempotency_key: 'idem_tree_stop',
    });
    expect(treeStop.ok).toBe(true);
    expect(treeStop.structuredContent!.stopped_session_ids).toContain(parentId);
    expect(treeStop.structuredContent!.stopped_session_ids).toContain(childId);
    expect((treeStop.structuredContent!.revoked_bound_grant_ids as string[]).length).toBe(1);
    expect(store.getSession(childId)!.status).toBe('cancelled');

    // 2. Planned handoff from target-a -> target-b transitions idle -> handing_off
    const plannedHo = await callRelayV2McpTool(cfg, 'session_handoff', {
      session_id: thirdId, destination_target_id: 'target-b', expected_epoch: 1, strategy: 'patch_bundle', idempotency_key: 'idem_ho_1',
    });
    expect(plannedHo.ok).toBe(true);
    expect(plannedHo.structuredContent!.kind).toBe('planned');
    expect(plannedHo.structuredContent!.status).toBe('handing_off');

    // 3. Lid-closed unverified fork from reconciling + expired lease creates linked successor fork
    const forkSrcRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock', target_id: 'target-a', prompt: 'laptop work', idempotency_key: 'idem_fork_src',
    });
    const forkSrcId = String(forkSrcRes.structuredContent!.session_id);
    store.prepareStatement("UPDATE relay_v2_sessions SET status = 'reconciling', lease_expires_at = ? WHERE session_id = ?")
      .run(new Date(Date.now() - 60_000).toISOString(), forkSrcId);
    const forkHo = await callRelayV2McpTool(cfg, 'session_handoff', {
      session_id: forkSrcId,
      destination_target_id: 'target-b',
      strategy: 'transcript_only',
      allow_unverified_fork: true,
      expected_epoch: 1,
      idempotency_key: 'idem_fork_ho',
    });
    expect(forkHo.ok).toBe(true);
    expect(forkHo.structuredContent!.kind).toBe('unverified_fork');
    const forked = forkHo.structuredContent!.forked_session as { session_id: string; forked_from_session_id: string; source_quiescence: string };
    expect(forked.forked_from_session_id).toBe(forkSrcId);
    expect(forked.source_quiescence).toBe('unverified_timeout');
    expect(store.getSession(forkSrcId)!.status).toBe('cancelled');

    // 4. SSE ?view=compact emits synthetic message.in_progress with id < terminal error seq when turn errors before message.complete
    const errSessRes = await callRelayV2McpTool(cfg, 'session_start', {
      harness: 'mock', target_id: 'target-a', prompt: 'will-error', idempotency_key: 'idem_err_sse',
    });
    const errSid = String(errSessRes.structuredContent!.session_id);
    const baseSeq = store.getSession(errSid)!.last_seq;
    store.appendEvents(errSid, 1, [
      { event_id: 'ev_d1', ts: new Date().toISOString(), kind: 'message.delta', turn_id: 't_err', item_id: 'it_err', payload_json: JSON.stringify({ delta: 'partial ' }) },
      { event_id: 'ev_d2', ts: new Date().toISOString(), kind: 'message.delta', turn_id: 't_err', item_id: 'it_err', payload_json: JSON.stringify({ delta: 'answer' }) },
      { event_id: 'ev_term_err', ts: new Date().toISOString(), kind: 'error', turn_id: 't_err', payload_json: JSON.stringify({ message: 'turn_failed' }) },
    ]);
    const compactSse = await readSseEvents(
      baseUrl + '/relay/v2/sessions/' + errSid + '/events?after_seq=' + baseSeq + '&view=compact',
      { authorization: 'Bearer ' + admin.token! },
      2,
    );
    expect(compactSse.events.length).toBe(2);
    expect(compactSse.events[0]!.event).toBe('message.in_progress');
    expect(compactSse.events[1]!.event).toBe('error');
    expect(Number(compactSse.events[0]!.id)).toBeLessThan(Number(compactSse.events[1]!.id));
    expect(JSON.parse(compactSse.events[0]!.data).payload.text).toBe('partial answer');
  });

  test('runs gbrain relay session and gbrain relay attach CLI end-to-end against live v2 server', async () => {
    const dir = makeTempDir('relay-v2-cli-e2e-');
    const { store } = makeStore(dir);
    const pubsub = new RelayV2PubSub();
    const bridge = await createLocalDriverBridge({ store, driver: new MockDriver(), notifySession: (sid) => pubsub.notifySession(sid) });
    cleanupFns.push(() => bridge.close());
    const srv = startTestServer(store, { pubsub, driverBridges: new Map([[bridge.target_id, bridge]]) });
    const baseUrl = srv.mcpUrl.replace(/\/relay\/v2\/mcp$/, '');
    const admin = issueRelayV2Grant(store, { principal_id: 'alice-example', role: 'admin', require_route: 'loopback' });
    const tokFile = join(dir, 'op.token');
    writeFileSync(tokFile, admin.token! + '\n', { mode: 0o600 });
    chmodSync(tokFile, 0o600);

    const runCli = async (args: string[]) => {
      const proc = Bun.spawn([process.execPath, '--no-env-file', 'src/cli.ts', ...args], {
        cwd: process.cwd(),
        env: { ...process.env, GBRAIN_HOME: dir, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, stdout, stderr };
    };

    const started = await runCli([
      'relay', 'session', 'start',
      '--core', baseUrl, '--token-file', tokFile,
      '--harness', 'mock', '--prompt', 'cli-e2e-check', '--json',
    ]);
    expect(started.exitCode).toBe(0);
    const startJson = JSON.parse(started.stdout) as { session_id: string };
    expect(startJson.session_id).toStartWith('sess_');

    const listed = await runCli(['relay', 'session', 'list', '--core', baseUrl, '--token-file', tokFile, '--json']);
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout).sessions.length).toBe(1);

    const stopped = await runCli(['relay', 'session', 'stop', startJson.session_id, '--core', baseUrl, '--token-file', tokFile, '--json']);
    expect(stopped.exitCode).toBe(0);

    const attached = await runCli([
      'relay', 'attach', startJson.session_id,
      '--core', baseUrl, '--token-file', tokFile,
      '--view', 'compact', '--until-terminal', '--json',
    ]);
    expect(attached.exitCode).toBe(0);
    expect(attached.stdout).toContain('message.complete');
    expect(attached.stdout).toContain('cancelled');
  });
});

