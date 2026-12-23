/**
 * The relay's own HTTP listener: `POST /relay/mcp`, and nothing else.
 *
 * A hand-rolled, default-deny, stateless JSON-RPC 2.0 endpoint. It is not the
 * brain's MCP server and shares no dispatch with it: five methods are
 * answered (initialize, notifications/initialized, ping, tools/list,
 * tools/call), six tools exist, and every other path, method or tool gets a
 * constant refusal that never echoes what the caller sent. The request
 * pipeline authenticates before a single body byte is parsed.
 */
import { RateLimiter } from '../mcp/rate-limit.ts';
import { bareIp, classifyIp, isWildcardHost, localInterfaceAddresses, parseHostHeader, pickDefaultRelayHost } from './net-guard.ts';
import { executeRelayTool, isRelayToolName, type RelayToolResult } from './operations.ts';
import { CRISIS_ALERT_INTENT } from './parent-card-intents.ts';
import { RELAY_FROZEN_TOOL_DEFINITIONS, preScanJsonBody } from './schema.ts';
import { RELAY_ALL_INTENTS, RELAY_ENDPOINT_PATH, RELAY_MAX_BODY_BYTES, type RelayStore, type RelayTokenPrincipal } from './types.ts';
import type { YoutubeFetchImpl } from './youtube-channel.ts';

export const RELAY_DEFAULT_PORT = 8719;
export const RELAY_SERVER_INFO = Object.freeze({ name: 'gbrain-relay', version: '1' });
export const RELAY_INSTRUCTIONS = 'Message relay. Six tools: relay_capabilities, relay_send, relay_poll, relay_history, relay_result, relay_cancel.';
const PROTOCOL_VERSIONS = ['2025-03-26', '2025-06-18', '2024-11-05'];
const IDLE_TIMEOUT_SECONDS = 35;

export interface RelayHttpLimits {
  preAuthPerMinute: number;
  failedAuthPerMinute: number;
  perTokenPerMinute: number;
  heldPerToken: number;
  heldGlobal: number;
}

export const RELAY_DEFAULT_LIMITS: Readonly<RelayHttpLimits> = Object.freeze({
  preAuthPerMinute: 600,
  failedAuthPerMinute: 10,
  perTokenPerMinute: 60,
  heldPerToken: 2,
  heldGlobal: 32,
});

export interface RelayMcpServerOptions {
  store: RelayStore;
  /** An IP literal (or `localhost`). Defaults to this machine's home-network address, else loopback. */
  hostname?: string;
  port?: number;
  tls?: { cert: string; key: string; passphrase?: string };
  /** Required to bind a public address, and to accept peers from public addresses. */
  allowPublicBind?: boolean;
  /** Extra Host header values to accept (a name, or `name:port`), e.g. a home-network DNS name. */
  allowedHosts?: string[];
  /** The deployed build and config a canary receipt must match. Absent means `ask_dad.note` stays off. */
  canary?: { release_sha: string; config_hash: string };
  youtubeApiKey?: string;
  youtubeFetchImpl?: YoutubeFetchImpl;
  env?: Record<string, string | undefined>;
  extraNeedles?: string[];
  now?: () => number;
  limits?: Partial<RelayHttpLimits>;
}

export interface RelayMcpServerHandle {
  hostname: string;
  port: number;
  url: string;
  stop(): Promise<void>;
}

const HEADERS = { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
const NOT_FOUND_BODY = '{"error":"not_found"}';
const HTTP_ERRORS: Record<number, string> = {
  400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 406: 'not_acceptable', 411: 'length_required',
  413: 'payload_too_large', 415: 'unsupported_media_type', 429: 'rate_limited', 500: 'internal_error',
};

function httpError(status: number, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ error: HTTP_ERRORS[status] ?? 'error' }), { status, headers: { ...HEADERS, ...extra } });
}

const RPC_MESSAGES: Record<number, string> = {
  [-32700]: 'Parse error', [-32600]: 'Invalid Request', [-32601]: 'Method not found', [-32602]: 'Invalid params', [-32603]: 'Internal error',
};

type RpcId = string | number | null;

function rpcError(id: RpcId, code: number, status = 200): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message: RPC_MESSAGES[code] } }), { status, headers: HEADERS });
}

function rpcResult(id: RpcId, result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { status: 200, headers: HEADERS });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const isExpired = (principal: RelayTokenPrincipal, nowMs: number): boolean => !(Date.parse(principal.expires_at) > nowMs);

/** What a paired device may still do after its token expired: send a safety alert, and the calls an MCP client makes before that, which show nothing of the child's. */
function openToExpiredToken(body: Record<string, unknown>): boolean {
  const { method, params } = body;
  if (method !== 'tools/call') return typeof method === 'string' && (['initialize', 'ping', 'tools/list'].includes(method) || method.startsWith('notifications/'));
  if (!isPlainObject(params)) return false;
  return params.name === 'relay_capabilities' || (params.name === 'relay_send' && isPlainObject(params.arguments) && params.arguments.intent === CRISIS_ALERT_INTENT);
}

/** Outcome label written to the audit table; fixed vocabulary only. */
interface Verdict {
  response: Response;
  tool: string;
  status: string;
  intent?: string | null;
}

/** Read at most the relay body cap from the request stream, counting real bytes rather than trusting Content-Length. */
async function readCappedBody(req: Request): Promise<Uint8Array | null> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > RELAY_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    parts.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    body.set(part, offset);
    offset += part.byteLength;
  }
  return body;
}

/**
 * Reject browser-originated requests while remaining compatible with Node 24's
 * built-in Undici fetch, which unconditionally attaches a standalone
 * sec-fetch-mode: cors header without origin or any other sec-fetch-* header.
 * Every browser fetch/CORS request sends sec-fetch-site and sec-fetch-dest
 * (and origin for cross-origin or POST), so rejecting any origin, any
 * non-sec-fetch-mode Fetch Metadata header, or any sec-fetch-mode value other
 * than cors keeps browser CSRF blocked while permitting stock Node 24 MCP clients.
 */
function hasBrowserOriginHeaders(headers: Headers): boolean {
  if (headers.has('origin')) return true;
  for (const [rawName, rawValue] of headers.entries()) {
    const name = rawName.toLowerCase();
    if (!name.startsWith('sec-fetch-')) continue;
    if (name !== 'sec-fetch-mode') return true;
    if (rawValue.trim().toLowerCase() !== 'cors') return true;
  }
  return false;
}

export class RelayMcpHandler {
  private readonly opts: RelayMcpServerOptions;
  private readonly limits: RelayHttpLimits;
  private readonly now: () => number;
  private readonly preAuth: RateLimiter;
  private readonly preAuthGlobal: RateLimiter;
  private readonly failedAuth: RateLimiter;
  private readonly perToken: RateLimiter;
  private readonly lockouts = new Map<string, number>();
  private readonly held = new Map<string, number>();
  private readonly stopping = new AbortController();
  private heldTotal = 0;
  private hostNames: { names: Set<string>; at: number } | null = null;
  readonly hostname: string;
  port = 0;

  constructor(opts: RelayMcpServerOptions, hostname: string) {
    this.opts = opts;
    this.hostname = hostname;
    this.limits = { ...RELAY_DEFAULT_LIMITS, ...opts.limits };
    this.now = opts.now ?? Date.now;
    this.preAuth = new RateLimiter({ limit: this.limits.preAuthPerMinute, windowMs: 60_000, lruCap: 4096 }, this.now);
    this.preAuthGlobal = new RateLimiter({ limit: Math.max(this.limits.preAuthPerMinute * 8, 4800), windowMs: 60_000, lruCap: 4 }, this.now);
    this.failedAuth = new RateLimiter({ limit: this.limits.failedAuthPerMinute, windowMs: 60_000, lruCap: 4096 }, this.now);
    this.perToken = new RateLimiter({ limit: this.limits.perTokenPerMinute, windowMs: 60_000, lruCap: 4096 }, this.now);
  }

  /** Wake every held long-poll so the listener can stop promptly. */
  shutdown(): void {
    this.stopping.abort();
  }

  /** Host names this listener answers to: its bound address (every local address when bound to a wildcard), loopback names, and `allowedHosts`. */
  private acceptsHost(header: string | null): boolean {
    const parsed = parseHostHeader(header);
    if (!parsed) return false;
    const extra = (this.opts.allowedHosts ?? []).map((host) => host.toLowerCase());
    if (extra.includes(header!.toLowerCase())) return true;
    if (!this.hostNames || this.now() - this.hostNames.at > 30_000) {
      const names = new Set<string>([bareIp(this.hostname)]);
      const wildcard = isWildcardHost(this.hostname);
      if (wildcard) for (const address of localInterfaceAddresses()) names.add(address);
      if (wildcard || classifyIp(this.hostname) === 'loopback') for (const name of ['localhost', '127.0.0.1', '::1']) names.add(name);
      names.delete('0.0.0.0');
      names.delete('::');
      this.hostNames = { names, at: this.now() };
    }
    if (!this.hostNames.names.has(parsed.name) && !extra.includes(parsed.name)) return false;
    return parsed.port === null ? this.port === (this.opts.tls ? 443 : 80) : Number(parsed.port) === this.port;
  }

  /** Steps 1-7: route, peer address, global rate limit, browser headers, Host, session header, media types. */
  private preAuthRefusal(req: Request, peer: string | null): Response | null {
    if (req.method === 'OPTIONS') return httpError(403);
    // Bun hands over `scheme://<Host header><target>`, or the bare target when the Host header is unusable.
    // Compare the target itself, exactly: no query, fragment, trailing slash or doubled slash.
    const target = req.url.startsWith('/') ? req.url : req.url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '');
    if (req.method !== 'POST' || target !== RELAY_ENDPOINT_PATH) return new Response(NOT_FOUND_BODY, { status: 404, headers: HEADERS });
    const peerClass = classifyIp(peer);
    if (peerClass === 'unknown' || (peerClass === 'public' && !this.opts.allowPublicBind)) return httpError(403);
    const ipKey = bareIp(peer ?? 'unknown');
    const perIpGate = this.preAuth.check(ipKey);
    if (!perIpGate.allowed) return httpError(429, { 'retry-after': String(perIpGate.retryAfter ?? 1) });
    const globalGate = this.preAuthGlobal.check('global');
    if (!globalGate.allowed) return httpError(429, { 'retry-after': String(globalGate.retryAfter ?? 1) });
    if (hasBrowserOriginHeaders(req.headers)) return httpError(403);
    if (!this.acceptsHost(req.headers.get('host'))) return httpError(403);
    if (req.headers.has('mcp-session-id')) return httpError(400);
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test((req.headers.get('content-type') ?? '').trim())) return httpError(415);
    const accepted = (req.headers.get('accept') ?? '').split(',').map((part) => part.split(';')[0]!.trim().toLowerCase());
    if (!accepted.includes('application/json') || !accepted.includes('text/event-stream')) return httpError(406);
    return null;
  }

  /**
   * Step 8: bearer auth. Every failure looks the same; ten failures a minute from one address lock it out. An expired
   * token still names a paired device, so it passes here and `handle` lets it send a safety alert and nothing else.
   */
  private authenticate(req: Request, ip: string): RelayTokenPrincipal | Response {
    const now = this.now();
    const lockedUntil = this.lockouts.get(ip);
    if (lockedUntil !== undefined) {
      if (lockedUntil > now) return httpError(429, { 'retry-after': String(Math.max(1, Math.ceil((lockedUntil - now) / 1000))) });
      this.lockouts.delete(ip);
    }
    const match = /^Bearer (gbrain_rl_[0-9a-f]{64})$/.exec(req.headers.get('authorization') ?? '');
    const principal = match ? this.opts.store.authenticateToken(match[1]!, now, { accept_expired: true }) : null;
    if (principal) return principal;
    const charge = this.failedAuth.check(ip);
    if (!charge.allowed) {
      if (this.lockouts.size >= 4096) this.lockouts.delete(this.lockouts.keys().next().value!);
      this.lockouts.set(ip, now + (charge.retryAfter ?? 1) * 1000);
    }
    return httpError(401, { 'www-authenticate': 'Bearer' });
  }

  /** Step 10: declared length, real length, strict UTF-8, then the pre-parse structural guard. */
  private async readBody(req: Request): Promise<{ value: Record<string, unknown>; bytes: number } | Verdict> {
    const refuse = (response: Response, status: string): Verdict => ({ response, tool: 'http', status });
    const declared = req.headers.get('content-length');
    if (req.headers.has('transfer-encoding') || declared === null || !/^\d{1,5}$/.test(declared)) return refuse(httpError(411), 'length_required');
    if (Number(declared) > RELAY_MAX_BODY_BYTES) return refuse(httpError(413), 'payload_too_large');
    let bytes: Uint8Array | null;
    try {
      bytes = await readCappedBody(req);
    } catch {
      return refuse(httpError(400), 'bad_request');
    }
    if (bytes === null) return refuse(httpError(413), 'payload_too_large');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return refuse(rpcError(null, -32700, 400), 'parse_error');
    }
    const scanned = preScanJsonBody(text);
    if (!scanned.ok) {
      const code = scanned.code === 'parse_error' ? -32700 : -32600;
      return refuse(rpcError(null, code, 400), code === -32700 ? 'parse_error' : 'invalid_request');
    }
    return { value: scanned.value, bytes: bytes.byteLength };
  }

  private async callTool(id: RpcId, params: unknown, principal: RelayTokenPrincipal, remaining: number, signal: AbortSignal): Promise<Verdict> {
    const invalid: Verdict = { response: rpcError(id, -32602), tool: 'unknown_tool', status: 'invalid_params' };
    if (!isPlainObject(params) || Object.keys(params).some((key) => !['name', 'arguments', '_meta'].includes(key))) return invalid;
    const { name, arguments: args } = params;
    if (!isRelayToolName(name) || (args !== undefined && !isPlainObject(args))) return invalid;
    const rawIntent = isPlainObject(args) ? args.intent : undefined;
    const intent = (RELAY_ALL_INTENTS as readonly unknown[]).includes(rawIntent) ? (rawIntent as string) : null;
    const waits = (name === 'relay_send' || name === 'relay_poll') && isPlainObject(args) && typeof args.wait_ms === 'number' && args.wait_ms > 0;
    if (waits) {
      if ((this.held.get(principal.token_id) ?? 0) >= this.limits.heldPerToken || this.heldTotal >= this.limits.heldGlobal) {
        return { response: httpError(429, { 'retry-after': '1' }), tool: name, status: 'rate_limited', intent };
      }
      this.held.set(principal.token_id, (this.held.get(principal.token_id) ?? 0) + 1);
      this.heldTotal++;
    }
    let result: RelayToolResult;
    try {
      result = await executeRelayTool(name, args, {
        store: this.opts.store,
        principal,
        canary: this.opts.canary ?? { release_sha: '', config_hash: '' },
        alertsOnly: isExpired(principal, this.now()),
        rateLimit: { remaining, reset_at: new Date(this.now() + 60_000).toISOString() },
        youtube: { apiKey: this.opts.youtubeApiKey, fetchImpl: this.opts.youtubeFetchImpl },
        env: this.opts.env,
        extraNeedles: this.opts.extraNeedles,
        now: this.opts.now,
        signal,
      });
    } finally {
      if (waits) {
        const left = (this.held.get(principal.token_id) ?? 1) - 1;
        if (left <= 0) this.held.delete(principal.token_id);
        else this.held.set(principal.token_id, left);
        this.heldTotal--;
      }
    }
    const payload = result.ok ? result.output : { error: { code: result.code, message: result.message } };
    const response = rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(payload) }], isError: !result.ok });
    return { response, tool: name, status: result.ok ? 'ok' : result.code, intent };
  }

  /** The whole JSON-RPC surface. Anything not named here is `-32601` with a constant message. */
  private async dispatch(body: Record<string, unknown>, principal: RelayTokenPrincipal, remaining: number, signal: AbortSignal): Promise<Verdict> {
    const { jsonrpc, id, method, params } = body;
    const invalid: Verdict = { response: rpcError(null, -32600, 400), tool: 'http', status: 'invalid_request' };
    if (Object.keys(body).some((key) => !['jsonrpc', 'id', 'method', 'params'].includes(key))) return invalid;
    if (jsonrpc !== '2.0' || typeof method !== 'string' || (params !== undefined && !isPlainObject(params))) return invalid;
    if (id === undefined) {
      if (!method.startsWith('notifications/')) return invalid;
      return { response: new Response(null, { status: 202, headers: { 'cache-control': 'no-store' } }), tool: 'notification', status: 'ok' };
    }
    const idOk = (typeof id === 'string' && id.length <= 128) || (typeof id === 'number' && Number.isSafeInteger(id));
    if (!idOk) return invalid;
    switch (method) {
      case 'initialize': {
        const requested = isPlainObject(params) ? params.protocolVersion : undefined;
        const protocolVersion = PROTOCOL_VERSIONS.includes(requested as string) ? (requested as string) : PROTOCOL_VERSIONS[0];
        const result = { protocolVersion, capabilities: { tools: {} }, serverInfo: RELAY_SERVER_INFO, instructions: RELAY_INSTRUCTIONS };
        return { response: rpcResult(id, result), tool: 'initialize', status: 'ok' };
      }
      case 'notifications/initialized':
      case 'ping':
        return { response: rpcResult(id, {}), tool: method === 'ping' ? 'ping' : 'notification', status: 'ok' };
      case 'tools/list':
        return { response: rpcResult(id, { tools: RELAY_FROZEN_TOOL_DEFINITIONS }), tool: 'tools/list', status: 'ok' };
      case 'tools/call':
        return this.callTool(id, params, principal, remaining, signal);
      default:
        return { response: rpcError(id, -32601), tool: 'unknown_method', status: 'method_not_found' };
    }
  }

  private audit(principal: RelayTokenPrincipal, verdict: Verdict, bytes: number, startedAt: number): void {
    try {
      this.opts.store.appendAudit({
        at: new Date(this.now()).toISOString(),
        token_id: principal.token_id,
        child_id: principal.child_id,
        tool: verdict.tool,
        intent: verdict.intent ?? null,
        status: verdict.status,
        bytes,
        latency_ms: Math.round(performance.now() - startedAt),
      });
    } catch { // silent-read-ok: the audit append is a write; a full disk must not turn into a 500 for the caller.
    }
  }

  async handle(req: Request, peer: string | null): Promise<Response> {
    const startedAt = performance.now();
    try {
      const refusal = this.preAuthRefusal(req, peer);
      if (refusal) return refusal;
      const principal = this.authenticate(req, bareIp(peer!));
      if (principal instanceof Response) return principal;
      let bytes = 0;
      let verdict: Verdict;
      // Read before the token's allowance is charged: calls an expired token may not make never use up the room its alert needs.
      const readEarly = isExpired(principal, this.now()) ? await this.readBody(req) : null;
      if (readEarly && ('response' in readEarly || !openToExpiredToken(readEarly.value))) {
        verdict = { response: httpError(401, { 'www-authenticate': 'Bearer' }), tool: 'http', status: 'token_expired' };
      } else {
        const allowance = this.perToken.check(principal.token_id);
        if (!allowance.allowed) {
          verdict = { response: httpError(429, { 'retry-after': String(allowance.retryAfter ?? 1) }), tool: 'http', status: 'rate_limited' };
        } else {
          const body = readEarly ?? await this.readBody(req);
          if ('response' in body) verdict = body;
          else {
            bytes = body.bytes;
            verdict = await this.dispatch(body.value, principal, allowance.remaining, AbortSignal.any([req.signal, this.stopping.signal]));
          }
        }
      }
      this.audit(principal, verdict, bytes, startedAt);
      return verdict.response;
    } catch {
      return httpError(500);
    }
  }
}

export class RelayBindError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RelayBindError';
  }
}

/** Resolve and vet the bind host: an IP literal on the home network or loopback, a wildcard, or (only with `allowPublicBind`) a public address. */
export function resolveRelayBindHost(hostname: string | undefined, allowPublicBind = false): string {
  const host = hostname === undefined ? pickDefaultRelayHost() : hostname === 'localhost' ? '127.0.0.1' : bareIp(hostname);
  if (isWildcardHost(host)) return host;
  const kind = classifyIp(host);
  if (kind === 'unknown') throw new RelayBindError(`Relay bind host must be an IP address (got ${JSON.stringify(hostname)})`);
  if (kind === 'public' && !allowPublicBind) {
    throw new RelayBindError(`Refusing to bind the relay to public address ${host}; pass allowPublicBind to serve beyond the home network`);
  }
  return host;
}

/**
 * Start the relay listener. It serves `POST /relay/mcp` only; the upstream
 * control routes live on a Unix socket (upstream-ipc.ts) and are never
 * mounted here.
 */
export function startRelayMcpServer(opts: RelayMcpServerOptions): RelayMcpServerHandle {
  const hostname = resolveRelayBindHost(opts.hostname, opts.allowPublicBind);
  const handler = new RelayMcpHandler(opts, hostname);
  const server = Bun.serve({
    hostname,
    port: opts.port ?? RELAY_DEFAULT_PORT,
    maxRequestBodySize: RELAY_MAX_BODY_BYTES,
    idleTimeout: IDLE_TIMEOUT_SECONDS,
    ...(opts.tls ? { tls: opts.tls } : {}),
    fetch: (req, srv) => handler.handle(req, srv.requestIP(req)?.address ?? null),
    error: () => httpError(500),
  });
  handler.port = server.port ?? 0;
  const urlHost = hostname.includes(':') ? `[${hostname}]` : hostname;
  return {
    hostname,
    port: handler.port,
    url: `${opts.tls ? 'https' : 'http'}://${urlHost}:${handler.port}${RELAY_ENDPOINT_PATH}`,
    stop: async () => {
      handler.shutdown();
      await server.stop(true);
    },
  };
}
