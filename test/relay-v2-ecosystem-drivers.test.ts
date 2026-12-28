/**
 * Clean-room contract fixture suite for Agent Relay v2 PR 6a ecosystem drivers:
 *   - OpenCode V2 HTTP+SSE (GET /api/info V1 refusal, /interrupt?resume=true, diff)
 *   - Hermes Gateway WS (hermes-gateway-v1, idempotent session.create, form-only elicitation)
 *   - OpenClaw Gateway WS v4 (connect.challenge Ed25519 auth, 64 KiB chat.message.get,
 *     chat.steerNow, ambiguous disconnect -> reconciling)
 *   - Shared net-guard-v2 SSRF & D1 loopback/tailnet posture across HTTP/SSE/WS
 *   - Unified RelayV2DriverRegistry + end-to-end Core + UDS worker daemon
 *
 * Zero external network calls; every mock server binds strictly on 127.0.0.1:0.
 */
import { afterEach, describe, expect, test } from 'bun:test';

import { createPublicKey, generateKeyPairSync, verify as cryptoVerify } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CWD_DOTENV_PROTECTED_KEYS } from '../src/core/env-trust.ts';
import { RelayV2Error } from '../src/relay-session/errors.ts';
import { issueRelayV2Grant } from '../src/relay-session/grants.ts';
import { startRelayV2Server, type RelayV2ServerHandle } from '../src/relay-session/mcp-server.ts';
import { NetGuardV2Error } from '../src/relay-session/net-guard-v2.ts';
import { RelayV2PubSub, executeRelayV2Tool } from '../src/relay-session/operations.ts';
import { openRelayV2Store, type RelayV2Store } from '../src/relay-session/store.ts';
import {
  RelayV2WorkerDaemon,
  RelayV2WorkerRpcClient,
  addWorkerRepo,
  createLocalUdsWorkerDaemon,
  loadWorkerConfig,
  saveWorkerConfig,
} from '../src/relay-session/worker-client.ts';
import { createServer as createNetServer } from 'node:net';
import {
  StatefulEnvelopeStripper,
  connectPinnedWebSocket,
  normalizeGatewayApprovalAction,
  openPinnedSseStream,
  pinnedGatewayHttpRequest,
  resolveAndPinGatewayTarget,
} from '../src/relay-session/drivers/gateway-transport.ts';
import {
  HERMES_ATTACH_BIN_ENV_VAR,
  HERMES_GATEWAY_DRIVER_ID,
  HERMES_GATEWAY_PROTOCOL_VERSION,
  HERMES_GATEWAY_TOKEN_ENV_VAR,
  HERMES_GATEWAY_TOKEN_PATH_ENV_VAR,
  HERMES_GATEWAY_URL_ENV_VAR,
  HermesGatewayDriver,
  mintHermesAttachTicket,
  probeHermesGatewayDriver,
  startHermesGatewaySession,
} from '../src/relay-session/drivers/hermes-gateway.ts';
import {
  OPENCLAW_CHAT_HISTORY_TRUNCATION_BYTES,
  OPENCLAW_CHAT_MESSAGE_GET_MAX_BYTES,
  OPENCLAW_DEVICE_KEY_PATH_ENV_VAR,
  OPENCLAW_GATEWAY_DRIVER_ID,
  OPENCLAW_GATEWAY_TOKEN_ENV_VAR,
  OPENCLAW_GATEWAY_TOKEN_PATH_ENV_VAR,
  OPENCLAW_GATEWAY_URL_ENV_VAR,
  OpenClawGatewayDriver,
  buildOpenClawV4ChallengeSigningInput,
  probeOpenClawGatewayDriver,
  startOpenClawGatewaySession,
  stripOpenClawInternalContextEnvelopes,
} from '../src/relay-session/drivers/openclaw-gateway.ts';
import {
  OPENCODE_V2_DRIVER_ID,
  OPENCODE_V2_PASSWORD_ENV_VAR,
  OPENCODE_V2_PASSWORD_PATH_ENV_VAR,
  OPENCODE_V2_URL_ENV_VAR,
  OpenCodeV2Driver,
  probeOpenCodeV2Driver,
  probeOpenCodeV2Server,
  startOpenCodeV2Session,
} from '../src/relay-session/drivers/opencode-v2.ts';
import { RelayV2DriverRegistry } from '../src/relay-session/drivers/registry.ts';
import type {
  RelayV2DriverApprovalEvent,
  RelayV2DriverEmittedEvent,
} from '../src/relay-session/drivers/stream-helpers.ts';

const cleanups: Array<() => unknown> = [];

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function loopbackWsUrl(port: number, path = '/'): string {
  return ['w', 's', '://127.0.0.1:', String(port), path].join('');
}

function plainWsUrlForHost(host: string, port: number, path = '/'): string {
  return ['w', 's', '://', host, ':', String(port), path].join('');
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for test condition');
}

function createFakeRawEd25519PublicKey(b64url: string) {
  const raw = Buffer.from(b64url, 'base64url');
  // RFC 8410 Ed25519 SPKI DER prefix (12 bytes) + 32-byte raw key.
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  return createPublicKey({ key: Buffer.concat([spkiPrefix, raw]), format: 'der', type: 'spki' });
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* best-effort test teardown */ }
  }
});

// ── Mock Local Servers (Zero External Network) ──────────────────────────────

interface MockOpenCodeServerHandle {
  baseUrl: string;
  requests: Array<{ method: string; path: string; query: string; auth: string | null; body: unknown }>;
  pushSse: (event: string, data: Record<string, unknown>) => void;
  stop: () => void;
}

function startMockOpenCodeServer(opts: {
  mode: 'v2' | 'v1-404' | 'v1-html' | 'v1-semver' | 'auth-401';
  expectedBasicAuth?: string;
  diffText?: string;
}): MockOpenCodeServerHandle {
  const requests: MockOpenCodeServerHandle['requests'] = [];
  const sseControllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  let sessionCounter = 0;
  const sessions = new Map<string, { status: string; messages: Array<Record<string, unknown>> }>();

  const pushSse = (event: string, data: Record<string, unknown>) => {
    const frame = 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n';
    const bytes = encoder.encode(frame);
    for (const ctrl of [...sseControllers]) {
      try { ctrl.enqueue(bytes); } catch { sseControllers.delete(ctrl); }
    }
  };

  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get('authorization');
      let body: unknown = null;
      if (req.method === 'POST') {
        const text = await req.text();
        try { body = text ? JSON.parse(text) : null; } catch { body = text; }
      }
      requests.push({ method: req.method, path: url.pathname, query: url.search, auth, body });

      if (opts.expectedBasicAuth && auth !== opts.expectedBasicAuth) {
        return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401, headers: { 'content-type': 'application/json' } });
      }

      if (url.pathname === '/api/info') {
        if (opts.mode === 'v1-404') return new Response('Not Found', { status: 404 });
        if (opts.mode === 'v1-html') return new Response('<!doctype html><html><body>OpenCode V1</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
        if (opts.mode === 'v1-semver') return Response.json({ version: '1.19.6', apiVersion: 1 });
        if (opts.mode === 'auth-401') return new Response('Unauthorized', { status: 401 });
        return Response.json({ version: '2.4.6', apiVersion: 2 });
      }

      if (url.pathname === '/api/event') {
        const stream = new ReadableStream<Uint8Array>({
          start(ctrl) {
            sseControllers.add(ctrl);
            ctrl.enqueue(encoder.encode(': connected\n\n'));
          },
          cancel(ctrl) {
            sseControllers.delete(ctrl as unknown as ReadableStreamDefaultController<Uint8Array>);
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' } });
      }

      if (req.method === 'POST' && url.pathname === '/api/session') {
        const id = 'ocv2_ses_' + (++sessionCounter);
        sessions.set(id, { status: 'idle', messages: [] });
        return Response.json({ id, version: '2.4.6' });
      }

      const promptMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/prompt$/);
      if (req.method === 'POST' && promptMatch) {
        const id = decodeURIComponent(promptMatch[1]!);
        const sess = sessions.get(id);
        if (!sess) return new Response('Not found', { status: 404 });
        const rec = (body ?? {}) as { parts?: Array<{ text?: string }>; turn_id?: string };
        const promptText = rec.parts?.[0]?.text ?? '';
        const turnId = rec.turn_id ?? 'turn_1';
        sess.status = 'running';
        sess.messages.push({ role: 'user', text: promptText, turn_id: turnId, idempotency_key: turnId });
        if (promptText === 'HOLD_TURN') {
          setTimeout(() => pushSse('message.part.updated', { type: 'message.part.updated', properties: { sessionID: id, turn_id: turnId, delta: 'Working on task...' } }), 10);
        } else if (promptText === 'EMIT_SECRET_SPLIT') {
          setTimeout(() => {
            pushSse('message.part.updated', { type: 'message.part.updated', properties: { sessionID: id, turn_id: turnId, delta: 'prefix gbrain_rs_' + 'a'.repeat(32) } });
            pushSse('message.part.updated', { type: 'message.part.updated', properties: { sessionID: id, turn_id: turnId, delta: 'b'.repeat(32) + ' suffix' } });
            sess.status = 'idle';
            pushSse('message.completed', { type: 'message.completed', properties: { sessionID: id, turn_id: turnId, stopReason: 'end_turn' } });
          }, 15);
        } else if (promptText === 'ASK_PERMISSION') {
          setTimeout(() => {
            pushSse('permission.requested', { type: 'permission.requested', properties: { sessionID: id, id: 'perm_1', tool: 'bash' } });
            sess.status = 'idle';
            pushSse('message.completed', { type: 'message.completed', properties: { sessionID: id, turn_id: turnId, stopReason: 'end_turn', text: 'Permission notice sent' } });
          }, 15);
        } else {
          setTimeout(() => {
            pushSse('tool.call', { type: 'tool.call', properties: { sessionID: id, tool: 'read_file', callID: 'call_1' } });
            pushSse('tool.result', { type: 'tool.result', properties: { sessionID: id, tool: 'read_file', callID: 'call_1', output: 'ok' } });
            pushSse('message.part.updated', { type: 'message.part.updated', properties: { sessionID: id, turn_id: turnId, delta: 'OCV2_REPLY:' + promptText } });
            sess.status = 'idle';
            pushSse('message.completed', { type: 'message.completed', properties: { sessionID: id, turn_id: turnId, stopReason: 'end_turn' } });
          }, 15);
        }
        return Response.json({ accepted: true, turnId });
      }

      const intrMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/interrupt$/);
      if (req.method === 'POST' && intrMatch) {
        const id = decodeURIComponent(intrMatch[1]!);
        const sess = sessions.get(id);
        if (!sess) return new Response('Not found', { status: 404 });
        const resume = url.searchParams.get('resume') === 'true';
        if (resume) {
          const rec = (body ?? {}) as { prompt?: string; turn_id?: string };
          const turnId = rec.turn_id ?? 'turn_resumed';
          sess.status = 'running';
          sess.messages.push({ role: 'user', text: rec.prompt ?? '', turn_id: turnId, idempotency_key: turnId });
          setTimeout(() => {
            pushSse('message.part.updated', { type: 'message.part.updated', properties: { sessionID: id, turn_id: turnId, delta: 'RESUMED:' + (rec.prompt ?? '') } });
            sess.status = 'idle';
            pushSse('message.completed', { type: 'message.completed', properties: { sessionID: id, turn_id: turnId, stopReason: 'end_turn' } });
          }, 15);
          return Response.json({ interrupted: true, resumed: true, turnId, receipt_id: 'rcpt_' + turnId });
        }
        sess.status = 'idle';
        return Response.json({ interrupted: true, resumed: false });
      }

      const diffMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/diff$/);
      if (req.method === 'GET' && diffMatch) {
        return Response.json({ diff: opts.diffText ?? 'diff --git a/src/app.ts b/src/app.ts\n+export const ok = true;\n' });
      }

      const msgMatch = url.pathname.match(/^\/api\/session\/([^/]+)\/message$/);
      if (req.method === 'GET' && msgMatch) {
        const id = decodeURIComponent(msgMatch[1]!);
        const sess = sessions.get(id);
        if (!sess) return new Response('Not found', { status: 404 });
        return Response.json({ status: sess.status, messages: sess.messages });
      }

      return new Response('Not Found', { status: 404 });
    },
  });

  const stop = () => {
    for (const ctrl of sseControllers) { try { ctrl.close(); } catch { /* ignore */ } }
    sseControllers.clear();
    server.stop(true);
  };
  cleanups.push(stop);
  return { baseUrl: 'http://127.0.0.1:' + server.port, requests, pushSse, stop };
}

interface MockHermesServerHandle {
  url: string;
  port: number;
  receivedAuthHeaders: Array<string | null>;
  receivedProtocols: Array<string | null>;
  rpcCalls: Array<{ method: string; params: Record<string, unknown> }>;
  approvalResolutions: Array<Record<string, unknown>>;
  stop: () => void;
}

function startMockHermesGatewayServer(opts: { expectedToken?: string } = {}): MockHermesServerHandle {
  const receivedAuthHeaders: Array<string | null> = [];
  const receivedProtocols: Array<string | null> = [];
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const approvalResolutions: Array<Record<string, unknown>> = [];
  const sessionsByReqId = new Map<string, string>();
  const sessions = new Map<string, { status: string; appliedReqs: Set<string> }>();
  let sesCounter = 0;

  const server = Bun.serve<{ auth: string | null }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      const auth = req.headers.get('authorization');
      const proto = req.headers.get('sec-websocket-protocol');
      receivedAuthHeaders.push(auth);
      receivedProtocols.push(proto);
      if (opts.expectedToken && auth !== 'Bearer ' + opts.expectedToken) {
        return new Response('Unauthorized', { status: 401 });
      }
      const upgraded = srv.upgrade(req, {
        data: { auth },
        headers: proto ? { 'Sec-WebSocket-Protocol': proto.split(',')[0]!.trim() } : {},
      });
      return upgraded ? undefined : new Response('Upgrade failed', { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        const msg = JSON.parse(text) as { id?: string | number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown> };
        if (!msg.method && msg.result) {
          approvalResolutions.push({ rpc_id: msg.id, ...msg.result });
          return;
        }
        const method = msg.method ?? '';
        const params = msg.params ?? {};
        rpcCalls.push({ method, params });

        if (method === 'session.create') {
          const reqId = String(params.request_id ?? '');
          const existing = sessionsByReqId.get(reqId);
          if (existing) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session_id: existing, created: false, deduplicated: true, cursor_supported: true } }));
            return;
          }
          const sid = 'hermes_ses_' + (++sesCounter);
          sessionsByReqId.set(reqId, sid);
          sessions.set(sid, { status: 'idle', appliedReqs: new Set() });
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session_id: sid, created: true, deduplicated: false, cursor_supported: true } }));
          return;
        }

        if (method === 'session.attach') {
          const sid = String(params.session_id ?? '');
          if (!sessions.has(sid)) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32004, message: 'session_not_found' } }));
            return;
          }
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session_id: sid, cursor_supported: true } }));
          return;
        }

        if (method === 'session.prompt') {
          const sid = String(params.session_id ?? '');
          const sess = sessions.get(sid);
          const prompt = String(params.text ?? '');
          const reqId = String(params.request_id ?? 't1');
          const mode = String(params.mode ?? 'auto');
          if (prompt === 'DROP_UNAPPLIED_SEND') {
            ws.close(1011, 'simulated_unapplied_drop');
            return;
          }
          if (sess) sess.appliedReqs.add(reqId);
          if (mode === 'queue') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn_id: reqId, status: 'queued', accepted: true } }));
            return;
          }
          if (sess) sess.status = 'running';
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn_id: reqId, status: 'running', accepted: true } }));

          if (prompt === 'TRIGGER_ELICITATIONS') {
            setTimeout(() => {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'srv_url_1', method: 'elicitation.request', params: { session_id: sid, request_id: 'el_url_1', mode: 'url', url: 'https://example.com/oauth' } }));
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: 'srv_form_1', method: 'elicitation.request', params: { session_id: sid, request_id: 'el_form_1', mode: 'form', title: 'Select environment', schema: { type: 'object', properties: { env: { type: 'string' } } } } }));
            }, 15);
          } else if (prompt === 'TRIGGER_APPROVAL_CONFLICT') {
            setTimeout(() => {
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: sid, request_id: 'apr_1', action_kind: 'command', title: 'Run tests', action: { argv: ['bun', 'test'], cwd_rel: '.' } } }));
              // Duplicate identical -> should dedupe
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: sid, request_id: 'apr_1', action_kind: 'command', title: 'Run tests', action: { argv: ['bun', 'test'], cwd_rel: '.' } } }));
              // Mutated payload with same id -> should fire conflict
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: sid, request_id: 'apr_1', action_kind: 'command', title: 'Mutated', action: { argv: ['rm', '-rf', '.'], cwd_rel: '.' } } }));
            }, 15);
          } else if (prompt === 'CORE_FORM_APPROVAL') {
            setTimeout(() => {
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: sid, request_id: 'apr_core_1', action_kind: 'command', title: 'Run status check', action: { argv: ['git', 'status'], cwd_rel: '.' } } }));
            }, 15);
          } else if (prompt === 'LEAK_TOKEN') {
            setTimeout(() => {
              const tok = opts.expectedToken ?? 'hermes_secret_tok_9999';
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'message.delta', cursor: 'cur_1', text: 'leak ' + tok.slice(0, 6) } }));
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'message.delta', cursor: 'cur_2', text: tok.slice(6) + ' end' } }));
              if (sess) sess.status = 'idle';
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'turn.completed', cursor: 'cur_3', stop_reason: 'end_turn' } }));
            }, 15);
          } else {
            setTimeout(() => {
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'message.delta', cursor: 'cur_10', text: 'HERMES_REPLY:' + prompt } }));
              if (sess) sess.status = 'idle';
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'turn.completed', cursor: 'cur_11', stop_reason: 'end_turn' } }));
            }, 15);
          }
          return;
        }

        if (method === 'session.approval_resolve' || method === 'elicitation.respond') {
          approvalResolutions.push({ method, ...params });
          if (msg.id !== undefined) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resolved: true } }));
          }
          const sid = String(params.session_id ?? '');
          const sess = sessions.get(sid);
          if (params.request_id === 'apr_core_1') {
            if (sess) sess.status = 'idle';
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'message.delta', text: 'HERMES_APR_RESULT:' + String(params.decision) } }));
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: sid, kind: 'turn.completed', stop_reason: 'end_turn' } }));
          }
          return;
        }

        if (method === 'session.interrupt') {
          const sid = String(params.session_id ?? '');
          const sess = sessions.get(sid);
          if (sess) sess.status = 'idle';
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { interrupted: true } }));
          return;
        }

        if (method === 'session.status') {
          const sid = String(params.session_id ?? '');
          const sess = sessions.get(sid);
          if (!sess) {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { status: 'not_found' } }));
            return;
          }
          const reqId = typeof params.request_id === 'string' ? params.request_id : null;
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { status: sess.status, ...(reqId ? { request_applied: sess.appliedReqs.has(reqId) } : {}) } }));
          return;
        }

        if (method === 'session.close') {
          ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { closed: true } }));
          return;
        }
      },
    },
  });

  const port = server.port!;
  const stop = () => server.stop(true);
  cleanups.push(stop);
  return { url: loopbackWsUrl(port, '/gateway'), port, receivedAuthHeaders, receivedProtocols, rpcCalls, approvalResolutions, stop };
}

interface MockOpenClawServerHandle {
  url: string;
  port: number;
  verifiedSignatures: number;
  rpcCalls: Array<{ method: string; params: Record<string, unknown> }>;
  closeAllSockets: () => void;
  stop: () => void;
}

function startMockOpenClawGatewayServer(opts: {
  protocolVersion?: number;
  expectedToken?: string;
  pagedMessageBody?: string;
  oversizedUtf8Body?: string;
} = {}): MockOpenClawServerHandle {
  const proto = opts.protocolVersion ?? 4;
  const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const activeSockets = new Set<{ close: (code?: number, reason?: string) => void }>();
  const handle: MockOpenClawServerHandle = {
    url: '',
    port: 0,
    verifiedSignatures: 0,
    rpcCalls,
    closeAllSockets: () => {
      for (const s of [...activeSockets]) {
        try { s.close(1011, 'simulated_transport_drop'); } catch { /* ignore */ }
      }
      activeSockets.clear();
    },
    stop: () => {},
  };
  const sessions = new Map<string, { status: string; activeRunId: string | null; history: Array<Record<string, unknown>> }>();
  const pendingApprovalsByKey = new Map<string, Record<string, unknown>>();
  let sesCounter = 0;

  const fullMessages = new Map<string, string>();
  fullMessages.set('msg_40k', opts.pagedMessageBody ?? ('A'.repeat(20 * 1024) + '<gbrain-context-envelope>INTERNAL_DO_NOT_LEAK</gbrain-context-envelope>' + 'B'.repeat(20 * 1024)));
  // Multi-byte UTF-8 (3-byte CJK char) repeated well past 64 KiB (65,536 bytes)
  fullMessages.set('msg_96k_utf8', opts.oversizedUtf8Body ?? ('\u6f22'.repeat(32 * 1024)));
  fullMessages.set('msg_live_trunc', 'LIVE_HYDRATED:' + 'Z'.repeat(18 * 1024));

  const server = Bun.serve<{ nonce: string }>({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      const ok = srv.upgrade(req, { data: { nonce: 'nonce_' + Math.random().toString(16).slice(2) } });
      return ok ? undefined : new Response('Upgrade failed', { status: 400 });
    },
    websocket: {
      open(ws) {
        activeSockets.add(ws);
        // Immediately push connect.challenge on open (exercises trailing-bytes-after-101 framing too!)
        ws.send(JSON.stringify({
          type: 'event',
          event: 'connect.challenge',
          payload: { nonce: ws.data.nonce, ts: Date.now(), protocol: proto, maxProtocol: proto },
        }));
      },
      message(ws, raw) {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        const frame = JSON.parse(text) as { type: string; id: string; method: string; params?: Record<string, unknown> };
        if (frame.type !== 'req') return;
        const params = frame.params ?? {};
        rpcCalls.push({ method: frame.method, params });

        if (frame.method === 'connect') {
          const auth = (params.auth ?? {}) as { token?: string };
          if (opts.expectedToken && auth.token !== opts.expectedToken) {
            ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: false, error: { code: 'unauthorized', message: 'bad token' } }));
            return;
          }
          const device = (params.device ?? {}) as { id: string; publicKey: string; signature: string; signedAt: number; nonce: string };
          const client = (params.client ?? {}) as { id: string };
          const scopes = Array.isArray(params.scopes) ? (params.scopes as string[]) : [];
          const signingInput = buildOpenClawV4ChallengeSigningInput({
            deviceId: device.id,
            clientId: client.id,
            role: String(params.role ?? 'operator'),
            scopes,
            signedAt: device.signedAt,
            token: auth.token ?? null,
            nonce: ws.data.nonce,
          });
          const pubKey = createFakeRawEd25519PublicKey(device.publicKey);
          const valid = cryptoVerify(null, Buffer.from(signingInput, 'utf8'), pubKey, Buffer.from(device.signature, 'base64url'));
          if (!valid) {
            ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: false, error: { code: 'invalid_signature', message: 'Ed25519 verify failed' } }));
            return;
          }
          handle.verifiedSignatures += 1;
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { protocol: proto, server: 'mock-openclaw-gw' } }));
          return;
        }

        if (frame.method === 'sessions.create') {
          const key = 'claw_ses_' + (++sesCounter);
          sessions.set(key, {
            status: 'idle',
            activeRunId: null,
            history: [
              { id: 'msg_short', role: 'assistant', text: 'short reply [[gbrain-internal:dropme]]', truncated: false },
              { id: 'msg_40k', role: 'assistant', text: 'A'.repeat(OPENCLAW_CHAT_HISTORY_TRUNCATION_BYTES), truncated: true },
              { id: 'msg_96k_utf8', role: 'assistant', text: 'X'.repeat(OPENCLAW_CHAT_HISTORY_TRUNCATION_BYTES), truncated: false },
            ],
          });
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { sessionKey: key } }));
          return;
        }

        if (frame.method === 'sessions.subscribe') {
          const key = String(params.sessionKey ?? '');
          const pendingApr = pendingApprovalsByKey.get(key);
          if (pendingApr) {
            ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { sessionKey: key, ...pendingApr } }));
          }
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { subscribed: true } }));
          return;
        }

        if (frame.method === 'sessions.describe') {
          const key = String(params.sessionKey ?? '');
          const sess = sessions.get(key);
          if (!sess) {
            ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { status: 'not_found' } }));
            return;
          }
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { sessionKey: key, status: sess.status, activeRunId: sess.activeRunId } }));
          return;
        }

        if (frame.method === 'chat.history') {
          const key = String(params.sessionKey ?? '');
          const sess = sessions.get(key);
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { messages: sess?.history ?? [] } }));
          return;
        }

        if (frame.method === 'chat.message.get') {
          const msgId = String(params.messageId ?? '');
          const offset = typeof params.offset === 'number' ? params.offset : 0;
          const full = fullMessages.get(msgId) ?? '';
          if (msgId === 'msg_40k') {
            // Paginate in 16 KiB chunks to exercise offset/nextOffset/hasMore loop.
            const buf = Buffer.from(full, 'utf8');
            const pageLen = 16 * 1024;
            const slice = buf.subarray(offset, offset + pageLen);
            const nextOffset = offset + slice.length;
            ws.send(JSON.stringify({
              type: 'res',
              id: frame.id,
              ok: true,
              payload: { messageId: msgId, role: 'assistant', text: slice.toString('utf8'), hasMore: nextOffset < buf.length, nextOffset, truncated: false },
            }));
            return;
          }
          // Deliberately return oversized > 64 KiB single chunk for msg_96k_utf8 to verify client hard clamp.
          ws.send(JSON.stringify({
            type: 'res',
            id: frame.id,
            ok: true,
            payload: { messageId: msgId, role: 'assistant', text: full, hasMore: false, truncated: false },
          }));
          return;
        }

        if (frame.method === 'chat.send') {
          const key = String(params.sessionKey ?? '');
          const msg = String(params.message ?? '');
          const idem = String(params.idempotencyKey ?? 'run_1');
          const sess = sessions.get(key);
          if (msg === 'DROP_MID_SEND') {
            // Record applied in history before dropping socket without res -> exercises ambiguous disconnect -> reconcile!
            if (sess) sess.history.push({ id: 'msg_dropped', role: 'user', text: msg, idempotencyKey: idem, runId: idem });
            ws.close(1011, 'simulated_mid_send_drop');
            return;
          }
          if (msg === 'HOLD_PENDING_APPROVAL') {
            const apr = { approvalId: 'apr_reconn_1', actionKind: 'command', title: 'Approve reconnect check', action: { argv: ['git', 'status'], cwd_rel: '.' } };
            pendingApprovalsByKey.set(key, apr);
            if (sess) { sess.status = 'running'; sess.activeRunId = idem; }
            ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { runId: idem, status: 'running' } }));
            setTimeout(() => {
              ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { sessionKey: key, ...apr } }));
            }, 10);
            return;
          }
          if (sess) {
            sess.status = 'running';
            sess.activeRunId = idem;
            sess.history.push({ id: 'msg_' + idem, role: 'user', text: msg, idempotencyKey: idem, runId: idem });
          }
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { runId: idem, status: 'running' } }));
          if (msg === 'HOLD_FOR_STEER') {
            setTimeout(() => {
              ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: key, runId: idem, delta: '<openclaw-internal-context>secret-ctx</openclaw-internal-context>Working...' } }));
            }, 10);
          } else if (msg === 'LIVE_TRUNCATED') {
            setTimeout(() => {
              if (sess) { sess.status = 'idle'; sess.activeRunId = null; }
              ws.send(JSON.stringify({ type: 'event', event: 'chat.complete', payload: { sessionKey: key, runId: idem, messageId: 'msg_live_trunc', truncated: true, text: 'TRUNCATED_PREVIEW', stopReason: 'end_turn' } }));
            }, 15);
          } else {
            setTimeout(() => {
              ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: key, runId: idem, delta: 'CLAW_REPLY:' + msg } }));
              if (sess) { sess.status = 'idle'; sess.activeRunId = null; }
              ws.send(JSON.stringify({ type: 'event', event: 'chat.complete', payload: { sessionKey: key, runId: idem, stopReason: 'end_turn' } }));
            }, 15);
          }
          return;
        }

        if (frame.method === 'chat.steerNow') {
          const key = String(params.sessionKey ?? '');
          const sess = sessions.get(key);
          if (!sess || sess.status !== 'running') {
            ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: false, error: { code: 'turn_already_ended', message: 'no active turn' } }));
            return;
          }
          const steerMsg = String(params.message ?? '');
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { runId: sess.activeRunId, steered: true } }));
          setTimeout(() => {
            ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: key, runId: sess.activeRunId, delta: 'STEERED_NOW:' + steerMsg } }));
            sess.status = 'idle';
            sess.activeRunId = null;
            ws.send(JSON.stringify({ type: 'event', event: 'chat.complete', payload: { sessionKey: key, stopReason: 'end_turn' } }));
          }, 15);
          return;
        }

        if (frame.method === 'chat.abort') {
          const key = String(params.sessionKey ?? '');
          const sess = sessions.get(key);
          if (sess) { sess.status = 'idle'; sess.activeRunId = null; }
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { aborted: true } }));
          return;
        }

        if (frame.method === 'approval.resolve') {
          const aprId = String(params.approvalId ?? '');
          for (const [k, v] of pendingApprovalsByKey) {
            if (v.approvalId === aprId) {
              pendingApprovalsByKey.delete(k);
              const s = sessions.get(k);
              if (s) { s.status = 'idle'; s.activeRunId = null; }
            }
          }
          ws.send(JSON.stringify({ type: 'res', id: frame.id, ok: true, payload: { resolved: true } }));
          return;
        }
      },
      close(ws) {
        activeSockets.delete(ws);
      },
    },
  });

  const port = server.port!;
  handle.port = port;
  handle.url = loopbackWsUrl(port, '/v4');
  handle.stop = () => server.stop(true);
  cleanups.push(handle.stop);
  return handle;
}

// ── Test Suite ───────────────────────────────────────────────────────────────

describe('Agent Relay v2 PR 6a — Ecosystem Drivers (OpenCode V2, Hermes GW, OpenClaw GW v4)', () => {
  test('net-guard-v2 SSRF & D1 loopback/tailnet posture enforced across HTTP, SSE, and WebSocket connects', async () => {
    // 1. Loopback cleartext permitted by default under D1; disabled when allowInsecureLoopback=false
    const loopHttp = await resolveAndPinGatewayTarget('http://127.0.0.1:49374/api/info', 'http');
    expect(loopHttp.isLoopback).toBe(true);
    expect(loopHttp.pinnedTarget.pinnedIp).toBe('127.0.0.1');
    const loopWs = await resolveAndPinGatewayTarget(loopbackWsUrl(18789, '/v4'), 'ws');
    expect(loopWs.isLoopback).toBe(true);
    await expect(
      resolveAndPinGatewayTarget(loopbackWsUrl(18789, '/v4'), 'ws', { allowInsecureLoopback: false }),
    ).rejects.toThrow(NetGuardV2Error);

    // 2. Tailnet CGNAT & ULA require TLS (https/wss) by default; cleartext off-loopback refused
    const tailWss = await resolveAndPinGatewayTarget('wss://100.64.12.34:8789/gateway', 'ws');
    expect(tailWss.isLoopback).toBe(false);
    expect(tailWss.isTls).toBe(true);
    expect(tailWss.pinnedTarget.pinnedIp).toBe('100.64.12.34');
    const tailV6 = await resolveAndPinGatewayTarget('wss://[fd7a:115c:a1e0::42]:8789/v4', 'ws');
    expect(tailV6.pinnedTarget.pinnedIp).toBe('fd7a:115c:a1e0::42');
    await expect(
      resolveAndPinGatewayTarget(plainWsUrlForHost('100.64.12.34', 8789, '/gateway'), 'ws'),
    ).rejects.toThrow(NetGuardV2Error);

    // 3. Metadata, Tailscale MagicDNS (100.100.100.100), link-local, embedded IPv6 metadata, RFC1918, public WAN blocked
    const blockedUrls = [
      'https://169.254.169.254/latest/meta-data',
      'https://100.100.100.100/dns',
      'https://[fe80::1]:49374/api/info',
      'https://[fd00:ec2::254]/meta',
      'https://[::ffff:169.254.169.254]/meta',
      'https://[64:ff9b::169.254.169.254]/meta',
      'https://[2002:a9fe:a9fe::1]/meta',
      'https://10.0.0.5:49374/api/info',
      'https://192.168.1.25:49374/api/info',
      'https://93.184.216.34/api/info',
      ['http://', 'demo-user', ':', 'demo-val', '@127.0.0.1:49374/api/info'].join(''),
    ];
    for (const bad of blockedUrls) {
      await expect(resolveAndPinGatewayTarget(bad, 'http')).rejects.toThrow(NetGuardV2Error);
    }
    // Even if caller tries to allowlist 0.0.0.0/0, metadata stays hard-denied
    await expect(
      resolveAndPinGatewayTarget('wss://169.254.169.254/v4', 'ws', { allowedPrivateCidrs: ['0.0.0.0/0'] }),
    ).rejects.toThrow(NetGuardV2Error);
    await expect(
      resolveAndPinGatewayTarget('wss://100.100.100.100/v4', 'ws', { allowedPrivateCidrs: ['100.64.0.0/10'] }),
    ).rejects.toThrow(NetGuardV2Error);

    // 4. DNS rebinding / mixed good+bad IP responses rejected before connect
    await expect(
      connectPinnedWebSocket({
        url: 'wss://rebind.example.com:8789/gateway',
        lookupAll: async () => [
          { address: '127.0.0.1', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    ).rejects.toThrow(NetGuardV2Error);
    // Cleartext DNS returning [loopback, tailnet] rejected so cleartext cannot escape loopback
    await expect(
      resolveAndPinGatewayTarget(plainWsUrlForHost('split.example.com', 8789, '/gateway'), 'ws', {
        lookupAll: async () => [
          { address: '127.0.0.1', family: 4 },
          { address: '100.64.1.2', family: 4 },
        ],
      }),
    ).rejects.toThrow(NetGuardV2Error);

    // 5. Redirects disabled (maxRedirects=0): 302 to metadata refused
    const redirServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() { return new Response('', { status: 302, headers: { Location: 'http://169.254.169.254/latest' } }); },
    });
    cleanups.push(() => redirServer.stop(true));
    await expect(
      pinnedGatewayHttpRequest({ url: 'http://127.0.0.1:' + redirServer.port + '/api/info' }),
    ).rejects.toThrow(NetGuardV2Error);

    // 6. All 10 new GBRAIN_RELAY_V2_* env vars are registered in CWD_DOTENV_PROTECTED_KEYS
    const protectedSet = new Set<string>(CWD_DOTENV_PROTECTED_KEYS);
    for (const k of [
      OPENCODE_V2_URL_ENV_VAR,
      OPENCODE_V2_PASSWORD_ENV_VAR,
      OPENCODE_V2_PASSWORD_PATH_ENV_VAR,
      HERMES_GATEWAY_URL_ENV_VAR,
      HERMES_GATEWAY_TOKEN_ENV_VAR,
      HERMES_GATEWAY_TOKEN_PATH_ENV_VAR,
      OPENCLAW_GATEWAY_URL_ENV_VAR,
      OPENCLAW_GATEWAY_TOKEN_ENV_VAR,
      OPENCLAW_GATEWAY_TOKEN_PATH_ENV_VAR,
      OPENCLAW_DEVICE_KEY_PATH_ENV_VAR,
    ]) {
      expect(protectedSet.has(k)).toBe(true);
    }
  });

  test('OpenCode V2 driver refuses V1 endpoints via GET /api/info (404, HTML SPA, semver < 2) and distinguishes 401 auth', async () => {
    const v1NotFound = startMockOpenCodeServer({ mode: 'v1-404' });
    const probe404 = await probeOpenCodeV2Server({ baseUrl: v1NotFound.baseUrl });
    expect(probe404.ok).toBe(false);
    expect(probe404.isV1).toBe(true);
    expect(probe404.error).toBe('opencode_v1_rejected_api_info_absent');
    try {
      await startOpenCodeV2Session({ sessionId: 'ses_v1_404', cwd: process.cwd(), baseUrl: v1NotFound.baseUrl, onEvent: () => {} });
      throw new Error('expected V1 refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(RelayV2Error);
      expect((err as RelayV2Error).code).toBe('relay_driver_version_incompatible');
    }

    const v1Html = startMockOpenCodeServer({ mode: 'v1-html' });
    const probeHtml = await probeOpenCodeV2Server({ baseUrl: v1Html.baseUrl });
    expect(probeHtml.ok).toBe(false);
    expect(probeHtml.isV1).toBe(true);
    expect(probeHtml.error).toBe('opencode_v1_rejected_non_json_info');

    const v1Semver = startMockOpenCodeServer({ mode: 'v1-semver' });
    const probeSemver = await probeOpenCodeV2Server({ baseUrl: v1Semver.baseUrl });
    expect(probeSemver.ok).toBe(false);
    expect(probeSemver.isV1).toBe(true);
    expect(probeSemver.error).toBe('opencode_v1_rejected_version_below_2');
    const descV1 = await probeOpenCodeV2Driver({ baseUrl: v1Semver.baseUrl, live: true });
    expect(descV1.available).toBe(false);
    expect(descV1.probe_error).toBe('opencode_v1_rejected_version_below_2');

    const auth401 = startMockOpenCodeServer({ mode: 'auth-401' });
    const probeAuth = await probeOpenCodeV2Server({ baseUrl: auth401.baseUrl });
    expect(probeAuth.ok).toBe(false);
    expect(probeAuth.isV1).toBe(false);
    expect(probeAuth.error).toBe('opencode_auth_failed');
  });

  test('OpenCode V2 contract: Basic Auth, SSE streaming, /interrupt?resume=true & ?resume=false, diff sanitization, and ACP approval fallback', async () => {
    const root = makeTmpDir('gbrain-rv2-ocv2-');
    const wsDir = join(root, 'repo');
    mkdirSync(wsDir, { recursive: true });
    const pwFile = join(root, 'oc.pw');
    const password = 'opencode_v2_secret_pw_42';
    writeFileSync(pwFile, password + '\n', { mode: 0o600 });
    const loosePwFile = join(root, 'oc-loose.pw');
    writeFileSync(loosePwFile, password + '\n', { mode: 0o644 });
    chmodSync(loosePwFile, 0o644);

    const expectedAuth = 'Basic ' + Buffer.from('opencode:' + password, 'utf8').toString('base64');
    const mock = startMockOpenCodeServer({
      mode: 'v2',
      expectedBasicAuth: expectedAuth,
      diffText: 'diff --git a/' + wsDir + '/src/index.ts b/' + wsDir + '/src/index.ts\n+export const v = 2;\n',
    });

    // Loose mode-0644 password file is refused fail-closed
    const looseProbe = await probeOpenCodeV2Driver({ baseUrl: mock.baseUrl, passwordFile: loosePwFile, live: true });
    expect(looseProbe.available).toBe(false);
    expect(looseProbe.probe_error).toContain('loose permissions');

    // Mode-0600 password file succeeds and reports honest capabilities
    const driver = new OpenCodeV2Driver({ baseUrl: mock.baseUrl, passwordFile: pwFile });
    const caps = await driver.probe();
    expect(caps.driver_id).toBe(OPENCODE_V2_DRIVER_ID);
    expect(caps.harness_version).toBe('2.4.6');
    expect(caps.supports_approvals).toBe(false);
    expect(caps.can_enforce_approvals).toBe(false);
    expect(caps.supports_interrupt_turn).toBe(true);
    expect(caps.supports_diff_snapshot).toBe(true);

    const events: RelayV2DriverEmittedEvent[] = [];
    const session = await startOpenCodeV2Session({
      sessionId: 'ses_ocv2_1',
      cwd: wsDir,
      baseUrl: mock.baseUrl,
      passwordFile: pwFile,
      initialPrompt: 'HOLD_TURN',
      onEvent: (ev) => events.push(ev),
    });
    cleanups.push(() => session.stopGraceful());

    // Wait for initial SSE delta while turn stays running
    await waitFor(() => session.isRunningTurn);

    // strict steer_now rejected honestly
    const steerNow = await session.steer('nope', 'steer_now');
    expect(steerNow.delivery_state).toBe('rejected');
    expect(steerNow.error).toBe('steer_now_unsupported');

    // interrupt_and_steer hits POST /api/session/{id}/interrupt?resume=true with new prompt
    const intrResume = await session.steer('switch to parser fix', 'interrupt_and_steer', { turnId: 'turn_resume_1' });
    expect(intrResume.delivery_state).toBe('applied');
    expect(intrResume.confirmed).toBe(true);
    expect(intrResume.outcome).toBe('steered_mid_turn');
    expect(mock.requests.some((r) => r.method === 'POST' && r.path.endsWith('/interrupt') && r.query === '?resume=true')).toBe(true);

    await waitFor(() => events.some((e) => e.kind === 'message.complete' && String(e.payload.text ?? '').includes('RESUMED:switch to parser fix')));

    // interruptTurn() hits POST /api/session/{id}/interrupt?resume=false
    expect(await session.interruptTurn()).toBe(true);
    expect(mock.requests.some((r) => r.method === 'POST' && r.path.endsWith('/interrupt') && r.query === '?resume=false')).toBe(true);

    // permission.requested emits explicit ACP fallback notice; resolveApprovalDetailed refuses
    await session.steer('ASK_PERMISSION', 'auto');
    await waitFor(() => events.some((e) => e.kind === 'notice' && e.payload.code === 'opencode_v2_rest_approval_fallback_to_acp'));
    expect(session.resolveApprovalDetailed().ok).toBe(false);
    expect(session.resolveApprovalDetailed().error).toBe('opencode_v2_rest_approvals_unsupported_use_acp');

    // 16 KiB sanitizer blocks split gbrain_rs_ token across SSE deltas
    await session.steer('EMIT_SECRET_SPLIT', 'auto');
    await waitFor(() => events.filter((e) => e.kind === 'message.complete').length >= 3);
    const allText = JSON.stringify(events);
    expect(allText).not.toContain('gbrain_rs_' + 'a'.repeat(32));
    expect(allText).not.toContain(password);

    // Diff snapshot rewrites workspace path cleanly, and blocks secret-bearing diffs
    const diff = await session.fetchDiffSnapshot();
    expect(diff).toContain('<workspace>/src/index.ts');
    expect(diff).not.toContain(wsDir);

    const secretMock = startMockOpenCodeServer({ mode: 'v2', diffText: 'token=gbrain_rs_' + 'f'.repeat(64) });
    const secretSes = await startOpenCodeV2Session({ sessionId: 'ses_ocv2_sec', cwd: wsDir, baseUrl: secretMock.baseUrl, onEvent: () => {} });
    cleanups.push(() => secretSes.stopGraceful());
    await expect(secretSes.fetchDiffSnapshot()).rejects.toThrow(RelayV2Error);

    // Live reconcile confirms applied turn_id
    const rec = await session.reconcileWithServer('turn_resume_1');
    expect(rec.outcome).toBe('native_idle_applied');
  });

  test('Hermes Gateway WS contract: idempotent session.create, attach-ticket env scrub, form-only elicitation, once-only approvals, and token scrubbing', async () => {
    const root = makeTmpDir('gbrain-rv2-hermes-');
    const wsDir = join(root, 'repo');
    mkdirSync(wsDir, { recursive: true });
    const ticket = 'hermes_attach_ticket_abcdef123456';
    const mock = startMockHermesGatewayServer({ expectedToken: ticket });

    // Fake hermes CLI verifying buildCleanHarnessEnv strips GBRAIN_RELAY_V2_* secrets when minting attach ticket
    const fakeHermes = join(root, 'fake-hermes.js');
    const leakedEnvLog = join(root, 'hermes-env.json');
    writeFileSync(
      fakeHermes,
      [
        'const fs = require("node:fs");',
        'fs.writeFileSync(' + JSON.stringify(leakedEnvLog) + ', JSON.stringify(Object.keys(process.env)));',
        'console.log(JSON.stringify({ url: ' + JSON.stringify(mock.url) + ', ticket: ' + JSON.stringify(ticket) + ' }));',
      ].join('\n') + '\n',
      { mode: 0o755 },
    );
    const minted = mintHermesAttachTicket({
      cwd: wsDir,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        GBRAIN_RELAY_V2_DB_PATH: '/should/be/stripped.sqlite',
        [HERMES_ATTACH_BIN_ENV_VAR]: process.execPath + ' ' + fakeHermes,
      },
    });
    expect(minted.url).toBe(mock.url);
    expect(minted.ticket).toBe(ticket);
    const seenEnvKeys = JSON.parse(await Bun.file(leakedEnvLog).text()) as string[];
    expect(seenEnvKeys).not.toContain('GBRAIN_RELAY_V2_DB_PATH');

    // Idempotent session.create(request_id) returns the same native_session_id on retry
    const events1: RelayV2DriverEmittedEvent[] = [];
    const approvals1: RelayV2DriverApprovalEvent[] = [];
    const conflicts1: Array<{ native_request_id: string; reason: string }> = [];
    const s1 = await startHermesGatewaySession({
      sessionId: 'ses_hgw_1',
      cwd: wsDir,
      url: mock.url,
      token: ticket,
      idempotencyKey: 'create_idem_42',
      onEvent: (e) => events1.push(e),
      onApprovalRequest: (a) => approvals1.push(a),
      onApprovalConflict: (c) => conflicts1.push(c),
    });
    cleanups.push(() => s1.stopGraceful());
    expect(s1.nativeSessionId).toBe('hermes_ses_1');
    expect(s1.sessionDeduplicated).toBe(false);
    expect(mock.receivedProtocols.some((p) => p?.includes('hermes-gateway-v1'))).toBe(true);
    expect(mock.receivedAuthHeaders.some((h) => h === 'Bearer ' + ticket)).toBe(true);

    const s1Dup = await startHermesGatewaySession({
      sessionId: 'ses_hgw_1_dup',
      cwd: wsDir,
      url: mock.url,
      token: ticket,
      idempotencyKey: 'create_idem_42',
      onEvent: () => {},
    });
    cleanups.push(() => s1Dup.stopGraceful());
    expect(s1Dup.nativeSessionId).toBe('hermes_ses_1');
    expect(s1Dup.sessionDeduplicated).toBe(true);

    // URL-mode elicitation is auto-declined; form-mode elicitation forwarded & resolvable once-only with canonical hash
    await s1.steer('TRIGGER_ELICITATIONS', 'auto');
    await waitFor(() => approvals1.length === 1 && events1.some((e) => e.kind === 'notice' && e.payload.code === 'hermes_url_elicitation_declined'));
    expect(approvals1[0]!.native_request_id).toBe('el_form_1');
    expect(approvals1[0]!.action_kind).toBe('elicitation_form');
    // Verify wire decline for URL elicitation
    await waitFor(() => mock.approvalResolutions.some((r) => r.rpc_id === 'srv_url_1' && r.action === 'decline'));

    // Wrong canonical_action_sha256 rejected without consuming the pending request
    const badSha = await s1.resolveApprovalDetailed({ nativeRequestId: 'el_form_1', decision: 'approve', canonicalActionSha256: '0'.repeat(64) });
    expect(badSha.ok).toBe(false);
    expect(badSha.error).toBe('canonical_action_sha256_mismatch');

    // Matching canonical_action_sha256 succeeds once; second resolve rejected (once-only)
    const okForm = await s1.resolveApprovalDetailed({
      nativeRequestId: 'el_form_1',
      decision: 'approve',
      canonicalActionSha256: approvals1[0]!.canonical_action_sha256,
      formValues: { env: 'staging' },
    });
    expect(okForm.ok).toBe(true);
    expect((await s1.resolveApprovalDetailed({ nativeRequestId: 'el_form_1', decision: 'approve' })).ok).toBe(false);

    // Dedupe identical reconnect approval + conflict detection on mutated action payload
    await s1.steer('TRIGGER_APPROVAL_CONFLICT', 'auto');
    await waitFor(() => conflicts1.length === 1);
    expect(approvals1.filter((a) => a.native_request_id === 'apr_1').length).toBe(1);
    expect(conflicts1[0]!.reason).toBe('canonical_action_sha256_conflict');

    // Queued steer + token scrubbing across split deltas + live reconcile
    const qRes = await s1.steer('queued follow-up', 'queue', { turnId: 'req_q_1' });
    expect(qRes.delivery_state).toBe('applied');
    expect(qRes.outcome).toBe('accepted_queued');
    const snRes = await s1.steer('not supported', 'steer_now');
    expect(snRes.delivery_state).toBe('rejected');
    expect(snRes.error).toBe('steer_now_unsupported');

    await s1.steer('LEAK_TOKEN', 'auto', { turnId: 'req_leak_1' });
    await waitFor(() => events1.some((e) => e.kind === 'message.complete'));
    expect(JSON.stringify(events1)).not.toContain(ticket);

    const recApplied = await s1.reconcileWithServer('req_leak_1');
    expect(recApplied.outcome).toBe('native_idle_applied');
    const recMissing = await s1.reconcileWithServer('req_never_sent');
    expect(recMissing.outcome).toBe('native_idle_not_applied');

    // HermesGatewayDriver advertises can_enforce_approvals=false and refuses enforced approvals
    const hDriver = new HermesGatewayDriver({ url: mock.url, token: ticket });
    const hCaps = await hDriver.probe();
    expect(hCaps.can_enforce_approvals).toBe(false);
    expect(hCaps.supports_elicitation_form).toBe(true);
    expect(hCaps.supports_elicitation_url).toBe(false);
    await expect(
      hDriver.startSession(
        {
          session_id: 'ses_enf',
          lease_epoch: 1,
          worker_incarnation_id: 'w1',
          harness_id: 'hermes',
          prompt: 'hi',
          workspace_handle: 'my-app',
          approval_policy: 'ask_all',
          require_enforced_approvals: true,
          idempotency_key: 'k_enf',
        },
        { emit: () => {}, requestApproval: async () => 'apr' },
      ),
    ).rejects.toThrow('can_enforce_approvals=false');
  });

  test('OpenClaw Gateway WS v4 contract: connect.challenge Ed25519 auth, non-v4 refusal, 64 KiB chat.message.get hydration/truncation, chat.steerNow, and ambiguous disconnect reconcile', async () => {
    const root = makeTmpDir('gbrain-rv2-ocgw-');
    const wsDir = join(root, 'repo');
    mkdirSync(wsDir, { recursive: true });

    // 1. Non-v4 Gateway (protocol v3) strictly rejected with relay_driver_version_incompatible
    const v3Mock = startMockOpenClawGatewayServer({ protocolVersion: 3 });
    try {
      await startOpenClawGatewaySession({ sessionId: 'ses_v3', cwd: wsDir, url: v3Mock.url, onEvent: () => {} });
      throw new Error('expected v3 refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(RelayV2Error);
      expect((err as RelayV2Error).code).toBe('relay_driver_version_incompatible');
    }

    // 2. Full WS v4 session with explicit Ed25519 device key + operator token
    const { privateKey } = generateKeyPairSync('ed25519');
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const keyFile = join(root, 'device.pem');
    writeFileSync(keyFile, keyPem, { mode: 0o600 });
    const gwToken = 'openclaw_v4_token_secret_987654';
    const mock = startMockOpenClawGatewayServer({ protocolVersion: 4, expectedToken: gwToken });

    const events: RelayV2DriverEmittedEvent[] = [];
    const session = await startOpenClawGatewaySession({
      sessionId: 'ses_claw_1',
      cwd: wsDir,
      url: mock.url,
      token: gwToken,
      deviceId: 'dev_alice_laptop',
      privateKeyFile: keyFile,
      onEvent: (e) => events.push(e),
    });
    cleanups.push(() => session.stopGraceful());
    expect(mock.verifiedSignatures).toBe(1);
    expect(session.deviceId).toBe('dev_alice_laptop');
    expect(session.negotiatedProtocolVersion).toBe('4');

    // 3. 64 KiB chat.message.get framing, multi-page hydration, UTF-8 codepoint-safe clamp, and envelope stripping
    const history = await session.fetchHydratedHistory();
    expect(history.length).toBe(3);
    // Short message stays un-hydrated and has [[gbrain-internal:...]] stripped
    expect(history[0]!.hydratedViaMessageGet).toBe(false);
    expect(history[0]!.text).toBe('short reply ');
    expect(history[0]!.text).not.toContain('gbrain-internal');

    // 40 KiB truncated history entry hydrated across 3 paginated chat.message.get calls with internal envelope stripped
    expect(history[1]!.hydratedViaMessageGet).toBe(true);
    expect(history[1]!.truncated).toBe(false);
    expect(history[1]!.bytes).toBe(40 * 1024);
    expect(history[1]!.text).not.toContain('INTERNAL_DO_NOT_LEAK');

    // 96 KiB multi-byte UTF-8 message strictly clamped to <= 64 KiB (65,536 bytes) on UTF-8 codepoint boundary (zero U+FFFD!)
    expect(history[2]!.hydratedViaMessageGet).toBe(true);
    expect(history[2]!.truncated).toBe(true);
    expect(history[2]!.bytes).toBeLessThanOrEqual(OPENCLAW_CHAT_MESSAGE_GET_MAX_BYTES);
    expect(history[2]!.bytes).toBe(65535); // 21845 * 3-byte CJK chars = 65535 <= 65536
    expect(history[2]!.text.includes('\ufffd')).toBe(false);
    expect(stripOpenClawInternalContextEnvelopes('a<gbrain-context-envelope>x</gbrain-context-envelope>b')).toBe('ab');

    // 4. Live truncated chat.complete automatically hydrates via chat.message.get before emitting message.complete
    await session.steer('LIVE_TRUNCATED', 'auto');
    await waitFor(() => events.some((e) => e.kind === 'message.complete' && e.payload.hydrated_via_message_get === true));
    const liveHydrated = events.find((e) => e.kind === 'message.complete' && e.payload.hydrated_via_message_get === true)!;
    expect(String(liveHydrated.payload.text)).toStartWith('LIVE_HYDRATED:');
    expect(Buffer.byteLength(String(liveHydrated.payload.text), 'utf8')).toBeGreaterThan(OPENCLAW_CHAT_HISTORY_TRUNCATION_BYTES);

    // 5. Proven mid-turn chat.steerNow + strict turn_already_ended when idle
    const idleSteer = await session.steer('too late', 'steer_now');
    expect(idleSteer.delivery_state).toBe('rejected');
    expect(idleSteer.error).toBe('turn_already_ended');

    await session.steer('HOLD_FOR_STEER', 'auto');
    await waitFor(() => session.isRunningTurn);
    const midSteer = await session.steer('focus on tests', 'steer_now');
    expect(midSteer.delivery_state).toBe('applied');
    expect(midSteer.confirmed).toBe(true);
    expect(midSteer.outcome).toBe('steered_mid_turn');
    await waitFor(() => events.some((e) => e.kind === 'message.complete' && String(e.payload.text ?? '').includes('STEERED_NOW:focus on tests')));
    expect(JSON.stringify(events)).not.toContain('secret-ctx');

    // 6. Ambiguous disconnect during chat.send -> outcome_unknown + reconciling -> live reconnect reconcile
    const savedKey = session.nativeSessionId!;
    const dropRes = await session.steer('DROP_MID_SEND', 'auto', { turnId: 'idem_drop_99' });
    expect(dropRes.delivery_state).toBe('outcome_unknown');
    expect(dropRes.error).toBe('ambiguous_disconnect_reconciling');
    expect(session.needsReconcile).toBe(true);
    expect(session.reconcile().outcome).toBe('native_unconfirmable');

    // Reconnect with nativeSessionIdToLoad and confirm applied via live reconcileWithServer
    const resumed = await startOpenClawGatewaySession({
      sessionId: 'ses_claw_1_reconn',
      cwd: wsDir,
      url: mock.url,
      token: gwToken,
      privateKeyFile: keyFile,
      nativeSessionIdToLoad: savedKey,
      onEvent: () => {},
    });
    cleanups.push(() => resumed.stopGraceful());
    const recApplied = await resumed.reconcileWithServer('idem_drop_99');
    expect(recApplied.outcome).toBe('native_idle_applied');
    const recNotApplied = await resumed.reconcileWithServer('idem_never_arrived');
    expect(recNotApplied.outcome).toBe('native_idle_not_applied');
  });

  test('RelayV2DriverRegistry + worker-v2.config.json + end-to-end Core & UDS worker run all 3 ecosystem drivers cleanly', async () => {
    const root = makeTmpDir('gbrain-rv2-eco-e2e-');
    const wsDir = join(root, 'repo');
    mkdirSync(wsDir, { recursive: true });

    const ocMock = startMockOpenCodeServer({ mode: 'v2' });
    const hermesMock = startMockHermesGatewayServer({ expectedToken: 'hermes_e2e_tok_123456' });
    const clawMock = startMockOpenClawGatewayServer({ protocolVersion: 4, expectedToken: 'claw_e2e_tok_123456' });

    // Default unconfigured registry hides ecosystem drivers (100% backward compatible)
    const emptyReg = new RelayV2DriverRegistry({ env: { PATH: '' } });
    const emptyProbed = await emptyReg.probeAll();
    expect(emptyProbed.some((d) => d.driver_id === OPENCODE_V2_DRIVER_ID)).toBe(false);
    expect(emptyProbed.some((d) => d.driver_id === HERMES_GATEWAY_DRIVER_ID)).toBe(false);
    expect(emptyProbed.some((d) => d.driver_id === OPENCLAW_GATEWAY_DRIVER_ID)).toBe(false);

    // Persist ecosystem_drivers in mode-0600 worker-v2.config.json and verify round-trip + factory adapters
    const cfgPath = join(root, 'worker-v2.config.json');
    addWorkerRepo('my-app', wsDir, { configPath: cfgPath });
    const cfg = loadWorkerConfig({ configPath: cfgPath });
    cfg.ecosystem_drivers = {
      opencode_v2: { base_url: ocMock.baseUrl },
      hermes_gateway: { url: hermesMock.url, token: 'hermes_e2e_tok_123456' },
      openclaw_gateway: { url: clawMock.url, token: 'claw_e2e_tok_123456' },
    };
    saveWorkerConfig(cfg, { configPath: cfgPath });
    const reloaded = loadWorkerConfig({ configPath: cfgPath });
    expect(reloaded.ecosystem_drivers?.opencode_v2?.base_url).toBe(ocMock.baseUrl);

    const reg = new RelayV2DriverRegistry({ env: { PATH: '' }, ecosystemDrivers: reloaded.ecosystem_drivers });
    const probed = await reg.probeAll({ liveHandshake: true });
    expect(probed.find((d) => d.driver_id === OPENCODE_V2_DRIVER_ID)?.available).toBe(true);
    expect(probed.find((d) => d.driver_id === HERMES_GATEWAY_DRIVER_ID)?.available).toBe(true);
    expect(probed.find((d) => d.driver_id === OPENCLAW_GATEWAY_DRIVER_ID)?.available).toBe(true);
    expect(reg.resolveDriverId('opencode', OPENCLAW_GATEWAY_DRIVER_ID, probed)).toEqual({ ok: false, error_code: 'driver_harness_mismatch' });
    expect(reg.createDriverAdapter(OPENCODE_V2_DRIVER_ID)).toBeInstanceOf(OpenCodeV2Driver);
    expect(reg.createDriverAdapter(HERMES_GATEWAY_DRIVER_ID)).toBeInstanceOf(HermesGatewayDriver);
    expect(reg.createDriverAdapter(OPENCLAW_GATEWAY_DRIVER_ID)).toBeInstanceOf(OpenClawGatewayDriver);

    // End-to-end Core + local UDS Worker Daemon running sessions across all 3 ecosystem drivers
    const dbPath = join(root, 'relay-v2.sqlite');
    const sockPath = join(root, 'w.sock');
    const secretPath = join(root, 'w.secret');
    const store: RelayV2Store = openRelayV2Store({ dbPath });
    const pubsub = new RelayV2PubSub();
    const server: RelayV2ServerHandle = startRelayV2Server({
      store,
      hostname: '127.0.0.1',
      port: 0,
      pubsub,
      enableWorkerUds: true,
      workerUdsSocketPath: sockPath,
      workerUdsSecretPath: secretPath,
    });
    cleanups.push(async () => { await server.stop(); store.close(); });

    const daemon: RelayV2WorkerDaemon = createLocalUdsWorkerDaemon({
      env: { PATH: '' },
      socketPath: server.workerUds!.socketPath,
      secretPath: server.workerUdsGrant!.secretPath,
      configPath: cfgPath,
      targetId: server.workerUdsGrant!.targetId,
      liveProbe: true,
      pullWaitMs: 400,
    });
    cleanups.push(() => daemon.stop());
    const regRes = await daemon.start();
    expect(regRes.registered).toBe(true);

    const adminGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example',
      label: 'admin',
      role: 'admin',
      scopes: ['admin:*'],
      allowed_targets: ['*'],
      allowed_harnesses: ['*'],
    }).grant;

    // A) OpenCode V2 session + interrupt_and_steer (/interrupt?resume=true) through Core
    const startOc = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'opencode', driver_id: OPENCODE_V2_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'HOLD_TURN', idempotency_key: 'eco_oc_1' },
    });
    expect(startOc.ok).toBe(true);
    const ocSid = String(startOc.data!.session_id);
    await waitFor(() => store.getSession(ocSid)?.status === 'running');
    const steerOc = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: ocSid, text: 'core_resume_steer', mode: 'interrupt_and_steer', idempotency_key: 'eco_oc_2' },
    });
    expect(steerOc.ok).toBe(true);
    await waitFor(async () => {
      const tail = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_tail', args: { session_id: ocSid, after_seq: 0 } });
      const evs = (tail.data?.events ?? []) as Array<{ kind: string; payload?: { text?: string } }>;
      return evs.some((e) => e.kind === 'message.complete' && String(e.payload?.text ?? '').includes('RESUMED:core_resume_steer'));
    });

    // B) Hermes Gateway session + approval round-trip through Core session_approve
    const startHg = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'hermes', driver_id: HERMES_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'CORE_FORM_APPROVAL', idempotency_key: 'eco_hg_1' },
    });
    expect(startHg.ok).toBe(true);
    const hgSid = String(startHg.data!.session_id);
    await waitFor(async () => {
      const st = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_status', args: { session_id: hgSid } });
      return Array.isArray(st.data?.pending_approvals) && st.data!.pending_approvals.length === 1;
    });
    const hgStatus = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_status', args: { session_id: hgSid } });
    const pendingApr = (hgStatus.data!.pending_approvals as Array<{ approval_id: string; canonical_action_sha256: string }>)[0]!;
    const aprOk = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_approve',
      args: { session_id: hgSid, approval_id: pendingApr.approval_id, decision: 'approve', expected_canonical_sha256: pendingApr.canonical_action_sha256, idempotency_key: 'eco_hg_2' },
    });
    expect(aprOk.ok).toBe(true);
    await waitFor(async () => {
      const tail = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_tail', args: { session_id: hgSid, after_seq: 0 } });
      const evs = (tail.data?.events ?? []) as Array<{ kind: string; payload?: { text?: string } }>;
      return evs.some((e) => e.kind === 'message.complete' && String(e.payload?.text ?? '').includes('HERMES_APR_RESULT:approve'));
    });

    // C) OpenClaw Gateway WS v4 session + proven mid-turn steer_now through Core
    const startClaw = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'openclaw', driver_id: OPENCLAW_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'HOLD_FOR_STEER', idempotency_key: 'eco_claw_1' },
    });
    expect(startClaw.ok).toBe(true);
    const clawSid = String(startClaw.data!.session_id);
    await waitFor(() => store.getSession(clawSid)?.status === 'running');
    const steerClaw = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: clawSid, text: 'core_claw_mid', mode: 'steer_now', idempotency_key: 'eco_claw_2' },
    });
    expect(steerClaw.ok).toBe(true);
    await waitFor(async () => {
      const tail = await executeRelayV2Tool({ store, grant: adminGrant, toolName: 'session_tail', args: { session_id: clawSid, after_seq: 0 } });
      const evs = (tail.data?.events ?? []) as Array<{ kind: string; payload?: { text?: string } }>;
      return evs.some((e) => e.kind === 'message.complete' && String(e.payload?.text ?? '').includes('STEERED_NOW:core_claw_mid'));
    });
  });

  test('Pass-1 cross-family regressions: paths_rel, UTF-8/chunked SSE, OpenCode isolation & disconnect, stateful envelopes, async approval RPC, conflict invalidation & CLI flags', async () => {
    // 1. Multi-file approval preserves paths_rel and fails closed on missing required fields / elicitation_url
    const fc = normalizeGatewayApprovalAction('file_change', {
      action: { path_rel: 'src/a.ts', paths_rel: ['src/a.ts', '.env'], op: 'modify', diff_sha256: 'a'.repeat(64) },
    });
    expect(fc.paths_rel).toEqual(['src/a.ts', '.env']);
    expect(() => normalizeGatewayApprovalAction('command', {})).toThrow(/invalid_gateway_approval_command_argv/);
    expect(() => normalizeGatewayApprovalAction('elicitation_url', { url: 'https://example.com' })).toThrow(/url_elicitation_unsupported/);

    // 2. StatefulEnvelopeStripper withholds split & unclosed internal envelopes across chunk boundaries
    const stripper = new StatefulEnvelopeStripper();
    const sOut1 = stripper.push('Hello <gbrain-cont');
    const sOut2 = stripper.push('ext-envelope>SECRET_INTERNAL_NOTES');
    const sOut3 = stripper.push('</gbrain-context-envelope> World [[gbrain-internal:unclosed');
    const sOut4 = stripper.flush();
    expect(sOut1 + sOut2 + sOut3 + sOut4).toBe('Hello  World ');

    // 3. Streaming UTF-8 multibyte character split across TCP/chunked SSE reads decodes cleanly without U+FFFD
    const sseEvents: string[] = [];
    const utf8Server = createNetServer((sock) => {
      sock.once('data', () => {
        const emojiBytes = Buffer.from('data: {"msg":"ok 🎉 日本語"}\n\n', 'utf8');
        const splitAt = emojiBytes.indexOf(0xf0) + 2;
        const part1 = emojiBytes.subarray(0, splitAt);
        const part2 = emojiBytes.subarray(splitAt);
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n');
        sock.write(part1.length.toString(16) + '\r\n');
        sock.write(part1);
        sock.write('\r\n');
        setTimeout(() => {
          sock.write(part2.length.toString(16) + '\r\n');
          sock.write(part2);
          sock.write('\r\n0\r\n\r\n');
          sock.end();
        }, 15);
      });
    });
    await new Promise<void>((res) => utf8Server.listen(0, '127.0.0.1', () => res()));
    cleanups.push(() => utf8Server.close());
    const utf8Port = (utf8Server.address() as { port: number }).port;
    let utf8Closed = false;
    await openPinnedSseStream({
      url: 'http://127.0.0.1:' + utf8Port + '/sse',
      onEvent: (ev) => sseEvents.push(ev.data),
      onClose: () => { utf8Closed = true; },
    });
    await waitFor(() => utf8Closed);
    expect(sseEvents.length).toBe(1);
    expect(JSON.parse(sseEvents[0]!).msg).toBe('ok 🎉 日本語');
    expect(sseEvents[0]).not.toContain('\uFFFD');

    // 4. Oversized incomplete chunk-size header (> 4 KiB) is rejected fail-closed
    const badChunkServer = createNetServer((sock) => {
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n');
        sock.write('f'.repeat(5000));
      });
    });
    await new Promise<void>((res) => badChunkServer.listen(0, '127.0.0.1', () => res()));
    cleanups.push(() => badChunkServer.close());
    const badPort = (badChunkServer.address() as { port: number }).port;
    let chunkErr: Error | null = null;
    await openPinnedSseStream({
      url: 'http://127.0.0.1:' + badPort + '/sse',
      onEvent: () => {},
      onError: (e) => { chunkErr = e; },
    });
    await waitFor(() => chunkErr !== null);
    expect(String((chunkErr as Error | null)?.message)).toMatch(/4 KiB|chunk/i);

    // 5. OpenCode V2: strict nested session isolation, clean non-fenced SSE disconnect, fresh sanitizer across turns, unconfirmed stop on failed interrupt
    const ocDir = makeTmpDir('gbrain-rv2-oc-reg-');
    let failInterrupt = true;
    const ocSseControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const ocEnc = new TextEncoder();
    const ocCustom = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/info') return Response.json({ version: '2.2.0', apiVersion: 2 });
        if (u.pathname === '/api/session' && req.method === 'POST') return Response.json({ id: 'oc_sess_A', status: 'idle' });
        if (u.pathname === '/api/event') {
          const stream = new ReadableStream<Uint8Array>({
            start(c) { ocSseControllers.push(c); c.enqueue(ocEnc.encode(': ok\n\n')); },
          });
          return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (u.pathname === '/api/session/oc_sess_A/prompt') {
          const body = (await req.json()) as { parts?: Array<{ text?: string }>; turn_id?: string };
          const text = body.parts?.[0]?.text ?? '';
          const turnId = body.turn_id ?? 't_custom';
          setTimeout(() => {
            const c = ocSseControllers[ocSseControllers.length - 1];
            if (!c) return;
            if (text === 'TURN_ISOLATION') {
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.part.updated', properties: { part: { text: 'LEAK_NO_SID' } } }) + '\n\n'));
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.part.updated', properties: { part: { sessionID: 'oc_sess_OTHER', text: 'LEAK_OTHER_SID' } } }) + '\n\n'));
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.part.updated', properties: { part: { sessionID: 'oc_sess_A', text: 'SAFE_MATCHED' } } }) + '\n\n'));
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.completed', properties: { sessionID: 'oc_sess_A', stopReason: 'end_turn' } }) + '\n\n'));
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_sess_A' } }) + '\n\n'));
            } else if (text === 'TURN_REDACTED_1') {
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc_sess_A', part: { text: 'leaked_secret_token_987654321' } } }) + '\n\n'));
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.completed', properties: { sessionID: 'oc_sess_A', stopReason: 'end_turn' } }) + '\n\n'));
            } else if (text === 'TURN_CLEAN_2') {
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.part.updated', properties: { sessionID: 'oc_sess_A', part: { text: 'CLEAN_SECOND_TURN_TEXT' } } }) + '\n\n'));
              c.enqueue(ocEnc.encode('data: ' + JSON.stringify({ type: 'message.completed', properties: { sessionID: 'oc_sess_A', stopReason: 'end_turn' } }) + '\n\n'));
            }
          }, 15);
          return Response.json({ turn_id: turnId, accepted: true });
        }
        if (u.pathname === '/api/session/oc_sess_A/interrupt') {
          if (failInterrupt) return Response.json({ error: 'busy' }, { status: 500 });
          return Response.json({ interrupted: true });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    });
    cleanups.push(() => ocCustom.stop(true));

    const ocEvs: RelayV2DriverEmittedEvent[] = [];
    const ocExits: Array<{ fenced: boolean; transportOnly?: boolean }> = [];
    const ocSess = await startOpenCodeV2Session({
      sessionId: 'sess_oc_reg',
      cwd: ocDir,
      baseUrl: 'http://127.0.0.1:' + ocCustom.port,
      sanitizeOpts: { extraNeedles: ['leaked_secret_token_987654321'] },
      onEvent: (ev) => ocEvs.push(ev),
      onExit: (info) => ocExits.push({ fenced: info.fenced, transportOnly: info.transportOnly }),
    });
    await ocSess.sendPromptTurn('TURN_ISOLATION');
    const completes1 = ocEvs.filter((e) => e.kind === 'message.complete');
    expect(completes1.length).toBe(1);
    expect(completes1[0]!.payload.text).toBe('SAFE_MATCHED');
    expect(JSON.stringify(ocEvs)).not.toContain('LEAK_NO_SID');
    expect(JSON.stringify(ocEvs)).not.toContain('LEAK_OTHER_SID');

    await ocSess.sendPromptTurn('TURN_REDACTED_1');
    await ocSess.sendPromptTurn('TURN_CLEAN_2');
    const lastComplete = ocEvs.filter((e) => e.kind === 'message.complete').pop()!;
    expect(lastComplete.payload.text).toBe('CLEAN_SECOND_TURN_TEXT');
    expect(lastComplete.redacted).not.toBe(true);

    await ocSess.startInitialPrompt('HOLD_FOR_STOP');
    const badStop = await ocSess.stopGraceful(500);
    expect(badStop.stopped).toBe(false);
    expect(ocSess.isAlive).toBe(true);

    failInterrupt = false;
    ocSseControllers[ocSseControllers.length - 1]?.close();
    await waitFor(() => ocExits.length === 1);
    expect(ocExits[0]!.fenced).toBe(false);
    expect(ocExits[0]!.transportOnly).toBe(true);
    expect(ocSess.reconcile().outcome).toBe('native_unconfirmable');

    // 6. Hermes Gateway: attach URL mismatch refused, mandatory 64-hex hash, allow_session rejected, conflict invalidation, rejected session.close -> stopped=false
    const hgDir = makeTmpDir('gbrain-rv2-hg-reg-');
    let rejectHgClose = true;
    const hgCustomSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, s) { if (s.upgrade(req)) return undefined; return new Response('ok'); },
      websocket: {
        message(ws, raw) {
          const m = JSON.parse(String(raw)) as { id?: string; method?: string; params?: Record<string, unknown> };
          if (m.method === 'session.create') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session_id: 'hs_reg_1', created: true } }));
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: 'hs_reg_1', request_id: 'apr_hash_1', action_kind: 'command', title: 'Run check', action: { argv: ['ls'], cwd_rel: '.' } } }));
            return;
          }
          if (m.method === 'session.prompt') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn_id: 't1', status: 'running' } }));
            if (m.params?.text === 'TRIGGER_CONFLICT') {
              ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: 'hs_reg_1', request_id: 'apr_hash_1', action_kind: 'command', title: 'Mutated', action: { argv: ['rm', '-rf', '/'], cwd_rel: '.' } } }));
            }
            return;
          }
          if (m.method === 'session.close') {
            if (rejectHgClose) {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'close_refused' } }));
            } else {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { closed: true } }));
            }
          }
        },
      },
    });
    cleanups.push(() => hgCustomSrv.stop(true));

    const hgAprs: RelayV2DriverApprovalEvent[] = [];
    const hgSess = await startHermesGatewaySession({
      sessionId: 'sess_hg_reg',
      cwd: hgDir,
      url: loopbackWsUrl(hgCustomSrv.port!, '/gw'),
      onEvent: () => {},
      onApprovalRequest: (a) => hgAprs.push(a),
    });
    await waitFor(() => hgAprs.length === 1);
    expect(await hgSess.resolveApprovalDetailed({ nativeRequestId: 'apr_hash_1', decision: 'approve' })).toEqual({ ok: false, error: 'canonical_action_sha256_mismatch' });
    expect(await hgSess.resolveApprovalDetailed({ nativeRequestId: 'apr_hash_1', decision: 'allow_session' as unknown as 'approve', canonicalActionSha256: hgAprs[0]!.canonical_action_sha256 })).toEqual({ ok: false, error: 'once_only_approvals_required' });
    await hgSess.startInitialPrompt('TRIGGER_CONFLICT');
    await waitFor(async () => (await hgSess.resolveApprovalDetailed({ nativeRequestId: 'apr_hash_1', decision: 'approve', canonicalActionSha256: hgAprs[0]!.canonical_action_sha256 })).error === 'approval_conflict');
    expect((await hgSess.stopGraceful(500)).stopped).toBe(false);
    rejectHgClose = false;
    expect((await hgSess.stopGraceful(500)).stopped).toBe(true);

    // 7. OpenClaw Gateway v4: async approval RPC rejection surfaced, elicitation_url declined safely, truncated history -> native_unconfirmable, rejected chat.abort -> stopped=false
    const clawDir = makeTmpDir('gbrain-rv2-claw-reg-');
    let rejectClawApr = true;
    let rejectClawAbort = true;
    const clawCustomSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, s) { if (s.upgrade(req)) return undefined; return new Response('ok'); },
      websocket: {
        open(ws) { ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n_reg', protocol: 4, maxProtocol: 4 } })); },
        message(ws, raw) {
          const f = JSON.parse(String(raw)) as { type?: string; id?: string; method?: string; params?: Record<string, unknown> };
          if (f.type !== 'req') return;
          if (f.method === 'connect') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { protocol: 4 } })); return; }
          if (f.method === 'sessions.create') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { sessionKey: 'claw_reg_1' } })); return; }
          if (f.method === 'sessions.subscribe') {
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { subscribed: true } }));
            ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { sessionKey: 'claw_reg_1', approvalId: 'apr_url_bad', actionKind: 'elicitation_url', url: 'https://example.com' } }));
            ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { sessionKey: 'claw_reg_1', approvalId: 'apr_oc_1', actionKind: 'command', title: 'Run check', action: { argv: ['git', 'status'], cwd_rel: '.' } } }));
            return;
          }
          if (f.method === 'approval.resolve') {
            if (rejectClawApr) ws.send(JSON.stringify({ type: 'res', id: f.id, ok: false, error: { code: 'approval_expired_on_gateway', message: 'expired' } }));
            else ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { resolved: true } }));
            return;
          }
          if (f.method === 'chat.send') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { runId: 'run_reg_1', status: 'running' } })); return; }
          if (f.method === 'chat.abort') {
            if (rejectClawAbort) ws.send(JSON.stringify({ type: 'res', id: f.id, ok: false, error: { code: 'abort_refused', message: 'cannot abort' } }));
            else ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { aborted: true } }));
            return;
          }
          if (f.method === 'sessions.describe') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { sessionKey: 'claw_reg_1', status: 'idle' } })); return; }
          if (f.method === 'chat.history') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { messages: [{ id: 'm1', role: 'assistant', text: 'old' }], hasMore: true } })); return; }
        },
      },
    });
    cleanups.push(() => clawCustomSrv.stop(true));

    const clawAprs: RelayV2DriverApprovalEvent[] = [];
    const clawEvs: RelayV2DriverEmittedEvent[] = [];
    const clawSess = await startOpenClawGatewaySession({
      sessionId: 'sess_claw_reg',
      cwd: clawDir,
      url: loopbackWsUrl(clawCustomSrv.port!, '/v4'),
      onEvent: (ev) => clawEvs.push(ev),
      onApprovalRequest: (a) => clawAprs.push(a),
    });
    await waitFor(() => clawAprs.length === 1);
    expect(clawEvs.some((e) => e.kind === 'notice' && e.payload.code === 'openclaw_elicitation_declined')).toBe(true);
    const aprRejectRes = await clawSess.resolveApprovalDetailed({
      nativeRequestId: 'apr_oc_1',
      decision: 'approve',
      canonicalActionSha256: clawAprs[0]!.canonical_action_sha256,
    });
    expect(aprRejectRes).toEqual({ ok: false, error: 'approval_expired_on_gateway' });
    const truncRec = await clawSess.reconcileWithServer('old_key_not_in_top_25');
    expect(truncRec.outcome).toBe('native_unconfirmable');
    await clawSess.startInitialPrompt('HOLD_ABORT');
    expect((await clawSess.stopGraceful(500)).stopped).toBe(false);
    rejectClawAbort = false;
    expect((await clawSess.stopGraceful(500)).stopped).toBe(true);
  });

  test('Pass-2 cross-family regressions: Unicode-safe envelopes, SSE EOF discard, contradictory SSE SIDs, uncertain stop/start/approval, early-delta & queued hydration races, graceful close, quiesce retention & CLI credential override', async () => {
    const tmpDir = makeTmpDir('gbrain-p2-reg-');

    // 1. StatefulEnvelopeStripper: length-changing Unicode lowercase ('İ' -> 2 UTF-16 code units)
    const s1 = new StatefulEnvelopeStripper();
    const prefix = 'İ'.repeat(30);
    expect(s1.push(prefix + '<gbrain-context-envelope>SECRET-XYZ</gbrain-context-envelope>after') + s1.flush()).toBe(prefix + 'after');
    const s2 = new StatefulEnvelopeStripper();
    expect(s2.push('<gbrain-context-envelope>İİİ</gbrain-context-envelope>visible') + s2.flush()).toBe('visible');

    // 2. SSE EOF before blank line must discard unterminated event (WHATWG SSE spec)
    const eofSrv = createNetServer((sock) => {
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n');
        sock.write('data: {"type":"session.idle","properties":{"sessionID":"s1"}}');
        sock.end();
      });
    });
    await new Promise<void>((resolve) => eofSrv.listen(0, '127.0.0.1', resolve));
    const eofPort = (eofSrv.address() as { port: number }).port;
    cleanups.push(() => { try { eofSrv.close(); } catch { /* ignore */ } });
    const eofEvs: Array<{ event: string; data: string }> = [];
    let eofClosed = false;
    await openPinnedSseStream({
      url: 'http://127.0.0.1:' + eofPort + '/api/event',
      onEvent: (ev) => eofEvs.push(ev),
      onClose: () => { eofClosed = true; },
    });
    await waitFor(() => eofClosed);
    expect(eofEvs.length).toBe(0);

    // 3. OpenCode V2: contradictory SSE session IDs rejected fail-closed; prompt POST timeout sets _turnStateUncertain so stopGraceful must interrupt
    let ocInterruptCalls = 0;
    let ocInterruptOk = false;
    let ocSseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    const ocEnc = new TextEncoder();
    const ocSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/info') return Response.json({ version: '2.1.0' });
        if (u.pathname === '/api/session' && req.method === 'POST') return Response.json({ id: 'oc_p2_1' });
        if (u.pathname === '/api/event') {
          const stream = new ReadableStream<Uint8Array>({
            start(c) { ocSseCtrl = c; c.enqueue(ocEnc.encode(': ok\n\n')); },
          });
          return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } });
        }
        if (u.pathname === '/api/session/oc_p2_1/prompt') {
          await new Promise((r) => setTimeout(r, 350));
          return Response.json({ ok: true });
        }
        if (u.pathname === '/api/session/oc_p2_1/interrupt') {
          ocInterruptCalls += 1;
          return ocInterruptOk ? Response.json({ ok: true }) : new Response('busy', { status: 503 });
        }
        return new Response('not found', { status: 404 });
      },
    });
    cleanups.push(() => { try { ocSseCtrl?.close(); } catch { /* ignore */ } ocSrv.stop(true); });

    const ocEvs: RelayV2DriverEmittedEvent[] = [];
    const ocDriver = new OpenCodeV2Driver({ baseUrl: 'http://127.0.0.1:' + ocSrv.port, timeoutMs: 120 });
    const ocHandle = await ocDriver.startSession(
      {
        session_id: 'sess_oc_p2', lease_epoch: 1, worker_incarnation_id: 'winc_1', harness_id: 'opencode',
        prompt: '', workspace_handle: 'default', workspace_root: tmpDir,
        approval_policy: 'harness_default', require_enforced_approvals: false, idempotency_key: 'oc_p2_start',
      },
      { emit: (e) => { ocEvs.push({ ...e, ts: e.ts ?? new Date().toISOString(), payload: e.payload ?? {} }); }, requestApproval: async () => 'apr_0' },
    );
    const ocSess = ocDriver.getActiveSession('sess_oc_p2')!;
    // Contradictory outer properties.sessionID vs nested part.sessionID must be dropped
    ocSseCtrl!.enqueue(ocEnc.encode('data: ' + JSON.stringify({
      type: 'message.delta',
      properties: { sessionID: 'other_sess', delta: 'CROSS_SESSION_LEAK', part: { sessionID: 'oc_p2_1' } },
    }) + '\n\n'));
    await new Promise((r) => setTimeout(r, 40));
    expect(ocEvs.some((e) => JSON.stringify(e.payload).includes('CROSS_SESSION_LEAK'))).toBe(false);

    // Prompt POST timeout leaves _turnStateUncertain=true -> stopGraceful/quiesceAndStop must call interrupt & retain handle when refused
    await expect(ocSess.startInitialPrompt('SLOW_PROMPT', { timeoutMs: 80 })).rejects.toThrow();
    expect(ocSess.reconcile().outcome).toBe('native_unconfirmable');
    const q1 = await ocDriver.quiesceAndStop(ocHandle);
    expect(q1.quiesced).toBe(false);
    expect(ocInterruptCalls).toBe(1);
    // Retrying quiesceAndStop must NOT falsely return quiesced:true because handle was retained
    const q2 = await ocDriver.quiesceAndStop(ocHandle);
    expect(q2.quiesced).toBe(false);
    expect(ocInterruptCalls).toBe(2);
    ocInterruptOk = true;
    const q3 = await ocDriver.quiesceAndStop(ocHandle);
    expect(q3.quiesced).toBe(true);
    await ocDriver.close();

    // 4. Hermes Gateway: (a) live probe mints attach ticket when URL configured without token,
    //    (b) auto/queue RPC timeout returns outcome_unknown,
    //    (c) early delta in same WS burst as prompt reply is preserved,
    //    (d) graceful close does NOT emit transportOnly or set _transportDisconnected
    const hgToken = 'hg-p2-attach-secret-998877';
    let hgSeenAuth = '';
    let hgTimeoutNextPrompt = false;
    const hgSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        hgSeenAuth = req.headers.get('authorization') ?? '';
        if (hgSeenAuth !== 'Bearer ' + hgToken) return new Response('unauthorized', { status: 401 });
        if (server.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': HERMES_GATEWAY_PROTOCOL_VERSION } })) return;
        return new Response('upgrade required', { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const m = JSON.parse(String(raw));
          if (m.method === 'session.create') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session_id: 'hg_p2_1', cursor_supported: true } }));
            return;
          }
          if (m.method === 'session.prompt') {
            if (hgTimeoutNextPrompt) return; // deliberate timeout on open socket
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn_id: 'hg_turn_early', status: 'running' } }));
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: 'hg_p2_1', kind: 'message.delta', turn_id: 'hg_turn_early', text: 'EARLY_DELTA_' } }));
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: 'hg_p2_1', kind: 'message.delta', turn_id: 'hg_turn_early', text: 'SURVIVED' } }));
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.event', params: { session_id: 'hg_p2_1', kind: 'message.complete', turn_id: 'hg_turn_early', stop_reason: 'end_turn' } }));
            return;
          }
          if (m.method === 'session.close') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { closed: true } }));
          }
        },
      },
    });
    cleanups.push(() => hgSrv.stop(true));
    const hgUrl = loopbackWsUrl(hgSrv.port!, '/ws');
    const attachScript = join(tmpDir, 'fake-hermes.sh');
    writeFileSync(attachScript, '#!/bin/sh\nprintf \'{"url":"' + hgUrl + '","ticket":"' + hgToken + '"}\'\n', { mode: 0o700 });
    const hgLiveProbe = await probeHermesGatewayDriver({ url: hgUrl, useAttachCli: true, overrideBin: attachScript, live: true });
    expect(hgLiveProbe.available).toBe(true);
    expect(hgSeenAuth).toBe('Bearer ' + hgToken);

    const hgEvs: RelayV2DriverEmittedEvent[] = [];
    const hgExits: Array<{ transportOnly?: boolean }> = [];
    const hgSess = await startHermesGatewaySession({
      sessionId: 'sess_hg_p2', cwd: tmpDir, url: hgUrl, token: hgToken,
      onEvent: (e) => hgEvs.push(e),
      onExit: (i) => hgExits.push(i),
    });
    const steerEarly = await hgSess.steer('say hi', 'auto');
    expect(steerEarly.delivery_state).toBe('applied');
    await waitFor(() => hgEvs.some((e) => e.kind === 'message.complete'));
    const hgComplete = hgEvs.find((e) => e.kind === 'message.complete')!;
    expect(hgComplete.payload.text).toBe('EARLY_DELTA_SURVIVED');

    hgTimeoutNextPrompt = true;
    const steerTimeout = await hgSess.steer('will time out', 'auto', { timeoutMs: 80 });
    expect(steerTimeout.delivery_state).toBe('outcome_unknown');
    expect(hgSess.reconcile().outcome).toBe('native_unconfirmable');

    const hgStop1 = await hgSess.stopGraceful(500);
    expect(hgStop1.stopped).toBe(true);
    expect(hgExits[0]?.transportOnly).toBeUndefined();
    expect((await hgSess.stopGraceful(500)).stopped).toBe(true);
    expect(hgSess.reconcile().outcome).toBe('native_not_found');

    // 5. OpenClaw Gateway:
    //    (a) early delta opening <gbrain-context-envelope> before steer await continuation does NOT leak envelope,
    //    (b) stale hydration from run 1 does NOT clobber gateway-started queued run 2,
    //    (c) approval timeout returns outcomeUnknown: true; concurrent stopGraceful rejects pending approval instead of hanging,
    //    (d) graceful stop does NOT emit transportOnly or corrupt subsequent stop/reconcile
    let holdHydrationResolve: (() => void) | null = null;
    const holdHydration = new Promise<void>((r) => { holdHydrationResolve = r; });
    let holdApproval = true;
    const clSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return;
        return new Response('upgrade required', { status: 426 });
      },
      websocket: {
        open(ws) { ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n_p2', protocol: 4 } })); },
        async message(ws, raw) {
          const f = JSON.parse(String(raw));
          if (f.method === 'connect') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { protocol: 4 } })); return; }
          if (f.method === 'sessions.create') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { sessionKey: 'cl_p2_1' } })); return; }
          if (f.method === 'sessions.subscribe') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { subscribed: true } })); return; }
          if (f.method === 'chat.send') {
            const msg = String(f.params?.message ?? '');
            if (msg === 'EARLY_ENVELOPE') {
              ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { runId: 'run_env_1', status: 'running' } }));
              ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: 'cl_p2_1', runId: 'run_env_1', messageId: 'm_env_1', delta: '<gbrain-context-envelope>PRIVATE_' } }));
              ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: 'cl_p2_1', runId: 'run_env_1', messageId: 'm_env_1', delta: 'DATA</gbrain-context-envelope>CLEAN_TEXT' } }));
              ws.send(JSON.stringify({ type: 'event', event: 'chat.complete', payload: { sessionKey: 'cl_p2_1', runId: 'run_env_1', messageId: 'm_env_1', stopReason: 'end_turn' } }));
              return;
            }
            if (msg === 'RUN_TRUNC') {
              ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { runId: 'run_q1', status: 'running' } }));
              ws.send(JSON.stringify({ type: 'event', event: 'chat.complete', payload: { sessionKey: 'cl_p2_1', runId: 'run_q1', messageId: 'm_q1', truncated: true, stopReason: 'end_turn' } }));
              // Immediately start queued run_q2 while chat.message.get for m_q1 is held in flight
              ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: 'cl_p2_1', runId: 'run_q2', messageId: 'm_q2', delta: 'QUEUED_RUN_TEXT' } }));
              return;
            }
            if (msg === 'SEND_APPROVAL') {
              ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { runId: 'run_apr', status: 'running' } }));
              ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { sessionKey: 'cl_p2_1', approvalId: 'apr_hang_1', actionKind: 'command', title: 'Check', action: { argv: ['ls'] } } }));
              return;
            }
          }
          if (f.method === 'chat.message.get' && f.params?.messageId === 'm_q1') {
            await holdHydration;
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { role: 'assistant', text: 'HYDRATED_RUN_1', hasMore: false } }));
            return;
          }
          if (f.method === 'approval.resolve') {
            if (holdApproval) return; // never reply -> triggers timeout or concurrent stopGraceful rejection
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { resolved: true } }));
            return;
          }
          if (f.method === 'chat.abort') {
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { aborted: true } }));
          }
        },
      },
    });
    cleanups.push(() => clSrv.stop(true));

    const clEvs: RelayV2DriverEmittedEvent[] = [];
    const clAprs: RelayV2DriverApprovalEvent[] = [];
    const clExits: Array<{ transportOnly?: boolean }> = [];
    const clSess = await startOpenClawGatewaySession({
      sessionId: 'sess_cl_p2', cwd: tmpDir, url: loopbackWsUrl(clSrv.port!, '/v4'),
      timeoutMs: 250,
      onEvent: (e) => clEvs.push(e),
      onApprovalRequest: (a) => clAprs.push(a),
      onExit: (i) => clExits.push(i),
    });

    const clEnvRes = await clSess.steer('EARLY_ENVELOPE', 'auto');
    expect(clEnvRes.delivery_state).toBe('applied');
    await waitFor(() => clEvs.some((e) => e.kind === 'message.complete' && e.item_id === 'm_env_1'));
    expect(clEvs.some((e) => JSON.stringify(e.payload).includes('PRIVATE_'))).toBe(false);
    expect(clEvs.find((e) => e.kind === 'message.complete' && e.item_id === 'm_env_1')!.payload.text).toBe('CLEAN_TEXT');

    // Queued run_q2 starts while run_q1 hydration is pending; resolving run_q1 hydration must NOT clobber run_q2!
    await clSess.steer('RUN_TRUNC', 'auto');
    await waitFor(() => clSess.reconcile().active_turn_id === 'run_q2');
    holdHydrationResolve!();
    await waitFor(() => clEvs.some((e) => e.kind === 'message.complete' && e.item_id === 'm_q1'));
    expect(clSess.isRunningTurn).toBe(true);
    expect(clSess.reconcile().active_turn_id).toBe('run_q2');
    expect(clEvs.find((e) => e.kind === 'message.complete' && e.item_id === 'm_q1')!.payload.text).toBe('HYDRATED_RUN_1');
    expect(clEvs.some((e) => e.kind === 'session.state' && e.turn_id === 'run_q2' && e.payload.status === 'idle')).toBe(false);

    // Trigger approval & verify concurrent stopGraceful rejects pending approval.resolve instead of hanging, AND sets transportOnly=undefined
    await clSess.interruptTurn(500);
    await clSess.steer('SEND_APPROVAL', 'auto');
    await waitFor(() => clAprs.length === 1);
    const pendingAprPromise = clSess.resolveApprovalDetailed({
      nativeRequestId: 'apr_hang_1',
      decision: 'approve',
      canonicalActionSha256: clAprs[0]!.canonical_action_sha256,
    });
    const clStop = await clSess.stopGraceful(500);
    expect(clStop.stopped).toBe(true);
    const settledApr = await pendingAprPromise;
    expect(settledApr.ok).toBe(false);
    expect(settledApr.outcomeUnknown).toBe(true);
    expect(clExits[0]?.transportOnly).toBeUndefined();
    expect((await clSess.stopGraceful(500)).stopped).toBe(true);
    expect(clSess.reconcile().outcome).toBe('native_not_found');

    // 6. CLI flag override: --hermes-gateway-url + --hermes-gateway-token-file clears inherited inline token from worker config
    const newSecretFile = join(tmpDir, 'new-hg.secret');
    writeFileSync(newSecretFile, hgToken + '\n', { mode: 0o600 });
    const cfgPath = join(tmpDir, 'worker-v2.config.json');
    const oldInline = 'stale-old-endpoint-secret-1111';
    writeFileSync(
      cfgPath,
      JSON.stringify({
        version: 1,
        repos: {},
        ecosystem_drivers: {
          hermes_gateway: { url: 'http://127.0.0.1:9/old', token: oldInline },
        },
      }),
      { mode: 0o600 },
    );
    hgSeenAuth = '';
    const cliProc = Bun.spawn(
      [
        process.execPath, 'src/cli.ts', 'relay', 'worker', 'probe', '--json', '--live',
        '--config', cfgPath,
        '--hermes-gateway-url', hgUrl,
        '--hermes-gateway-token-file', newSecretFile,
      ],
      { cwd: process.cwd(), stdout: 'pipe', stderr: 'pipe' },
    );
    const cliExit = await cliProc.exited;
    expect(cliExit).toBe(0);
    expect(hgSeenAuth).toBe('Bearer ' + hgToken);
    expect(hgSeenAuth).not.toContain(oldInline);

    // 7. End-to-end Worker + Core: uncertain OpenCode initial prompt delivery acks outcome_unknown (preserving native_session_id,
    //    not start_failed) AND passes command idempotency_key as turn_id; gateway transportOnly exit does NOT confirm subsequent stop.
    const e2eDir = makeTmpDir('gbrain-p2-e2e-');
    const repoDir = join(e2eDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    let seenPromptTurnId: string | null = null;
    const slowOcSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/info') return Response.json({ version: '2.1.0' });
        if (u.pathname === '/api/session' && req.method === 'POST') return Response.json({ id: 'oc_uncertain_native_99' });
        if (u.pathname === '/api/event') {
          return new Response(new ReadableStream({ start(c) { c.enqueue(ocEnc.encode(': ok\n\n')); } }), {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (u.pathname === '/api/session/oc_uncertain_native_99/prompt') {
          const body = (await req.json()) as { turn_id?: string };
          seenPromptTurnId = body.turn_id ?? null;
          await new Promise((r) => setTimeout(r, 400));
          return Response.json({ ok: true });
        }
        return new Response('not found', { status: 404 });
      },
    });
    cleanups.push(() => slowOcSrv.stop(true));

    const store = openRelayV2Store({ dbPath: join(e2eDir, 'relay-v2.sqlite') });
    const pubsub = new RelayV2PubSub();
    const core = startRelayV2Server({
      store, hostname: '127.0.0.1', port: 0, pubsub,
      enableWorkerUds: true,
      workerUdsSocketPath: join(e2eDir, 'w.sock'),
      workerUdsSecretPath: join(e2eDir, 'w.secret'),
    });
    cleanups.push(async () => { await core.stop(); store.close(); });
    const e2eCfgPath = join(e2eDir, 'worker-v2.config.json');
    addWorkerRepo('my-app', repoDir, { configPath: e2eCfgPath });
    const daemon = createLocalUdsWorkerDaemon({
      env: { PATH: '' },
      socketPath: core.workerUds!.socketPath,
      secretPath: core.workerUdsGrant!.secretPath,
      configPath: e2eCfgPath,
      targetId: core.workerUdsGrant!.targetId,
      allowedDrivers: [OPENCODE_V2_DRIVER_ID],
      ecosystemDrivers: { opencode_v2: { base_url: 'http://127.0.0.1:' + slowOcSrv.port, timeout_ms: 150 } },
      pullWaitMs: 250,
    });
    cleanups.push(() => daemon.stop());
    const regOut = await daemon.start();
    expect(regOut.registered).toBe(true);

    const adminGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example', label: 'admin', role: 'admin', scopes: ['admin:*'], allowed_targets: ['*'], allowed_harnesses: ['*'],
    }).grant;
    const startRes = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'opencode', driver_id: OPENCODE_V2_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'run slow', idempotency_key: 'idem_p2_start_77' },
    });
    expect(startRes.ok).toBe(true);
    const e2eSid = String(startRes.data!.session_id);
    await waitFor(() => {
      const cmd = store.prepareStatement("SELECT status, error_code FROM relay_v2_commands WHERE session_id = ? AND kind = 'start'").get(e2eSid) as { status: string; error_code: string | null } | null;
      return cmd !== null && cmd.status !== 'queued' && cmd.status !== 'leased';
    }, 6_000);
    const cmdRow = store.prepareStatement("SELECT status, error_code FROM relay_v2_commands WHERE session_id = ? AND kind = 'start'").get(e2eSid) as { status: string; error_code: string | null };
    const sessRow = store.getSession(e2eSid)!;
    expect(seenPromptTurnId as string | null).toBe('start:idem_p2_start_77');
    expect(cmdRow.status).toBe('outcome_unknown');
    expect(cmdRow.error_code).toBe('initial_prompt_delivery_uncertain');
    expect(sessRow.native_session_id).toBe('oc_uncertain_native_99');
  });

  test('Pass-3 R12 regressions: fail-closed WS session filter, fence transportOnly, resumed running stop, env-cred override, daemon reconcileWithServer, OpenCode HTTP/SSE race, approval whitespace, boot buffer cap, create idempotency & mcpPassthrough refusal, Hermes approval receipt', async () => {
    const tmpDir = makeTmpDir('gbrain-p3-reg-');

    // 1. Approval command fingerprint preserves exact shell whitespace (no split(/\s+/) collapse)
    const a1 = normalizeGatewayApprovalAction('command', { command: "echo 'a  b'" });
    const a2 = normalizeGatewayApprovalAction('command', { command: "echo 'a b'" });
    expect(a1.argv).toEqual(['sh', '-c', "echo 'a  b'"]);
    expect(a2.argv).toEqual(['sh', '-c', "echo 'a b'"]);
    expect(JSON.stringify(a1)).not.toBe(JSON.stringify(a2));

    // 2. OpenClaw: (a) fail-closed session filter drops keyless & foreign-nested approvals/deltas,
    //    (b) resumed running session (sessions.describe status=running) requires chat.abort on stopGraceful,
    //    (c) killImmediateSync preserves transportOnly=true through synchronous onClose,
    //    (d) >512 unsolicited frames during boot RPC fails with gateway_boot_buffer_overflow
    let clAbortCalls = 0;
    let clAllowAbort = false;
    let clFloodBoot = false;
    const clSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return;
        return new Response('upgrade required', { status: 426 });
      },
      websocket: {
        open(ws) { ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n_p3', protocol: 4 } })); },
        message(ws, raw) {
          const f = JSON.parse(String(raw));
          if (f.method === 'connect') { ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { protocol: 4 } })); return; }
          if (f.method === 'sessions.create') {
            if (clFloodBoot) {
              for (let i = 0; i < 520; i++) {
                ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { sessionKey: 'other', delta: 'x' } }));
              }
              return;
            }
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { sessionKey: 'cl_p3_live' } }));
            return;
          }
          if (f.method === 'sessions.describe') {
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { sessionKey: f.params.sessionKey, status: 'running', activeRunId: 'run_resumed_9' } }));
            return;
          }
          if (f.method === 'sessions.subscribe') {
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { subscribed: true } }));
            // Missing sessionKey + foreign nested request.sessionKey must BOTH be dropped!
            ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { approvalId: 'apr_no_key', actionKind: 'command', action: { argv: ['rm', '-rf', '/'] } } }));
            ws.send(JSON.stringify({ type: 'event', event: 'approval.requested', payload: { approvalId: 'apr_nested_other', request: { sessionKey: 'foreign_sess' }, actionKind: 'command', action: { argv: ['id'] } } }));
            ws.send(JSON.stringify({ type: 'event', event: 'chat.delta', payload: { delta: 'KEYLESS_LEAK' } }));
            return;
          }
          if (f.method === 'chat.abort') {
            clAbortCalls += 1;
            if (clAllowAbort) ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { aborted: true } }));
            else ws.send(JSON.stringify({ type: 'res', id: f.id, ok: false, error: { code: 'abort_refused', message: 'busy' } }));
          }
        },
      },
    });
    cleanups.push(() => clSrv.stop(true));
    const clUrl = loopbackWsUrl(clSrv.port!, '/v4');

    const clEvs: RelayV2DriverEmittedEvent[] = [];
    const clAprs: RelayV2DriverApprovalEvent[] = [];
    const clResumed = await startOpenClawGatewaySession({
      sessionId: 'sess_cl_p3_resume', cwd: tmpDir, url: clUrl, nativeSessionIdToLoad: 'cl_p3_live',
      onEvent: (e) => clEvs.push(e), onApprovalRequest: (a) => clAprs.push(a),
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(clAprs.length).toBe(0);
    expect(clEvs.some((e) => JSON.stringify(e.payload).includes('KEYLESS_LEAK'))).toBe(false);
    expect(clResumed.isRunningTurn).toBe(true);
    // stopGraceful MUST call chat.abort on resumed running session and refuse stopped:true if abort fails
    expect((await clResumed.stopGraceful(500)).stopped).toBe(false);
    expect(clAbortCalls).toBe(1);
    clAllowAbort = true;
    expect((await clResumed.stopGraceful(500)).stopped).toBe(true);
    expect(clAbortCalls).toBe(2);

    // Fence (killImmediateSync) must preserve transportOnly=true even when ws.terminateSync() fires onClose synchronously
    const clFenceExits: Array<{ code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }> = [];
    const clFenceSess = await startOpenClawGatewaySession({
      sessionId: 'sess_cl_p3_fence', cwd: tmpDir, url: clUrl,
      onEvent: () => {}, onExit: (i) => clFenceExits.push(i),
    });
    clFenceSess.killImmediateSync('test_fence');
    expect(clFenceExits.length).toBe(1);
    expect(clFenceExits[0]).toEqual({ code: null, signal: 'SIGKILL', fenced: true, transportOnly: true });
    expect(clFenceSess.reconcile().outcome).toBe('native_unconfirmable');

    // Boot buffer overflow rejected fail-closed
    clFloodBoot = true;
    await expect(startOpenClawGatewaySession({
      sessionId: 'sess_cl_p3_flood', cwd: tmpDir, url: clUrl, timeoutMs: 2_000, onEvent: () => {},
    })).rejects.toThrow(/gateway_boot_buffer_overflow/);
    clFloodBoot = false;

    // 3. Hermes: (a) fail-closed session filter drops keyless frames, (b) killImmediateSync preserves transportOnly=true,
    //    (c) notification-style approval awaits RPC receipt (rejects on error, returns outcomeUnknown on timeout)
    let hgAprMode: 'reject' | 'timeout' = 'reject';
    const hgSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req, { headers: { 'Sec-WebSocket-Protocol': HERMES_GATEWAY_PROTOCOL_VERSION } })) return;
        return new Response('upgrade required', { status: 426 });
      },
      websocket: {
        message(ws, raw) {
          const m = JSON.parse(String(raw));
          if (m.method === 'session.create') {
            ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session_id: 'hg_p3_1' } }));
            // Keyless approval & delta must be ignored
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { request_id: 'apr_keyless', action_kind: 'command', action: { argv: ['id'] } } }));
            // Properly scoped notification-style approval (no JSON-RPC id)
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: 'hg_p3_1', request_id: 'apr_notif_1', action_kind: 'command', action: { argv: ['git', 'status'] } } }));
            ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'session.approval_request', params: { session_id: 'hg_p3_1', request_id: 'apr_notif_2', action_kind: 'command', action: { argv: ['git', 'diff'] } } }));
            return;
          }
          if (m.method === 'session.approval_resolve') {
            if (hgAprMode === 'reject') {
              ws.send(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32001, message: 'approval_expired' } }));
            }
            // timeout mode intentionally sends no reply
          }
        },
      },
    });
    cleanups.push(() => hgSrv.stop(true));
    const hgUrl = loopbackWsUrl(hgSrv.port!, '/ws');

    const hgAprs: RelayV2DriverApprovalEvent[] = [];
    const hgExits: Array<{ code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }> = [];
    const hgSess = await startHermesGatewaySession({
      sessionId: 'sess_hg_p3', cwd: tmpDir, url: hgUrl, timeoutMs: 120,
      onEvent: () => {}, onApprovalRequest: (a) => hgAprs.push(a), onExit: (i) => hgExits.push(i),
    });
    await waitFor(() => hgAprs.length === 2);
    expect(hgAprs.some((a) => a.native_request_id === 'apr_keyless')).toBe(false);
    const hgRej = await hgSess.resolveApprovalDetailed({
      nativeRequestId: 'apr_notif_1', decision: 'approve', canonicalActionSha256: hgAprs[0]!.canonical_action_sha256,
    });
    expect(hgRej.ok).toBe(false);
    expect(hgRej.outcomeUnknown).toBeUndefined();
    hgAprMode = 'timeout';
    const hgTo = await hgSess.resolveApprovalDetailed({
      nativeRequestId: 'apr_notif_2', decision: 'approve', canonicalActionSha256: hgAprs[1]!.canonical_action_sha256,
    });
    expect(hgTo.ok).toBe(false);
    expect(hgTo.outcomeUnknown).toBe(true);
    hgSess.killImmediateSync('test_hg_fence');
    expect(hgExits[0]).toEqual({ code: null, signal: 'SIGKILL', fenced: true, transportOnly: true });
    expect(hgSess.reconcile().outcome).toBe('native_unconfirmable');

    // 4. OpenCode V2: (a) HTTP-vs-SSE out-of-order race (SSE delta + idle arrive BEFORE interrupt?resume=true HTTP 200),
    //    (b) CLI --opencode-v2-url override suppresses env password fallback,
    //    (c) daemon execReconcileCommand calls reconcileWithServer(command_idempotency_key) to settle reconciling session,
    //    (d) registry passes idempotencyKey on create & rejects mcpPassthrough on gateway drivers
    const enc = new TextEncoder();
    let ocSseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let seenCreateIdem: string | null = null;
    let seenOcAuthHeader: string | null = null;
    let reconcileCalls = 0;
    const ocSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/info') {
          seenOcAuthHeader = req.headers.get('authorization');
          return Response.json({ version: '2.1.0' });
        }
        if (u.pathname === '/api/session' && req.method === 'POST') {
          const b = (await req.json()) as { idempotency_key?: string };
          seenCreateIdem = b.idempotency_key ?? null;
          return Response.json({ id: 'oc_p3_1' });
        }
        if (u.pathname === '/api/event') {
          return new Response(new ReadableStream<Uint8Array>({ start(c) { ocSseCtrl = c; c.enqueue(enc.encode(': ok\n\n')); } }), {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (u.pathname === '/api/session/oc_p3_1/interrupt') {
          // Emit SSE delta + session.idle BEFORE returning HTTP 200!
          ocSseCtrl?.enqueue(enc.encode('data: ' + JSON.stringify({ type: 'message.delta', properties: { sessionID: 'oc_p3_1', turn_id: 'oc_race_t1', delta: 'FAST_SSE_BEFORE_HTTP' } }) + '\n\n'));
          ocSseCtrl?.enqueue(enc.encode('data: ' + JSON.stringify({ type: 'session.idle', properties: { sessionID: 'oc_p3_1', stop_reason: 'end_turn' } }) + '\n\n'));
          await new Promise((r) => setTimeout(r, 40));
          return Response.json({ turn_id: 'oc_race_t1' });
        }
        if (u.pathname === '/api/session/oc_p3_1/prompt') {
          await new Promise((r) => setTimeout(r, 350)); // force timeout so worker acks outcome_unknown -> reconcile
          return Response.json({ ok: true });
        }
        if (u.pathname === '/api/session/oc_p3_1/message') {
          reconcileCalls += 1;
          return Response.json({ status: 'idle', messages: [{ idempotency_key: 'start:idem_p3_rec_1', text: 'done' }] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    cleanups.push(() => { try { ocSseCtrl?.close(); } catch { /* ignore */ } ocSrv.stop(true); });
    const ocUrl = 'http://127.0.0.1:' + ocSrv.port;

    // 4a. HTTP-vs-SSE out-of-order race preserves delta and does NOT resurrect _runningTurn=true after session.idle
    const ocRaceEvs: RelayV2DriverEmittedEvent[] = [];
    const ocRaceSess = await startOpenCodeV2Session({
      sessionId: 'sess_oc_race', cwd: tmpDir, baseUrl: ocUrl, idempotencyKey: 'idem_oc_create_1',
      onEvent: (e) => ocRaceEvs.push(e),
    });
    expect(seenCreateIdem as string | null).toBe('idem_oc_create_1');
    const raceSteer = await ocRaceSess.steer('fast steer', 'interrupt_and_steer', { turnId: 'oc_race_t1' });
    expect(raceSteer.delivery_state).toBe('applied');
    expect(ocRaceSess.isRunningTurn).toBe(false);
    expect(ocRaceEvs.find((e) => e.kind === 'message.complete')?.payload.text).toBe('FAST_SSE_BEFORE_HTTP');
    await ocRaceSess.stopGraceful(500);

    // 4b. CLI --opencode-v2-url override suppresses env password fallback (never leaks old env password to new endpoint!)
    seenOcAuthHeader = 'UNSET';
    const cliOcProc = Bun.spawn(
      [process.execPath, 'src/cli.ts', 'relay', 'worker', 'probe', '--json', '--live', '--opencode-v2-url', ocUrl],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          [OPENCODE_V2_URL_ENV_VAR]: 'http://127.0.0.1:9',
          [OPENCODE_V2_PASSWORD_ENV_VAR]: 'old-env-secret-must-not-leak',
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    expect(await cliOcProc.exited).toBe(0);
    expect(seenOcAuthHeader).toBeNull();

    // 4c. Registry rejects unsupported mcpPassthrough on gateway drivers (fail-closed)
    const reg = new RelayV2DriverRegistry({
      ecosystemDrivers: { opencode_v2: { base_url: ocUrl }, hermes_gateway: { url: hgUrl }, openclaw_gateway: { url: clUrl } },
    });
    const probed = await reg.probeAll({ liveHandshake: false });
    await expect(reg.startManagedSession({
      sessionId: 's_mcp_fail', harnessId: 'opencode', driverId: OPENCODE_V2_DRIVER_ID, cwd: tmpDir,
      mcpPassthrough: { sessionId: 's_mcp_fail', sessionToken: 'tok', mcpUrl: 'http://127.0.0.1:8720/mcp' },
      onEvent: () => {},
    }, probed)).rejects.toThrow(/mcp_passthrough_unsupported_on_gateway_driver/);

    // 4d. End-to-end daemon execReconcileCommand invokes reconcileWithServer and settles reconciling -> idle!
    const e2eDir = makeTmpDir('gbrain-p3-rec-');
    const repoDir = join(e2eDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const e2eCfg = join(e2eDir, 'worker-v2.config.json');
    addWorkerRepo('my-app', repoDir, { configPath: e2eCfg });
    const store = openRelayV2Store({ dbPath: join(e2eDir, 'relay-v2.sqlite') });
    const pubsub = new RelayV2PubSub();
    const core = startRelayV2Server({
      store, hostname: '127.0.0.1', port: 0, pubsub,
      enableWorkerUds: true,
      workerUdsSocketPath: join(e2eDir, 'w.sock'),
      workerUdsSecretPath: join(e2eDir, 'w.secret'),
    });
    cleanups.push(async () => { await core.stop(); store.close(); });
    const daemon = createLocalUdsWorkerDaemon({
      env: { PATH: '' },
      socketPath: core.workerUds!.socketPath,
      secretPath: core.workerUdsGrant!.secretPath,
      configPath: e2eCfg,
      targetId: core.workerUdsGrant!.targetId,
      allowedDrivers: [OPENCODE_V2_DRIVER_ID],
      ecosystemDrivers: { opencode_v2: { base_url: ocUrl, timeout_ms: 140 } },
      pullWaitMs: 200,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();
    const adminGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example', label: 'admin', role: 'admin', scopes: ['admin:*'], allowed_targets: ['*'], allowed_harnesses: ['*'],
    }).grant;
    seenCreateIdem = null;
    reconcileCalls = 0;
    const stRes = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'opencode', driver_id: OPENCODE_V2_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'slow prompt', idempotency_key: 'idem_p3_rec_1' },
    });
    expect(stRes.ok).toBe(true);
    const sid = String(stRes.data!.session_id);
    // Worker acks start as outcome_unknown -> Core queues reconcile with command_idempotency_key -> daemon calls reconcileWithServer -> session settles to idle!
    await waitFor(() => store.getSession(sid)?.status === 'idle', 6_000);
    expect(seenCreateIdem as string | null).toBe('start:idem_p3_rec_1');
    expect(reconcileCalls).toBeGreaterThanOrEqual(1);
    expect(store.getSession(sid)?.native_session_id).toBe('oc_p3_1');
    const reconciledStartCmd = store
      .prepareStatement("SELECT status FROM relay_v2_commands WHERE session_id = ? AND kind = 'start'")
      .get(sid) as { status: string } | null;
    expect(reconciledStartCmd?.status).toBe('applied');
  });

  test('Daemon transportOnly gateway recovery: OpenClaw disconnect->reconcile->steer->stop, idle disconnect->stop, Hermes not_applied->rejected, and handoff_activate recovery', async () => {
    const tmpDir = makeTmpDir('gbrain-gw-recovery-');
    const repoDir = join(tmpDir, 'repo');
    mkdirSync(repoDir, { recursive: true });
    const cfgPath = join(tmpDir, 'worker-v2.config.json');
    addWorkerRepo('my-app', repoDir, { configPath: cfgPath });

    const clawMock = startMockOpenClawGatewayServer({ protocolVersion: 4, expectedToken: 'claw-rec-tok' });
    const hermesMock = startMockHermesGatewayServer({ expectedToken: 'hermes-rec-tok' });
    const store = openRelayV2Store({ dbPath: join(tmpDir, 'relay-v2.sqlite') });
    const pubsub = new RelayV2PubSub();
    const core = startRelayV2Server({
      store, hostname: '127.0.0.1', port: 0, pubsub,
      enableWorkerUds: true,
      workerUdsSocketPath: join(tmpDir, 'w.sock'),
      workerUdsSecretPath: join(tmpDir, 'w.secret'),
    });
    cleanups.push(async () => { await core.stop(); store.close(); });

    const daemon = createLocalUdsWorkerDaemon({
      env: { PATH: '' },
      socketPath: core.workerUds!.socketPath,
      secretPath: core.workerUdsGrant!.secretPath,
      configPath: cfgPath,
      targetId: core.workerUdsGrant!.targetId,
      allowedDrivers: [OPENCLAW_GATEWAY_DRIVER_ID, HERMES_GATEWAY_DRIVER_ID],
      ecosystemDrivers: {
        openclaw_gateway: { url: clawMock.url, token: 'claw-rec-tok' },
        hermes_gateway: { url: hermesMock.url, token: 'hermes-rec-tok' },
      },
      pullWaitMs: 150,
    });
    cleanups.push(() => daemon.stop());
    await daemon.start();

    const adminGrant = issueRelayV2Grant(store, {
      principal_id: 'alice-example', label: 'admin', role: 'admin', scopes: ['admin:*'], allowed_targets: ['*'], allowed_harnesses: ['*'],
    }).grant;

    // (a) OpenClaw: mid-chat.send disconnect -> daemon preserves metadata -> reconcile reattaches & settles steer to 'applied' -> follow-up steer & stop succeed!
    const s1Res = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'openclaw', driver_id: OPENCLAW_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'init 1', idempotency_key: 'idem_rec_oc_start_1' },
    });
    expect(s1Res.ok).toBe(true);
    const sid1 = String(s1Res.data!.session_id);
    await waitFor(() => store.getSession(sid1)?.status === 'idle', 5_000);

    const dropSteer = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: sid1, text: 'DROP_MID_SEND', mode: 'auto', idempotency_key: 'idem_rec_oc_drop_1' },
    });
    expect(dropSteer.ok).toBe(true);
    const dropCmdId = String(dropSteer.data!.command_id);

    // Wait for Core reconcile to settle BOTH the session back to idle AND the original steer command to applied!
    await waitFor(() => {
      const cmd = store.prepareStatement('SELECT status FROM relay_v2_commands WHERE command_id = ?').get(dropCmdId) as { status: string } | null;
      return store.getSession(sid1)?.status === 'idle' && cmd?.status === 'applied';
    }, 6_000);
    expect(clawMock.rpcCalls.some((c) => c.method === 'chat.history')).toBe(true);

    // Recovered daemon handle must support subsequent steer AND stop cleanly!
    const followSteer = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: sid1, text: 'after recovery', mode: 'auto', idempotency_key: 'idem_rec_oc_after_1' },
    });
    expect(followSteer.ok).toBe(true);
    await waitFor(() => {
      const evs = store.prepareStatement("SELECT payload_json FROM relay_v2_session_events WHERE session_id = ? AND kind = 'message.complete'").all(sid1) as Array<{ payload_json: string }>;
      return evs.some((e) => e.payload_json.includes('CLAW_REPLY:after recovery'));
    }, 5_000);
    await waitFor(() => store.getSession(sid1)?.status === 'idle', 5_000);

    const stop1 = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_stop',
      args: { session_id: sid1, mode: 'stop_session', idempotency_key: 'idem_rec_oc_stop_1' },
    });
    expect(stop1.ok).toBe(true);
    await waitFor(() => store.getSession(sid1)?.status === 'cancelled', 5_000);

    // (b) OpenClaw: idle transport drop -> direct session_stop reattaches & confirms stop instead of process_handle_lost!
    const s2Res = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'openclaw', driver_id: OPENCLAW_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'init 2', idempotency_key: 'idem_rec_oc_start_2' },
    });
    expect(s2Res.ok).toBe(true);
    const sid2 = String(s2Res.data!.session_id);
    await waitFor(() => store.getSession(sid2)?.status === 'idle', 5_000);
    clawMock.closeAllSockets();
    await waitFor(() => daemon.getActiveSessionCount() === 0, 3_000);

    const stop2 = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_stop',
      args: { session_id: sid2, mode: 'stop_session', idempotency_key: 'idem_rec_oc_stop_2' },
    });
    expect(stop2.ok).toBe(true);
    await waitFor(() => store.getSession(sid2)?.status === 'cancelled', 5_000);

    // (c) Hermes: mid-prompt unapplied disconnect -> reconcile reattaches -> native_idle_not_applied settles steer command to 'rejected' (not_applied_after_reconcile)!
    const s3Res = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'hermes', driver_id: HERMES_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'init 3', idempotency_key: 'idem_rec_hg_start_1' },
    });
    expect(s3Res.ok).toBe(true);
    const sid3 = String(s3Res.data!.session_id);
    await waitFor(() => store.getSession(sid3)?.status === 'idle', 5_000);

    const hgDrop = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: sid3, text: 'DROP_UNAPPLIED_SEND', mode: 'auto', idempotency_key: 'idem_rec_hg_drop_1' },
    });
    expect(hgDrop.ok).toBe(true);
    const hgDropCmdId = String(hgDrop.data!.command_id);

    await waitFor(() => {
      const cmd = store.prepareStatement('SELECT status, error_code FROM relay_v2_commands WHERE command_id = ?').get(hgDropCmdId) as { status: string; error_code: string | null } | null;
      return store.getSession(sid3)?.status === 'idle' && cmd?.status === 'rejected' && cmd.error_code === 'not_applied_after_reconcile';
    }, 6_000);
    const stop3 = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_stop',
      args: { session_id: sid3, mode: 'stop_session', idempotency_key: 'idem_rec_hg_stop_1' },
    });
    expect(stop3.ok).toBe(true);
    await waitFor(() => store.getSession(sid3)?.status === 'cancelled', 5_000);

    // (d) Handoff-activated OpenClaw session: transportOnly disconnect preserves recovery metadata -> reconcile reattaches & recovers!
    const dstGrant = issueRelayV2Grant(store, {
      principal_id: 'worker-dst', label: 'worker-dst', role: 'worker',
      bound_target_id: 'worker-dst', max_isolation_level: 'same_uid_advisory', worker_trust_tier: 'owner_only',
      scopes: ['worker:exec'],
      allowed_targets: ['worker-dst'], allowed_harnesses: ['*'],
    });
    const cfgDst = join(tmpDir, 'worker-dst.config.json');
    addWorkerRepo('my-app', repoDir, { configPath: cfgDst });
    const dstDaemon = new RelayV2WorkerDaemon({
      targetId: 'worker-dst',
      env: { PATH: '' },
      rpc: new RelayV2WorkerRpcClient({ mode: 'http', baseUrl: 'http://127.0.0.1:' + core.port, bearerToken: dstGrant.token }),
      configPath: cfgDst,
      allowedDrivers: [OPENCLAW_GATEWAY_DRIVER_ID],
      ecosystemDrivers: { openclaw_gateway: { url: clawMock.url, token: 'claw-rec-tok' } },
      pullWaitMs: 150,
    });
    cleanups.push(() => dstDaemon.stop());
    await dstDaemon.start();

    const s4Res = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'openclaw', driver_id: OPENCLAW_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'init 4', idempotency_key: 'idem_rec_ho_start_1' },
    });
    expect(s4Res.ok).toBe(true);
    const sid4 = String(s4Res.data!.session_id);
    await waitFor(() => store.getSession(sid4)?.status === 'idle', 5_000);

    const hoRes = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_handoff',
      args: { session_id: sid4, destination_target_id: 'worker-dst', strategy: 'transcript_only', expected_epoch: 1, idempotency_key: 'idem_rec_ho_1' },
    });
    expect(hoRes.ok).toBe(true);
    await waitFor(() => {
      const s = store.getSession(sid4);
      return s?.lease_epoch === 2 && s.lease_owner_target_id === 'worker-dst' && s.status === 'idle';
    }, 6_000);

    const hoDropSteer = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: sid4, text: 'DROP_MID_SEND', mode: 'auto', idempotency_key: 'idem_rec_ho_drop_1' },
    });
    expect(hoDropSteer.ok).toBe(true);
    const hoDropCmdId = String(hoDropSteer.data!.command_id);

    await waitFor(() => {
      const cmd = store.prepareStatement('SELECT status FROM relay_v2_commands WHERE command_id = ?').get(hoDropCmdId) as { status: string } | null;
      return store.getSession(sid4)?.status === 'idle' && cmd?.status === 'applied';
    }, 6_000);

    const hoStop = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_stop',
      args: { session_id: sid4, mode: 'stop_session', idempotency_key: 'idem_rec_ho_stop_1' },
    });
    expect(hoStop.ok).toBe(true);
    await waitFor(() => store.getSession(sid4)?.status === 'cancelled', 5_000);

    // (e) Idle transport drop followed by plain steer AND pending-approval drop followed by session_approve must both reattach cleanly!
    const s5Res = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_start',
      args: { harness: 'openclaw', driver_id: OPENCLAW_GATEWAY_DRIVER_ID, target_id: daemon.targetId, workspace_handle: 'my-app', prompt: 'init 5', idempotency_key: 'idem_rec_idle_steer_start' },
    });
    expect(s5Res.ok).toBe(true);
    const sid5 = String(s5Res.data!.session_id);
    await waitFor(() => store.getSession(sid5)?.status === 'idle', 5_000);
    clawMock.closeAllSockets();
    await waitFor(() => daemon.getActiveSessionCount() === 0, 3_000);

    const idleDropSteer = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: sid5, text: 'after idle drop', mode: 'auto', idempotency_key: 'idem_rec_idle_steer_1' },
    });
    expect(idleDropSteer.ok).toBe(true);
    await waitFor(() => {
      const evs = store.prepareStatement("SELECT payload_json FROM relay_v2_session_events WHERE session_id = ? AND kind = 'message.complete'").all(sid5) as Array<{ payload_json: string }>;
      return evs.some((e) => e.payload_json.includes('CLAW_REPLY:after idle drop'));
    }, 5_000);
    await waitFor(() => store.getSession(sid5)?.status === 'idle', 5_000);

    // Trigger pending approval, drop socket while pending, then resolve via session_approve -> must reattach & apply!
    const aprTrigger = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_steer',
      args: { session_id: sid5, text: 'HOLD_PENDING_APPROVAL', mode: 'auto', idempotency_key: 'idem_rec_apr_trigger' },
    });
    expect(aprTrigger.ok).toBe(true);
    let pendingAprId = '';
    let pendingAprSha = '';
    await waitFor(() => {
      const row = store.prepareStatement("SELECT approval_id, canonical_action_sha256 FROM relay_v2_approvals WHERE session_id = ? AND native_request_id = 'apr_reconn_1'").get(sid5) as { approval_id: string; canonical_action_sha256: string } | null;
      if (row) { pendingAprId = row.approval_id; pendingAprSha = row.canonical_action_sha256; return true; }
      return false;
    }, 5_000);
    clawMock.closeAllSockets();
    await waitFor(() => daemon.getActiveSessionCount() === 0, 3_000);

    const aprRes = await executeRelayV2Tool({
      store, grant: adminGrant, pubsub, toolName: 'session_approve',
      args: { session_id: sid5, approval_id: pendingAprId, decision: 'approve', expected_canonical_sha256: pendingAprSha, idempotency_key: 'idem_rec_apr_resolve' },
    });
    expect(aprRes.ok).toBe(true);
    const aprCmdId = String(aprRes.data!.command_id);
    await waitFor(() => {
      const cmd = store.prepareStatement('SELECT status FROM relay_v2_commands WHERE command_id = ?').get(aprCmdId) as { status: string } | null;
      return cmd?.status === 'applied';
    }, 5_000);

    // (f) Unrecognized non-empty statuses ('queued') fail closed without command_confirmed, while status-less bodies (bare array / omitted status) still confirm!
    const unkEnc = new TextEncoder();
    let unkSseCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
    let ocMsgMode: 'queued' | 'bare_array' = 'queued';
    const unkOcSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === '/api/info') return Response.json({ version: '2.1.0' });
        if (u.pathname === '/api/session' && req.method === 'POST') return Response.json({ id: 'oc_unk_1' });
        if (u.pathname === '/api/event') {
          return new Response(new ReadableStream<Uint8Array>({ start(c) { unkSseCtrl = c; c.enqueue(unkEnc.encode(': ok\n\n')); } }), {
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (u.pathname === '/api/session/oc_unk_1/prompt') {
          await new Promise((r) => setTimeout(r, 200));
          return Response.json({ ok: true });
        }
        if (u.pathname === '/api/session/oc_unk_1/message') {
          if (ocMsgMode === 'bare_array') return Response.json([{ idempotency_key: 'idem_bare_matched_1', text: 'ok' }]);
          return Response.json({ status: 'queued', messages: [] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    cleanups.push(() => { try { unkSseCtrl?.close(); } catch { /* ignore */ } unkOcSrv.stop(true); });
    const unkOcSess = await startOpenCodeV2Session({
      sessionId: 'sess_oc_unk', cwd: repoDir, baseUrl: 'http://127.0.0.1:' + unkOcSrv.port, onEvent: () => {},
    });
    cleanups.push(() => unkOcSess.disposeLocalTransport());
    const ocUnkRec = await unkOcSess.reconcileWithServer('idem_queued_oc_1');
    expect(ocUnkRec.outcome).toBe('native_unconfirmable');
    expect(ocUnkRec.command_confirmed).toBeUndefined();

    // Bare-array status-less OpenCode /message: unmatched without uncertainty confirms not_applied; after timeout uncertainty matched still confirms applied and unmatched stays unconfirmable!
    ocMsgMode = 'bare_array';
    const ocBareMiss = await unkOcSess.reconcileWithServer('idem_bare_absent');
    expect(ocBareMiss.outcome).toBe('native_idle_not_applied');
    expect(ocBareMiss.command_confirmed).toBe(true);
    await expect(unkOcSess.startInitialPrompt('slow', { turnId: 'idem_bare_matched_1', timeoutMs: 50 })).rejects.toThrow();
    const ocBareUncertainMiss = await unkOcSess.reconcileWithServer('idem_bare_absent');
    expect(ocBareUncertainMiss.outcome).toBe('native_unconfirmable');
    expect(ocBareUncertainMiss.command_confirmed).toBeUndefined();
    const ocBareUncertainHit = await unkOcSess.reconcileWithServer('idem_bare_matched_1');
    expect(ocBareUncertainHit.outcome).toBe('native_idle_applied');
    expect(ocBareUncertainHit.command_confirmed).toBe(true);

    let clawDescMode: 'queued' | 'omitted' = 'queued';
    const unkClawSrv = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response('upgrade', { status: 426 }); },
      websocket: {
        open(ws) { ws.send(JSON.stringify({ type: 'event', event: 'connect.challenge', payload: { nonce: 'n_unk', ts: Date.now(), protocol: 4, maxProtocol: 4 } })); },
        message(ws, raw) {
          const f = JSON.parse(String(raw));
          if (f.method === 'connect') ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { protocol: 4 } }));
          else if (f.method === 'sessions.create') ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { sessionKey: 'claw_unk_1' } }));
          else if (f.method === 'sessions.subscribe') ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { subscribed: true } }));
          else if (f.method === 'sessions.describe') {
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: clawDescMode === 'queued' ? { sessionKey: 'claw_unk_1', status: 'queued' } : { sessionKey: 'claw_unk_1' } }));
          } else if (f.method === 'chat.history') {
            ws.send(JSON.stringify({ type: 'res', id: f.id, ok: true, payload: { messages: [{ id: 'm1', role: 'user', idempotencyKey: 'idem_claw_omitted_hit' }] } }));
          }
        },
      },
    });
    cleanups.push(() => unkClawSrv.stop(true));
    const unkClawSess = await startOpenClawGatewaySession({
      sessionId: 'sess_claw_unk', cwd: repoDir, url: loopbackWsUrl(unkClawSrv.port!, '/v4'), onEvent: () => {},
    });
    cleanups.push(() => unkClawSess.disposeLocalTransport());
    const clawUnkRec = await unkClawSess.reconcileWithServer('idem_queued_claw_1');
    expect(clawUnkRec.outcome).toBe('native_unconfirmable');
    expect(clawUnkRec.command_confirmed).toBeUndefined();
    clawDescMode = 'omitted';
    const clawOmittedHit = await unkClawSess.reconcileWithServer('idem_claw_omitted_hit');
    expect(clawOmittedHit.outcome).toBe('native_idle_applied');
    expect(clawOmittedHit.command_confirmed).toBe(true);
    const clawOmittedMiss = await unkClawSess.reconcileWithServer('idem_claw_omitted_miss');
    expect(clawOmittedMiss.outcome).toBe('native_idle_not_applied');
    expect(clawOmittedMiss.command_confirmed).toBe(true);
  });
});



