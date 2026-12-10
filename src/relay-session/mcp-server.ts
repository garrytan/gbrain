/**
 * Hand-rolled default-deny Dual-Era (2025-* + 2026-07-28 GA) stateless MCP HTTP
 * server (`POST /relay/v2/mcp`) and dedicated live-tail SSE/long-poll router
 * (`GET /relay/v2/sessions/:session_id/events`) for GBrain Agent Relay v2.
 *
 * Strictly engine-free; zero src/relay/** or external npm runtime imports.
 */
import { request as httpRequest } from 'node:http';
import type { RateLimiter } from '../mcp/rate-limit.ts';
import {
  RELAY_V2_DEFAULT_MAX_BODY_BYTES,
  RelayV2JsonPreScanError,
  authenticateRelayV2Request,
  classifyListenerRouteClass,
  collectLocalInterfaceIps,
  createDefaultRelayV2RateLimiters,
  isLoopbackAddress,
  normalizeIpAddress,
  preScanJsonBody,
} from './auth.ts';
import {
  assertRelayV2CanaryAdmission,
  computeRelayV2ConfigHash,
  computeRelayV2ReleaseSha,
} from './canary-v2.ts';
import type { RelayV2DriverExecutionBridge } from './drivers/mock-driver.ts';
import {
  RELAY_V2_MCP_WAIT_CAP_MS,
  RELAY_V2_SESSION_SCOPED_TOOLS,
  RELAY_V2_SUPPORTED_MCP_VERSIONS,
  RelayV2PubSub,
  buildRelayV2ToolListForEra,
  executeRelayV2Tool,
  isRelayV2ToolName,
} from './operations.ts';
import {
  RelayV2SseTracker,
  handleSessionEventsRequest,
  type RelayV2SseLimits,
} from './sse.ts';
import type { RelayV2Store } from './store.ts';
import { RelayV2ArtifactQuarantine } from './quarantine.ts';
import { RelayV2Sweeper } from './sweeper.ts';
import {
  RELAY_V2_DEFAULT_HOST,
  RELAY_V2_DEFAULT_PORT,
  type RelayV2GrantRecord,
  type RelayV2ListenerRouteClass,
  type RelayV2TailnetIdentity,
} from './types.ts';
import {
  RELAY_V2_WORKER_MAX_BODY_BYTES,
  RELAY_V2_WORKER_PREFIX,
  RelayV2WorkerServer,
} from './worker-server.ts';
import {
  ensureLocalUdsWorkerSecretAndGrant,
  startWorkerUdsServer,
  type LocalUdsWorkerGrantResult,
  type WorkerUdsServerHandle,
} from './worker-uds.ts';

export const RELAY_V2_MCP_PATH = '/relay/v2/mcp' as const;
export const RELAY_V2_SERVER_INFO = Object.freeze({ name: 'gbrain-relay-v2', version: '2' });
export const RELAY_V2_CACHE_TTL_MS = 300_000 as const;
export const RELAY_V2_MCP_INSTRUCTIONS =
  'GBrain Agent Relay v2 session control plane. Ten tools: session_capabilities, session_start, session_list, session_status, session_tail, session_steer, session_approve, session_stop, session_handoff, session_artifact.';

const ERA1_SUPPORTED_VERSIONS: readonly string[] = ['2025-11-25', '2025-06-18', '2025-03-26'];
const SUPPORTED_VERSION_SET: ReadonlySet<string> = new Set(RELAY_V2_SUPPORTED_MCP_VERSIONS);
const SESSION_EVENTS_RE = /^\/relay\/v2\/sessions\/([A-Za-z0-9._-]+)\/events$/;

const BASE_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export interface RelayV2HttpServerRef {
  timeout(req: Request, seconds: number): void;
}

export interface RelayV2HttpHandlerOptions {
  store: RelayV2Store;
  hostname: string;
  port?: number;
  tls?: { cert: string; key: string; passphrase?: string };
  behindServe?: boolean;
  funnel?: boolean;
  allowedHosts?: string[];
  expectedAudience?: string;
  maxBodyBytes?: number;
  pubsub?: RelayV2PubSub;
  quarantine?: RelayV2ArtifactQuarantine;
  ephemeralInjectedTokens?: Map<string, string>;
  driverBridges?: ReadonlyMap<string, RelayV2DriverExecutionBridge>;
  sseLimits?: Partial<RelayV2SseLimits>;
  waitCapMs?: number;
  dataVersionPollMs?: number;
  localInterfaceIps?: ReadonlySet<string>;
  resolveTailnetIdentity?: (
    peerIp: string,
    peerPort?: number,
  ) => Promise<RelayV2TailnetIdentity | null> | RelayV2TailnetIdentity | null;
  rateLimiter?: RateLimiter;
  failedAuthLimiter?: RateLimiter;
  enableWorkerRoutes?: boolean;
  now?: () => number;
}

export interface RelayV2ServerOptions extends Omit<RelayV2HttpHandlerOptions, 'hostname'> {
  hostname?: string;
  port?: number;
  requireCanary?: boolean;
  releaseSha?: string;
  idleTimeoutSeconds?: number;
  enableSweeper?: boolean;
  sweeperIntervalMs?: number;
  enableWorkerUds?: boolean;
  workerUdsSocketPath?: string;
  workerUdsSecretPath?: string;
  workerUdsTargetId?: string;
  workerUdsEnv?: Record<string, string | undefined>;
}

export interface RelayV2ServerHandle {
  hostname: string;
  port: number;
  listenerRouteClass: RelayV2ListenerRouteClass;
  mcpUrl: string;
  eventsUrlTemplate: string;
  workerBaseUrl: string;
  releaseSha: string;
  configHash: string;
  pubsub: RelayV2PubSub;
  handler: RelayV2HttpHandler;
  workerServer: RelayV2WorkerServer;
  sweeper?: RelayV2Sweeper;
  workerUds?: WorkerUdsServerHandle;
  workerUdsGrant?: LocalUdsWorkerGrantResult;
  stop(): Promise<void>;
}

type RpcId = string | number | null;

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...BASE_HEADERS, ...extra } });
}

function rpcErrorResp(
  id: RpcId,
  code: number,
  message: string,
  opts: { status?: number; data?: unknown; protocolVersion?: string } = {},
): Response {
  const headers: Record<string, string> = {};
  if (opts.protocolVersion) headers['mcp-protocol-version'] = opts.protocolVersion;
  return jsonResp(
    opts.status ?? 200,
    { jsonrpc: '2.0', id, error: { code, message, ...(opts.data !== undefined ? { data: opts.data } : {}) } },
    headers,
  );
}

function rpcResultResp(id: RpcId, result: unknown, protocolVersion: string): Response {
  return jsonResp(
    200,
    { jsonrpc: '2.0', id, result },
    { 'mcp-protocol-version': protocolVersion },
  );
}

function hasForbiddenBrowserHeaders(headers: Headers): boolean {
  if (headers.has('origin')) return true;
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase();
    if (!lower.startsWith('sec-fetch-')) continue;
    if (lower !== 'sec-fetch-mode') return true;
    if (value.trim().toLowerCase() !== 'cors') return true;
  }
  return false;
}

function parseHostHeader(raw: string | null): { name: string; port: string | null } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('/') || trimmed.includes('@')) return null;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close === -1) return null;
    const name = trimmed.slice(1, close).toLowerCase();
    const rest = trimmed.slice(close + 1);
    if (rest === '') return { name, port: null };
    if (!/^:\d{1,5}$/.test(rest)) return null;
    return { name, port: rest.slice(1) };
  }
  const colon = trimmed.indexOf(':');
  if (colon === -1) return { name: trimmed.toLowerCase(), port: null };
  const portPart = trimmed.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portPart)) return null;
  return { name: trimmed.slice(0, colon).toLowerCase(), port: portPart };
}

function acceptsJsonMediaType(acceptHeader: string | null): boolean {
  if (acceptHeader === null || acceptHeader.trim() === '') return true;
  const parts = acceptHeader.toLowerCase().split(',').map((p) => p.split(';')[0]!.trim());
  return parts.some((p) => p === 'application/json' || p === 'application/*' || p === '*/*');
}

function isJsonContentType(ctHeader: string | null): boolean {
  if (!ctHeader) return false;
  const base = ctHeader.split(';')[0]!.trim().toLowerCase();
  return base === 'application/json';
}

function isForbiddenMcpMethod(method: string): boolean {
  return (
    method.startsWith('resources/') ||
    method.startsWith('prompts/') ||
    method.startsWith('completion/') ||
    method.startsWith('sampling/')
  );
}

function era2ServerInfoMeta(): Record<string, unknown> {
  return { 'io.modelcontextprotocol/serverInfo': { ...RELAY_V2_SERVER_INFO } };
}

function wrapEra2Result(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    resultType: 'complete',
    ...fields,
    _meta: era2ServerInfoMeta(),
  };
}

function extractPathname(reqUrl: string): string | null {
  try {
    if (reqUrl.startsWith('/')) {
      const qIdx = reqUrl.indexOf('?');
      return qIdx === -1 ? reqUrl : reqUrl.slice(0, qIdx);
    }
    return new URL(reqUrl).pathname;
  } catch { // silent-read-ok: malformed URL rejected with 400
    return null;
  }
}

/**
 * Production fail-closed Tailscale LocalAPI WhoIs resolver over the local
 * tailscaled Unix domain socket. Returns null on any socket, timeout, HTTP,
 * or schema error so node-/tag-constrained tailnet grants fail closed.
 */
export function createDefaultTailnetIdentityResolver(opts: {
  socketPath?: string;
  timeoutMs?: number;
} = {}): (peerIp: string, peerPort?: number) => Promise<RelayV2TailnetIdentity | null> {
  const socketPath =
    opts.socketPath ??
    process.env.GBRAIN_RELAY_V2_TAILSCALE_SOCK ??
    process.env.TAILSCALE_LOCALAPI_SOCK ??
    '/var/run/tailscale/tailscaled.sock';
  const timeoutMs = opts.timeoutMs ?? 2_000;
  return async (peerIp: string, peerPort?: number): Promise<RelayV2TailnetIdentity | null> => {
    const cleanIp = normalizeIpAddress(peerIp);
    const addr =
      peerPort !== undefined && Number.isInteger(peerPort) && peerPort > 0
        ? (cleanIp.includes(':') ? '[' + cleanIp + ']:' + peerPort : cleanIp + ':' + peerPort)
        : cleanIp;
    return await new Promise<RelayV2TailnetIdentity | null>((resolve) => {
      let settled = false;
      const done = (val: RelayV2TailnetIdentity | null) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };
      try {
        const req = httpRequest(
          {
            socketPath,
            method: 'GET',
            path: '/localapi/v0/whois?addr=' + encodeURIComponent(addr),
            headers: { Host: 'local-tailscaled.sock' },
            timeout: timeoutMs,
          },
          (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              done(null);
              return;
            }
            const chunks: Buffer[] = [];
            let total = 0;
            res.on('data', (chunk: Buffer) => {
              total += chunk.length;
              if (total <= 65_536) chunks.push(chunk);
            });
            res.on('end', () => {
              if (total > 65_536) {
                done(null);
                return;
              }
              try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
                  Node?: { StableID?: unknown; ID?: unknown; Tags?: unknown };
                };
                const node = parsed?.Node;
                const rawNodeId = node?.StableID ?? node?.ID;
                const nodeId = typeof rawNodeId === 'string' || typeof rawNodeId === 'number' ? String(rawNodeId).trim() : '';
                if (!nodeId) {
                  done(null);
                  return;
                }
                const tags = Array.isArray(node?.Tags)
                  ? node.Tags.filter((t): t is string => typeof t === 'string')
                  : [];
                done({ node_id: nodeId, tags });
              } catch { // silent-read-ok: malformed WhoIs payload fails closed
                done(null);
              }
            });
            res.on('error', () => done(null));
          },
        );
        req.on('timeout', () => {
          req.destroy();
          done(null);
        });
        req.on('error', () => done(null));
        req.end();
      } catch { // silent-read-ok: local-API socket unavailable fails closed
        done(null);
      }
    });
  };
}

export class RelayV2HttpHandler {
  readonly hostname: string;
  readonly listenerRouteClass: RelayV2ListenerRouteClass;
  readonly maxBodyBytes: number;
  readonly pubsub: RelayV2PubSub;
  readonly quarantine: RelayV2ArtifactQuarantine;
  readonly ephemeralInjectedTokens: Map<string, string>;
  readonly workerServer: RelayV2WorkerServer;
  private readonly opts: RelayV2HttpHandlerOptions;
  private readonly rateLimiter: RateLimiter;
  private readonly failedAuthLimiter: RateLimiter;
  private readonly resolveTailnetIdentity?: RelayV2HttpHandlerOptions['resolveTailnetIdentity'];
  private readonly sseTracker = new RelayV2SseTracker();
  private readonly stopping = new AbortController();
  private readonly now: () => number;
  port: number;

  constructor(opts: RelayV2HttpHandlerOptions) {
    this.opts = opts;
    this.hostname = opts.hostname;
    this.port = opts.port ?? RELAY_V2_DEFAULT_PORT;
    this.maxBodyBytes = opts.maxBodyBytes ?? RELAY_V2_DEFAULT_MAX_BODY_BYTES;
    this.now = opts.now ?? Date.now;
    this.pubsub = opts.pubsub ?? new RelayV2PubSub();
    this.listenerRouteClass = classifyListenerRouteClass({
      host: opts.hostname,
      behindServe: opts.behindServe,
      funnel: opts.funnel,
    });
    this.resolveTailnetIdentity =
      opts.resolveTailnetIdentity ??
      (this.listenerRouteClass === 'tailnet' ? createDefaultTailnetIdentityResolver() : undefined);
    const defaults = createDefaultRelayV2RateLimiters(this.now);
    this.rateLimiter = opts.rateLimiter ?? defaults.rateLimiter;
    this.failedAuthLimiter = opts.failedAuthLimiter ?? defaults.failedAuthLimiter;
    this.quarantine = opts.quarantine ?? new RelayV2ArtifactQuarantine();
    this.ephemeralInjectedTokens = opts.ephemeralInjectedTokens ?? new Map<string, string>();
    this.workerServer = new RelayV2WorkerServer({
      store: opts.store,
      listenerRouteClass: this.listenerRouteClass,
      expectedAudience: () => this.resolveExpectedAudience(),
      pubsub: this.pubsub,
      quarantine: this.quarantine,
      ephemeralInjectedTokens: this.ephemeralInjectedTokens,
      dataVersionPollMs: opts.dataVersionPollMs,
      localInterfaceIps: opts.localInterfaceIps,
      resolveTailnetIdentity: this.resolveTailnetIdentity,
      rateLimiter: this.rateLimiter,
      failedAuthLimiter: this.failedAuthLimiter,
      now: this.now,
    });
  }

  setPort(port: number): void {
    this.port = port;
  }

  shutdown(): void {
    this.stopping.abort();
    this.workerServer.shutdown();
    this.sseTracker.shutdownAll();
  }

  getActiveSseCount(): number {
    return this.sseTracker.activeTotal();
  }

  private resolveExpectedAudience(): string {
    if (this.opts.expectedAudience) return this.opts.expectedAudience;
    const scheme = this.opts.tls ? 'https' : 'http';
    const urlHost = this.hostname.includes(':') && !this.hostname.startsWith('[')
      ? '[' + this.hostname + ']'
      : this.hostname;
    return scheme + '://' + urlHost + ':' + this.port;
  }

  private acceptsHost(hostHeader: string | null): boolean {
    const parsed = parseHostHeader(hostHeader);
    if (!parsed) return false;
    const allowedExtra = (this.opts.allowedHosts ?? []).map((h) => h.toLowerCase());
    if (allowedExtra.includes(hostHeader!.trim().toLowerCase())) return true;
    if (this.listenerRouteClass === 'proxied' && allowedExtra.length === 0) {
      return true;
    }
    const boundNorm = normalizeIpAddress(this.hostname);
    const allowedNames = new Set<string>([boundNorm]);
    const wildcard = boundNorm === '0.0.0.0' || boundNorm === '::';
    if (wildcard) {
      for (const ip of this.opts.localInterfaceIps ?? collectLocalInterfaceIps()) {
        allowedNames.add(ip);
      }
    }
    if (wildcard || isLoopbackAddress(boundNorm)) {
      allowedNames.add('localhost');
      allowedNames.add('127.0.0.1');
      allowedNames.add('::1');
    }
    if (!allowedNames.has(parsed.name) && !allowedExtra.includes(parsed.name)) {
      return false;
    }
    const defaultPort = this.opts.tls ? 443 : 80;
    const reqPort = parsed.port === null ? defaultPort : Number.parseInt(parsed.port, 10);
    return reqPort === this.port;
  }

  async handle(
    req: Request,
    peerIp: string | null,
    peerPort?: number,
    serverRef?: RelayV2HttpServerRef,
  ): Promise<Response> {
    try {
      if (req.method === 'OPTIONS') {
        return jsonResp(403, { error: 'forbidden', code: 'forbidden' });
      }
      if (hasForbiddenBrowserHeaders(req.headers)) {
        return jsonResp(403, { error: 'forbidden_origin', code: 'forbidden_origin' });
      }
      if (!this.acceptsHost(req.headers.get('host'))) {
        return jsonResp(403, { error: 'forbidden_host', code: 'forbidden_host' });
      }

      const pathname = extractPathname(req.url);
      if (pathname === null) {
        return jsonResp(400, { error: 'bad_request', code: 'bad_request' });
      }

      if (pathname === RELAY_V2_MCP_PATH) {
        return await this.handleMcpRequest(req, peerIp, peerPort);
      }

      const eventsMatch = pathname.match(SESSION_EVENTS_RE);
      if (eventsMatch) {
        return await this.handleEventsRoute(req, eventsMatch[1]!, peerIp, peerPort, serverRef);
      }

      if (this.opts.enableWorkerRoutes !== false && pathname.startsWith(RELAY_V2_WORKER_PREFIX)) {
        return await this.workerServer.handle(req, pathname, peerIp, peerPort, serverRef);
      }

      return jsonResp(404, { error: 'not_found', code: 'not_found' });
    } catch { // silent-read-ok: top-level HTTP boundary fails closed without leaking internals
      return jsonResp(500, { error: 'internal_error', code: 'internal_error' });
    }
  }

  private async handleEventsRoute(
    req: Request,
    sessionId: string,
    peerIp: string | null,
    peerPort: number | undefined,
    serverRef: RelayV2HttpServerRef | undefined,
  ): Promise<Response> {
    if (req.method !== 'GET') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'GET' });
    }
    const auth = await authenticateRelayV2Request({
      store: this.opts.store,
      request: req,
      listenerRouteClass: this.listenerRouteClass,
      expectedAudience: this.resolveExpectedAudience(),
      maxBodyBytes: 0,
      peerIp: peerIp ?? undefined,
      peerPort,
      localInterfaceIps: this.opts.localInterfaceIps,
      resolveTailnetIdentity: this.resolveTailnetIdentity,
      rateLimiter: this.rateLimiter,
      failedAuthLimiter: this.failedAuthLimiter,
      now: this.now,
    });
    if (!auth.ok) {
      const extra: Record<string, string> = {};
      if (auth.retryAfter !== undefined) extra['retry-after'] = String(auth.retryAfter);
      return jsonResp(auth.status, auth.body, extra);
    }
    return await handleSessionEventsRequest({
      req,
      sessionId,
      store: this.opts.store,
      grant: auth.grant,
      pubsub: this.pubsub,
      tracker: this.sseTracker,
      limits: {
        ...(this.opts.sseLimits ?? {}),
        ...(this.opts.dataVersionPollMs !== undefined ? { dataVersionPollMs: this.opts.dataVersionPollMs } : {}),
      },
      onDisableIdleTimeout: () => serverRef?.timeout(req, 0),
      now: this.now,
    });
  }

  private async handleMcpRequest(
    req: Request,
    peerIp: string | null,
    peerPort: number | undefined,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return jsonResp(405, { error: 'method_not_allowed', code: 'method_not_allowed' }, { allow: 'POST' });
    }
    if (req.headers.has('mcp-session-id')) {
      return jsonResp(400, { error: 'mcp_session_id_forbidden', code: 'mcp_session_id_forbidden' });
    }
    if (!acceptsJsonMediaType(req.headers.get('accept'))) {
      return jsonResp(406, { error: 'not_acceptable', code: 'not_acceptable' });
    }
    if (!isJsonContentType(req.headers.get('content-type'))) {
      return jsonResp(415, { error: 'unsupported_media_type', code: 'unsupported_media_type' });
    }

    const auth = await authenticateRelayV2Request({
      store: this.opts.store,
      request: req,
      listenerRouteClass: this.listenerRouteClass,
      expectedAudience: this.resolveExpectedAudience(),
      maxBodyBytes: this.maxBodyBytes,
      peerIp: peerIp ?? undefined,
      peerPort,
      localInterfaceIps: this.opts.localInterfaceIps,
      resolveTailnetIdentity: this.resolveTailnetIdentity,
      rateLimiter: this.rateLimiter,
      failedAuthLimiter: this.failedAuthLimiter,
      now: this.now,
    });
    if (!auth.ok) {
      const extra: Record<string, string> = {};
      if (auth.retryAfter !== undefined) extra['retry-after'] = String(auth.retryAfter);
      return jsonResp(auth.status, auth.body, extra);
    }
    if (auth.grant.role === 'worker') {
      return jsonResp(403, { error: 'forbidden', code: 'forbidden' });
    }

    const rawText = auth.rawBody.toString('utf8');
    let parsed: unknown;
    try {
      preScanJsonBody(rawText);
      parsed = JSON.parse(rawText);
    } catch (err) {
      if (err instanceof RelayV2JsonPreScanError) {
        return rpcErrorResp(null, -32600, err.message, { status: 400 });
      }
      return rpcErrorResp(null, -32700, 'Parse error', { status: 400 });
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return rpcErrorResp(null, -32600, 'Invalid Request', { status: 400 });
    }
    const rpc = parsed as Record<string, unknown>;
    if (rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string' || rpc.method.length === 0) {
      return rpcErrorResp(null, -32600, 'Invalid Request', { status: 400 });
    }
    const hasId = Object.prototype.hasOwnProperty.call(rpc, 'id') && rpc.id !== undefined;
    const id: RpcId = hasId && (typeof rpc.id === 'string' || typeof rpc.id === 'number' || rpc.id === null) ? rpc.id : null;
    if (hasId && typeof rpc.id !== 'string' && typeof rpc.id !== 'number' && rpc.id !== null) {
      return rpcErrorResp(null, -32600, 'Invalid Request', { status: 400 });
    }

    const method = rpc.method;
    const params =
      rpc.params && typeof rpc.params === 'object' && !Array.isArray(rpc.params)
        ? (rpc.params as Record<string, unknown>)
        : {};
    const meta =
      params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta)
        ? (params._meta as Record<string, unknown>)
        : null;

    const hVerRaw = req.headers.get('mcp-protocol-version');
    const hVer = hVerRaw !== null && hVerRaw.trim().length > 0 ? hVerRaw.trim() : undefined;
    const mVerRaw = meta ? meta['io.modelcontextprotocol/protocolVersion'] : undefined;
    const mVer = typeof mVerRaw === 'string' && mVerRaw.trim().length > 0 ? mVerRaw.trim() : undefined;

    if (hVer !== undefined && mVer !== undefined && hVer !== mVer) {
      return rpcErrorResp(id, -32020, 'MCP-Protocol-Version header and params._meta version mismatch', { status: 400 });
    }

    // Section 4.1 Step 1: Legacy initialize path (never returns Era 2 -32022 for Era 1 initialize probes).
    if (method === 'initialize' && hVer !== '2026-07-28' && mVer !== '2026-07-28') {
      const clientProto = typeof params.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const negotiated = ERA1_SUPPORTED_VERSIONS.includes(clientProto) ? clientProto : '2025-11-25';
      return rpcResultResp(
        id,
        {
          protocolVersion: negotiated,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { ...RELAY_V2_SERVER_INFO },
          instructions: RELAY_V2_MCP_INSTRUCTIONS,
        },
        negotiated,
      );
    }

    // Section 4.1 Step 2: Standard version extraction, validation, and Era selection.
    const requestedVersion = hVer ?? mVer;
    if (requestedVersion !== undefined && !SUPPORTED_VERSION_SET.has(requestedVersion)) {
      return rpcErrorResp(id, -32022, 'UnsupportedProtocolVersionError', {
        status: 400,
        data: { supported: [...RELAY_V2_SUPPORTED_MCP_VERSIONS], requested: requestedVersion },
      });
    }

    const isEra2 = method === 'server/discover' || requestedVersion === '2026-07-28';
    const activeVersion = isEra2 ? '2026-07-28' : (requestedVersion ?? '2025-03-26');

    if (isEra2) {
      return await this.dispatchEra2(req, auth.grant, method, params, hasId, id);
    }
    return await this.dispatchEra1(req, auth.grant, method, params, hasId, id, activeVersion);
  }

  private async dispatchEra2(
    req: Request,
    grant: RelayV2GrantRecord,
    method: string,
    params: Record<string, unknown>,
    hasId: boolean,
    id: RpcId,
  ): Promise<Response> {
    const mcpMethodHdr = req.headers.get('mcp-method');
    if (mcpMethodHdr !== null && mcpMethodHdr !== method) {
      return jsonResp(400, { error: 'mcp_method_mismatch', code: 'mcp_method_mismatch' });
    }

    const toolName = typeof params.name === 'string' ? params.name : '';
    const toolArgs =
      params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};

    const mcpNameHdr = req.headers.get('mcp-name');
    if (mcpNameHdr !== null) {
      if (method !== 'tools/call' || mcpNameHdr !== toolName) {
        return jsonResp(400, { error: 'mcp_name_mismatch', code: 'mcp_name_mismatch' });
      }
    }

    const mcpParamSessionHdr = req.headers.get('mcp-param-session-id');
    if (mcpParamSessionHdr !== null) {
      if (method !== 'tools/call' || !RELAY_V2_SESSION_SCOPED_TOOLS.has(toolName)) {
        return jsonResp(400, { error: 'unexpected_mcp_param_session_id', code: 'unexpected_mcp_param_session_id' });
      }
      if (typeof toolArgs.session_id !== 'string' || mcpParamSessionHdr !== toolArgs.session_id) {
        return jsonResp(400, { error: 'mcp_param_session_id_mismatch', code: 'mcp_param_session_id_mismatch' });
      }
    }

    // Era 2 notifications return HTTP 202 empty body with no resultType.
    if (!hasId) {
      return new Response(null, { status: 202, headers: { 'mcp-protocol-version': '2026-07-28' } });
    }

    if (method === 'initialize' || method === 'ping' || isForbiddenMcpMethod(method)) {
      return rpcErrorResp(id, -32601, 'Method not found', { protocolVersion: '2026-07-28' });
    }

    if (method === 'server/discover') {
      return rpcResultResp(
        id,
        wrapEra2Result({
          protocolVersion: '2026-07-28',
          serverInfo: { ...RELAY_V2_SERVER_INFO },
          capabilities: { tools: { listChanged: false } },
          tools: buildRelayV2ToolListForEra('2026-07-28'),
          instructions: RELAY_V2_MCP_INSTRUCTIONS,
          ttlMs: RELAY_V2_CACHE_TTL_MS,
          cacheScope: 'private',
        }),
        '2026-07-28',
      );
    }

    if (method === 'tools/list') {
      return rpcResultResp(
        id,
        wrapEra2Result({
          tools: buildRelayV2ToolListForEra('2026-07-28'),
          ttlMs: RELAY_V2_CACHE_TTL_MS,
          cacheScope: 'private',
        }),
        '2026-07-28',
      );
    }

    if (method === 'tools/call') {
      if (!isRelayV2ToolName(toolName)) {
        return rpcErrorResp(id, -32602, 'Unknown tool: ' + toolName, { protocolVersion: '2026-07-28' });
      }
      const outcome = await executeRelayV2Tool({
        store: this.opts.store,
        grant,
        toolName,
        args: toolArgs,
        pubsub: this.pubsub,
        driverBridges: this.opts.driverBridges,
        ephemeralInjectedTokens: this.ephemeralInjectedTokens,
        waitCapMs: this.opts.waitCapMs ?? RELAY_V2_MCP_WAIT_CAP_MS,
        dataVersionPollMs: this.opts.dataVersionPollMs,
        signal: AbortSignal.any([req.signal, this.stopping.signal]),
        now: this.now,
      });
      const payload = outcome.ok ? (outcome.data ?? {}) : (outcome.error ?? { error: 'tool_error' });
      return rpcResultResp(
        id,
        wrapEra2Result({
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
          ...(outcome.ok ? {} : { isError: true }),
        }),
        '2026-07-28',
      );
    }

    return rpcErrorResp(id, -32601, 'Method not found', { protocolVersion: '2026-07-28' });
  }

  private async dispatchEra1(
    req: Request,
    grant: RelayV2GrantRecord,
    method: string,
    params: Record<string, unknown>,
    hasId: boolean,
    id: RpcId,
    activeVersion: string,
  ): Promise<Response> {
    if (!hasId) {
      return new Response(null, { status: 202, headers: { 'mcp-protocol-version': activeVersion } });
    }
    if (isForbiddenMcpMethod(method)) {
      return rpcErrorResp(id, -32601, 'Method not found', { protocolVersion: activeVersion });
    }
    if (method === 'ping') {
      return rpcResultResp(id, {}, activeVersion);
    }
    if (method === 'tools/list') {
      return rpcResultResp(id, { tools: buildRelayV2ToolListForEra('2025') }, activeVersion);
    }
    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      if (!isRelayV2ToolName(toolName)) {
        return rpcErrorResp(id, -32602, 'Unknown tool: ' + toolName, { protocolVersion: activeVersion });
      }
      const outcome = await executeRelayV2Tool({
        store: this.opts.store,
        grant,
        toolName,
        args: toolArgs,
        pubsub: this.pubsub,
        driverBridges: this.opts.driverBridges,
        ephemeralInjectedTokens: this.ephemeralInjectedTokens,
        waitCapMs: this.opts.waitCapMs ?? RELAY_V2_MCP_WAIT_CAP_MS,
        dataVersionPollMs: this.opts.dataVersionPollMs,
        signal: AbortSignal.any([req.signal, this.stopping.signal]),
        now: this.now,
      });
      const payload = outcome.ok ? (outcome.data ?? {}) : (outcome.error ?? { error: 'tool_error' });
      return rpcResultResp(
        id,
        {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
          ...(outcome.ok ? {} : { isError: true }),
        },
        activeVersion,
      );
    }
    return rpcErrorResp(id, -32601, 'Method not found', { protocolVersion: activeVersion });
  }
}

export function startRelayV2Server(opts: RelayV2ServerOptions): RelayV2ServerHandle {
  const hostname = opts.hostname ?? RELAY_V2_DEFAULT_HOST;
  const port = opts.port ?? RELAY_V2_DEFAULT_PORT;
  const listenerRouteClass = classifyListenerRouteClass({
    host: hostname,
    behindServe: opts.behindServe,
    funnel: opts.funnel,
  });
  const releaseSha = opts.releaseSha ?? computeRelayV2ReleaseSha();
  const configHash = computeRelayV2ConfigHash({
    host: hostname,
    port,
    behindServe: opts.behindServe,
    funnel: opts.funnel,
  });

  assertRelayV2CanaryAdmission(opts.store, {
    releaseSha,
    configHash,
    listenerRouteClass,
    requireCanary: opts.requireCanary,
    host: hostname,
    port,
    behindServe: opts.behindServe,
    funnel: opts.funnel,
    now: opts.now ? new Date(opts.now()) : undefined,
  });

  const handler = new RelayV2HttpHandler({ ...opts, hostname, port });
  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: Math.max(handler.maxBodyBytes, RELAY_V2_WORKER_MAX_BODY_BYTES),
    idleTimeout: opts.idleTimeoutSeconds ?? 35,
    ...(opts.tls ? { tls: opts.tls } : {}),
    fetch: (req, srv) => {
      const ipInfo = srv.requestIP(req);
      return handler.handle(req, ipInfo?.address ?? null, ipInfo?.port, {
        timeout: (r, sec) => srv.timeout(r, sec),
      });
    },
    error: () => jsonResp(500, { error: 'internal_error', code: 'internal_error' }),
  });

  const boundPort = server.port ?? port;
  handler.setPort(boundPort);
  const scheme = opts.tls ? 'https' : 'http';
  const urlHost = hostname.includes(':') && !hostname.startsWith('[') ? '[' + hostname + ']' : hostname;
  const base = scheme + '://' + urlHost + ':' + boundPort;

  let sweeper: RelayV2Sweeper | undefined;
  if (opts.enableSweeper !== false) {
    sweeper = new RelayV2Sweeper({
      store: opts.store,
      pubsub: handler.pubsub,
      quarantine: handler.quarantine,
      ephemeralInjectedTokens: handler.ephemeralInjectedTokens,
      intervalMs: opts.sweeperIntervalMs,
      now: opts.now,
    });
    sweeper.start();
  }

  let workerUds: WorkerUdsServerHandle | undefined;
  let workerUdsGrant: LocalUdsWorkerGrantResult | undefined;
  let udsWorkerServer: RelayV2WorkerServer | undefined;
  if (opts.enableWorkerUds) {
    try {
      workerUdsGrant = ensureLocalUdsWorkerSecretAndGrant(opts.store, {
        env: opts.workerUdsEnv,
        secretPath: opts.workerUdsSecretPath,
        targetId: opts.workerUdsTargetId,
        now: opts.now ? new Date(opts.now()) : undefined,
      });
      udsWorkerServer = new RelayV2WorkerServer({
        store: opts.store,
        listenerRouteClass: 'loopback',
        expectedAudience: () => 'unix://gbrain-relay-v2',
        pubsub: handler.pubsub,
        quarantine: handler.quarantine,
        ephemeralInjectedTokens: handler.ephemeralInjectedTokens,
        dataVersionPollMs: opts.dataVersionPollMs,
        now: opts.now,
      });
      workerUds = startWorkerUdsServer({
        socketPath: opts.workerUdsSocketPath,
        env: opts.workerUdsEnv,
        maxBodyBytes: RELAY_V2_WORKER_MAX_BODY_BYTES,
        idleTimeoutSeconds: opts.idleTimeoutSeconds ?? 35,
        handle: (req, peerIp, peerPort, serverRef) => {
          const pathname = extractPathname(req.url);
          if (!pathname || !pathname.startsWith(RELAY_V2_WORKER_PREFIX)) {
            return Promise.resolve(jsonResp(404, { error: 'not_found', code: 'not_found' }));
          }
          return udsWorkerServer!.handle(req, pathname, peerIp, peerPort, serverRef);
        },
      });
    } catch (err) {
      sweeper?.stop();
      void server.stop(true);
      throw err;
    }
  }

  return {
    hostname,
    port: boundPort,
    listenerRouteClass,
    mcpUrl: base + RELAY_V2_MCP_PATH,
    eventsUrlTemplate: base + '/relay/v2/sessions/:session_id/events',
    workerBaseUrl: base + '/relay/v2/worker',
    releaseSha,
    configHash,
    pubsub: handler.pubsub,
    handler,
    workerServer: handler.workerServer,
    ...(sweeper ? { sweeper } : {}),
    ...(workerUds ? { workerUds } : {}),
    ...(workerUdsGrant ? { workerUdsGrant } : {}),
    stop: async () => {
      sweeper?.stop();
      udsWorkerServer?.shutdown();
      if (workerUds) await workerUds.stop();
      handler.shutdown();
      await server.stop(true);
    },
  };
}
