/**
 * Hardened Direct Tailnet LocalAPI WhoIs verification for GBrain Agent Relay v2
 * (Section 7.1).
 *
 * Strictly active ONLY on direct private Tailnet binds (100.64.0.0/10 or
 * fd7a:115c:a1e0::/48 with behindServe=false and funnel=false). Refused behind
 * --behind-serve / --funnel, rejects Tailscale-* proxy headers, refuses self-IP
 * spoofing (both pre-LocalAPI and via parsed /32 & /128 Node.Addresses + optional
 * /localapi/v0/status Self.StableID check), enforces valid peerPort (1..65535),
 * and verifies LocalAPI Unix socket ownership & wall-clock / byte bounds.
 */
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname } from 'node:path';
import { collectLocalInterfaceIps, isTailnetAddress, normalizeIpAddress } from './auth.ts';
import type { RelayV2ListenerRouteClass, RelayV2TailnetIdentity } from './types.ts';

export const TAILNET_WHOIS_DEFAULT_SOCKET_PATH = '/var/run/tailscale/tailscaled.sock';
export const TAILNET_WHOIS_DEFAULT_TIMEOUT_MS = 2_000;
export const TAILNET_WHOIS_MAX_RESPONSE_BYTES = 65_536;
const TAILNET_TAG_RE = /^tag:[A-Za-z0-9_-]+$/;

export interface TailnetWhoIsResolverOptions {
  socketPath?: string;
  timeoutMs?: number;
  localInterfaceIps?: ReadonlySet<string>;
  requirePeerPort?: boolean;
  skipSocketOwnerCheck?: boolean;
  selfNodeId?: string;
  verifySelfNodeId?: boolean;
  env?: Record<string, string | undefined>;
}

export type DirectTailnetWhoIsResult =
  | { ok: true; identity: RelayV2TailnetIdentity; peerIp: string; peerPort: number }
  | { ok: false; reason: string; status: 403 };

export function parseTailnetHostCidr(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const slash = trimmed.indexOf('/');
  if (slash === -1) {
    const norm = normalizeIpAddress(trimmed);
    return isTailnetAddress(norm) ? norm : null;
  }
  const hostPart = trimmed.slice(0, slash);
  const prefixPart = trimmed.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixPart)) return null;
  const prefix = Number.parseInt(prefixPart, 10);
  const norm = normalizeIpAddress(hostPart);
  if (!isTailnetAddress(norm)) return null;
  const isV6 = norm.includes(':');
  if (isV6 && prefix !== 128) return null;
  if (!isV6 && prefix !== 32) return null;
  return norm;
}

export function resolveVerifiedTailscaleSocketPath(opts: {
  socketPath?: string;
  env?: Record<string, string | undefined>;
  skipSocketOwnerCheck?: boolean;
} = {}): { ok: true; socketPath: string } | { ok: false; reason: string } {
  const env = opts.env ?? process.env;
  const rawPath =
    opts.socketPath ??
    env.GBRAIN_RELAY_V2_TAILSCALE_SOCK ??
    env.TAILSCALE_LOCALAPI_SOCK ??
    TAILNET_WHOIS_DEFAULT_SOCKET_PATH;

  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return { ok: false, reason: 'tailnet_socket_invalid' };
  }

  try {
    const resolvedPath = realpathSync(rawPath);
    const st = statSync(resolvedPath);
    if (!st.isSocket()) return { ok: false, reason: 'tailnet_socket_not_uds' };
    if (process.platform !== 'win32' && !opts.skipSocketOwnerCheck) {
      const myUid = process.getuid?.();
      if (st.uid !== 0 && (myUid === undefined || st.uid !== myUid)) {
        return { ok: false, reason: 'tailnet_socket_untrusted_owner' };
      }
      const parentSt = lstatSync(dirname(resolvedPath));
      if ((parentSt.mode & 0o002) !== 0 && (parentSt.mode & 0o1000) === 0) {
        return { ok: false, reason: 'tailnet_socket_insecure_dir' };
      }
    }
    return { ok: true, socketPath: resolvedPath };
  } catch {
    return { ok: false, reason: 'tailnet_socket_unavailable' };
  }
}

function queryLocalApiJson(
  socketPath: string,
  path: string,
  timeoutMs: number,
): Promise<{ ok: true; data: unknown } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let req: ReturnType<typeof httpRequest> | null = null;

    const done = (val: { ok: true; data: unknown } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(val);
    };

    const wallTimer = setTimeout(() => {
      try { req?.destroy(); } catch { /* silent-read-ok */ }
      done({ ok: false, reason: 'tailnet_whois_timeout' });
    }, Math.max(50, timeoutMs));
    wallTimer.unref?.();

    try {
      req = httpRequest(
        {
          socketPath,
          method: 'GET',
          path,
          headers: { Host: 'local-tailscaled.sock' },
          timeout: timeoutMs,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.destroy();
            done({ ok: false, reason: 'tailnet_whois_http_' + String(res.statusCode ?? 0) });
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            total += buf.byteLength;
            if (total > TAILNET_WHOIS_MAX_RESPONSE_BYTES) {
              res.destroy();
              req?.destroy();
              done({ ok: false, reason: 'tailnet_whois_response_too_large' });
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
              done({ ok: true, data: parsed });
            } catch {
              done({ ok: false, reason: 'tailnet_whois_invalid_json' });
            }
          });
          res.on('error', () => done({ ok: false, reason: 'tailnet_whois_stream_error' }));
        },
      );
      req.on('timeout', () => { req?.destroy(); done({ ok: false, reason: 'tailnet_whois_timeout' }); });
      req.on('error', () => done({ ok: false, reason: 'tailnet_whois_connect_error' }));
      req.end();
    } catch {
      done({ ok: false, reason: 'tailnet_whois_connect_error' });
    }
  });
}

export async function verifyDirectTailnetWhoIs(params: {
  listenerRouteClass: RelayV2ListenerRouteClass;
  peerIp: string | undefined;
  peerPort: number | undefined;
  options?: TailnetWhoIsResolverOptions;
}): Promise<DirectTailnetWhoIsResult> {
  const opts = params.options ?? {};
  if (params.listenerRouteClass === 'proxied') {
    return { ok: false, reason: 'tailnet_whois_rejected_behind_serve', status: 403 };
  }
  if (params.listenerRouteClass !== 'tailnet') {
    return { ok: false, reason: 'tailnet_whois_requires_tailnet_listener', status: 403 };
  }
  if (!params.peerIp) return { ok: false, reason: 'missing_peer_ip', status: 403 };

  const normalizedPeerIp = normalizeIpAddress(params.peerIp);
  if (!isTailnetAddress(normalizedPeerIp)) {
    return { ok: false, reason: 'non_tailnet_peer_rejected', status: 403 };
  }

  const localIps = opts.localInterfaceIps ?? collectLocalInterfaceIps();
  const normalizedLocalIps = new Set<string>();
  for (const ip of localIps) normalizedLocalIps.add(normalizeIpAddress(ip));

  if (normalizedLocalIps.has(normalizedPeerIp)) {
    return { ok: false, reason: 'tailnet_self_ip_rejected', status: 403 };
  }

  const requirePort = opts.requirePeerPort !== false;
  const validPort =
    params.peerPort !== undefined &&
    Number.isInteger(params.peerPort) &&
    params.peerPort >= 1 &&
    params.peerPort <= 65535;
  if (requirePort && !validPort) {
    return { ok: false, reason: 'tailnet_whois_missing_peer_port', status: 403 };
  }

  const sockCheck = resolveVerifiedTailscaleSocketPath({
    socketPath: opts.socketPath,
    env: opts.env,
    skipSocketOwnerCheck: opts.skipSocketOwnerCheck,
  });
  if (!sockCheck.ok) return { ok: false, reason: sockCheck.reason, status: 403 };

  const timeoutMs = opts.timeoutMs ?? TAILNET_WHOIS_DEFAULT_TIMEOUT_MS;
  const addr = validPort
    ? (normalizedPeerIp.includes(':') ? '[' + normalizedPeerIp + ']:' + params.peerPort : normalizedPeerIp + ':' + params.peerPort)
    : normalizedPeerIp;

  let selfNodeId = opts.selfNodeId;
  if (!selfNodeId && opts.verifySelfNodeId) {
    const statusRes = await queryLocalApiJson(sockCheck.socketPath, '/localapi/v0/status', timeoutMs);
    if (!statusRes.ok) return { ok: false, reason: statusRes.reason, status: 403 };
    const selfNode = (statusRes.data as { Self?: { StableID?: unknown; ID?: unknown } } | null)?.Self;
    const rawSelf = selfNode?.StableID ?? selfNode?.ID;
    if (typeof rawSelf === 'string' || typeof rawSelf === 'number') selfNodeId = String(rawSelf).trim();
  }

  const whoisRes = await queryLocalApiJson(
    sockCheck.socketPath,
    '/localapi/v0/whois?addr=' + encodeURIComponent(addr),
    timeoutMs,
  );
  if (!whoisRes.ok) return { ok: false, reason: whoisRes.reason, status: 403 };

  const parsed = whoisRes.data as {
    Node?: { StableID?: unknown; ID?: unknown; Tags?: unknown; Addresses?: unknown; Self?: unknown };
  } | null;
  const node = parsed?.Node;
  if (!node || typeof node !== 'object') return { ok: false, reason: 'tailnet_whois_missing_node', status: 403 };
  if (node.Self === true) return { ok: false, reason: 'tailnet_self_ip_rejected', status: 403 };

  const rawNodeId = node.StableID ?? node.ID;
  const nodeId = typeof rawNodeId === 'string' || typeof rawNodeId === 'number' ? String(rawNodeId).trim() : '';
  if (!nodeId) return { ok: false, reason: 'tailnet_whois_missing_node_id', status: 403 };
  if (selfNodeId && nodeId === selfNodeId) return { ok: false, reason: 'tailnet_self_ip_rejected', status: 403 };

  if (!Array.isArray(node.Addresses) || node.Addresses.length === 0) {
    return { ok: false, reason: 'tailnet_whois_missing_addresses', status: 403 };
  }
  const parsedAddresses: string[] = [];
  for (const rawAddr of node.Addresses) {
    if (typeof rawAddr !== 'string') return { ok: false, reason: 'tailnet_whois_invalid_address', status: 403 };
    const hostIp = parseTailnetHostCidr(rawAddr);
    if (!hostIp) return { ok: false, reason: 'tailnet_whois_invalid_address', status: 403 };
    if (normalizedLocalIps.has(hostIp)) return { ok: false, reason: 'tailnet_self_ip_rejected', status: 403 };
    parsedAddresses.push(hostIp);
  }
  if (!parsedAddresses.includes(normalizedPeerIp)) {
    return { ok: false, reason: 'tailnet_whois_ip_mismatch', status: 403 };
  }

  const tags = Array.isArray(node.Tags)
    ? node.Tags.filter((t): t is string => typeof t === 'string' && TAILNET_TAG_RE.test(t))
    : [];

  return { ok: true, identity: { node_id: nodeId, tags }, peerIp: normalizedPeerIp, peerPort: validPort ? params.peerPort! : 0 };
}

export function createTailnetWhoIsResolver(
  opts: TailnetWhoIsResolverOptions = {},
): (peerIp: string, peerPort?: number) => Promise<RelayV2TailnetIdentity | null> {
  return async (peerIp: string, peerPort?: number): Promise<RelayV2TailnetIdentity | null> => {
    const res = await verifyDirectTailnetWhoIs({
      listenerRouteClass: 'tailnet',
      peerIp,
      peerPort,
      options: opts,
    });
    return res.ok ? res.identity : null;
  };
}
