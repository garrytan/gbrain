/**
 * Dependency-inverted single-port --surface both server for Agent Relay v1 + v2
 * (Section 2.3 item 4).
 *
 * ZERO imports from src/relay/**: src/commands/relay.ts injects the v1 handler
 * via CombinedV1SurfaceAdapter. Requires an explicit bind hostname (refusing
 * ambiguous implicit defaults) and enforces v1's strict 32768-byte pre-auth
 * Content-Length / no-Transfer-Encoding cap BEFORE reading req.body.
 */
import { RELAY_V2_DEFAULT_MAX_BODY_BYTES } from './auth.ts';
import type { RelayV2HttpHandler, RelayV2HttpServerRef } from './mcp-server.ts';
import { RELAY_V2_WORKER_MAX_BODY_BYTES } from './worker-server.ts';

export interface CombinedV1SurfaceAdapter {
  handle(req: Request, peerIp: string | null): Promise<Response>;
  setPort(port: number): void;
  shutdown(): void;
  /** Strict pre-auth body cap for Relay v1 (32768 bytes). */
  maxBodyBytes: number;
  endpointPath?: string;
}

export interface CombinedRelayServerOptions {
  /** Explicit IP literal or hostname — required for --surface both. */
  hostname: string;
  port: number;
  tls?: { cert: string; key: string; passphrase?: string };
  v1: CombinedV1SurfaceAdapter;
  v2: RelayV2HttpHandler;
  idleTimeoutSeconds?: number;
}

export interface CombinedRelayServerHandle {
  hostname: string;
  port: number;
  v1Url: string;
  v2McpUrl: string;
  v2EventsUrlTemplate: string;
  stop(): Promise<void>;
}

const JSON_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

const CONTENT_LENGTH_RE = /^\d{1,7}$/;

function jsonErr(status: number, code: string): Response {
  return new Response(JSON.stringify({ error: code }), { status, headers: JSON_HEADERS });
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
 * Enforce strict route-specific pre-auth framing on /relay/mcp BEFORE req.body
 * is read, preserving v1's 32768-byte body ceiling even when the shared
 * Bun.serve listener raises maxRequestBodySize for /relay/v2/* routes.
 */
function enforceV1PreBodyCap(req: Request, maxBodyBytes: number): Response | null {
  if (req.method === 'GET' || req.method === 'HEAD') return null;
  if (req.headers.has('transfer-encoding')) {
    return jsonErr(411, 'length_required');
  }
  const cl = req.headers.get('content-length');
  if (cl === null) {
    return jsonErr(411, 'length_required');
  }
  const trimmed = cl.trim();
  if (!CONTENT_LENGTH_RE.test(trimmed)) {
    return jsonErr(400, 'bad_request');
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return jsonErr(400, 'bad_request');
  }
  if (parsed > maxBodyBytes) {
    return jsonErr(413, 'payload_too_large');
  }
  return null;
}

export function startCombinedRelayServer(opts: CombinedRelayServerOptions): CombinedRelayServerHandle {
  const hostname = opts.hostname?.trim();
  if (!hostname) {
    throw new Error(
      'gbrain relay serve --surface both requires an explicit --host <ip> (v1 defaults to LAN while v2 defaults to loopback)',
    );
  }
  const v1Path = opts.v1.endpointPath ?? '/relay/mcp';
  const v2Cap = opts.v2.maxBodyBytes ?? RELAY_V2_DEFAULT_MAX_BODY_BYTES;
  const listenerBodyCap = Math.max(opts.v1.maxBodyBytes, v2Cap, RELAY_V2_WORKER_MAX_BODY_BYTES);

  const server = Bun.serve({
    hostname,
    port: opts.port,
    maxRequestBodySize: listenerBodyCap,
    idleTimeout: opts.idleTimeoutSeconds ?? 35,
    ...(opts.tls ? { tls: opts.tls } : {}),
    fetch: (req, srv) => {
      const pathname = extractPathname(req.url);
      if (pathname === null) return jsonErr(400, 'bad_request');
      const ipInfo = srv.requestIP(req);
      const peerIp = ipInfo?.address ?? null;
      const peerPort = ipInfo?.port;

      if (pathname === v1Path) {
        const capErr = enforceV1PreBodyCap(req, opts.v1.maxBodyBytes);
        if (capErr) return capErr;
        return opts.v1.handle(req, peerIp);
      }

      if (pathname === '/relay/v2/mcp' || pathname.startsWith('/relay/v2/')) {
        const srvRef: RelayV2HttpServerRef = {
          timeout: (r, sec) => srv.timeout(r, sec),
        };
        return opts.v2.handle(req, peerIp, peerPort, srvRef);
      }

      return jsonErr(404, 'not_found');
    },
    error: () => jsonErr(500, 'internal_error'),
  });

  const boundPort = server.port ?? opts.port;
  opts.v1.setPort(boundPort);
  opts.v2.setPort(boundPort);

  const scheme = opts.tls ? 'https' : 'http';
  const urlHost = hostname.includes(':') && !hostname.startsWith('[') ? '[' + hostname + ']' : hostname;
  const base = scheme + '://' + urlHost + ':' + boundPort;

  return {
    hostname,
    port: boundPort,
    v1Url: base + v1Path,
    v2McpUrl: base + '/relay/v2/mcp',
    v2EventsUrlTemplate: base + '/relay/v2/sessions/:session_id/events',
    stop: async () => {
      opts.v1.shutdown();
      opts.v2.shutdown();
      await server.stop(true);
    },
  };
}
