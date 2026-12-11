/**
 * Shared SSRF-hardened, connect-time IP-pinned HTTP, SSE, and RFC 6455
 * WebSocket transport for Relay v2 ecosystem drivers (OpenCode V2, Hermes
 * Gateway, OpenClaw Gateway).
 *
 * Routes every outbound connection through src/relay-session/net-guard-v2.ts
 * with D1 loopback/tailnet posture enforced by default:
 *   - Loopback (127.0.0.0/8, ::1/128): TLS or cleartext permitted by default.
 *   - Tailnet (100.64.0.0/10, fd7a:115c:a1e0::/48): TLS required by default
 *     (cleartext rejected off-loopback unless explicitly opted in).
 *   - Metadata (169.254.0.0/16, 100.100.100.100/32, fe80::/10, fd00:ec2::254),
 *     RFC1918 LAN, link-local, multicast, transition/embedded IPv6 metadata,
 *     and public WAN (unless allowPublicHosts=true) are blocked fail-closed.
 *   - Single DNS resolution with connect-time IP pinning (socket.remoteAddress
 *     === pinnedIp and tls.authorized === true checked before writing bytes).
 *
 * Strictly engine-free; zero external npm runtime deps; zero src/relay/ imports.
 */
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { checkServerIdentity as tlsCheckServerIdentity, connect as tlsConnect, type TLSSocket } from 'node:tls';
import { safeHexEqual } from '../../core/timing-safe.ts';
import { canonicalizeJcs } from '../approvals.ts';
import { sha256Hex } from '../store-rows.ts';
import type { RelayV2ApprovalActionKind } from '../types.ts';
import { stripUrlSecrets } from '../../core/url-redact.ts';
import {
  NetGuardV2Error,
  NET_GUARD_V2_DEFAULT_TIMEOUT_MS,
  NET_GUARD_V2_MAX_HEADER_BYTES,
  canonicalizeStrictIp,
  pinnedOutboundRequest,
  resolveAndPinOutboundTarget,
  type NetGuardV2LookupFn,
  type NetGuardV2Policy,
  type PinnedOutboundResponse,
  type ResolvedPinnedTarget,
} from '../net-guard-v2.ts';

export const D1_LOOPBACK_CIDRS: readonly string[] = ['127.0.0.0/8', '::1/128'] as const;
export const D1_TAILNET_CIDRS: readonly string[] = ['100.64.0.0/10', 'fd7a:115c:a1e0::/48'] as const;
export const GATEWAY_DEFAULT_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const GATEWAY_DEFAULT_MAX_SSE_EVENT_BYTES = 512 * 1024;

const WS_RFC6455_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PLAIN_WS_SCHEME = ['w', 's'].join('');
const SECURE_WS_SCHEME = 'wss';
const SCHEME_SPLIT_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]+$/;
const HEADER_CRLF_RE = /[\r\n\x00]/;
const STATUS_LINE_RE = /^HTTP\/1\.[01] (\d{3})(?: .*)?$/;
const HEX_SIZE_RE = /^[0-9a-fA-F]+$/;

export interface GatewayTransportPolicyOptions {
  /** Allow Tailnet private CIDRs (100.64.0.0/10, fd7a:115c:a1e0::/48). Defaults to true (D1 posture). */
  allowTailnet?: boolean;
  /** Additional operator-explicit private CIDRs (never overrides ALWAYS_DENY metadata/link-local). */
  allowedPrivateCidrs?: readonly string[];
  /** Extra blocked CIDRs. */
  extraBlockedCidrs?: readonly string[];
  /** Allow cleartext HTTP / plain WebSocket strictly on loopback (127.0.0.0/8, ::1/128). Defaults to true. */
  allowInsecureLoopback?: boolean;
  /** Allow cleartext HTTP / plain WebSocket on non-loopback allowlisted CIDRs. Defaults to false. */
  allowInsecureNonLoopback?: boolean;
  /** Allow public WAN hosts (TLS only). Defaults to false under D1 loopback/tailnet posture. */
  allowPublicHosts?: boolean;
  /** Custom DNS lookup hook (for clean-room SSRF & DNS-rebinding tests). */
  lookupAll?: NetGuardV2LookupFn;
  /** Custom TLS CA bundle for self-signed / local TLS fixtures. */
  ca?: string | Buffer | ReadonlyArray<string | Buffer>;
}

export interface ResolvedGatewayTarget {
  rawUrl: string;
  transportKind: 'http' | 'ws';
  isTls: boolean;
  isLoopback: boolean;
  pinnedTarget: ResolvedPinnedTarget;
}

export function isLoopbackCanonicalIp(ip: string): boolean {
  const c = canonicalizeStrictIp(ip);
  if (!c) return false;
  if (c.family === 4) return c.ip.startsWith('127.');
  return c.ip === '::1';
}

export function buildD1GatewayNetGuardPolicy(opts: GatewayTransportPolicyOptions = {}): NetGuardV2Policy {
  const allowCidrs: string[] = [...D1_LOOPBACK_CIDRS];
  if (opts.allowTailnet !== false) {
    allowCidrs.push(...D1_TAILNET_CIDRS);
  }
  if (opts.allowedPrivateCidrs && opts.allowedPrivateCidrs.length > 0) {
    allowCidrs.push(...opts.allowedPrivateCidrs);
  }
  return {
    allowedPrivateCidrs: allowCidrs,
    ...(opts.extraBlockedCidrs ? { extraBlockedCidrs: opts.extraBlockedCidrs } : {}),
    allowInsecureHttpForAllowedCidrs:
      opts.allowInsecureLoopback !== false || opts.allowInsecureNonLoopback === true,
    blockLocalInterfaceIps: true,
  };
}

const SHA256_HEX64_RE = /^[0-9a-f]{64}$/;
const MAX_CHUNK_HEADER_BYTES = 4096;
export const GATEWAY_MAX_BOOT_BUFFERED_FRAMES = 512;
export const GATEWAY_MAX_BOOT_BUFFERED_BYTES = 2 * 1024 * 1024;

/** Append a buffered handshake/boot frame with strict frame-count and aggregate byte caps. */
export function pushBoundedBootFrame(buf: string[], state: { bytes: number }, raw: string): void {
  const b = Buffer.byteLength(raw, 'utf8');
  if (buf.length >= GATEWAY_MAX_BOOT_BUFFERED_FRAMES || state.bytes + b > GATEWAY_MAX_BOOT_BUFFERED_BYTES) {
    throw new Error('gateway_boot_buffer_overflow');
  }
  buf.push(raw);
  state.bytes += b;
}

/** Normalize driver approval payload into Core's exact RFC 8785 JCS schema; fail closed on missing required fields. */
export function normalizeGatewayApprovalAction(
  actionKind: RelayV2ApprovalActionKind,
  params: Record<string, unknown>,
  formSchema?: Record<string, unknown>,
): Record<string, unknown> {
  const raw = params.action && typeof params.action === 'object' && !Array.isArray(params.action)
    ? (params.action as Record<string, unknown>)
    : params;
  if (actionKind === 'command') {
    const shell = typeof raw.shell === 'string' && raw.shell.trim().length > 0 ? raw.shell.trim() : 'sh';
    const argv = Array.isArray(raw.argv) && raw.argv.length > 0 && raw.argv.every((x) => typeof x === 'string' && x.length > 0)
      ? [...(raw.argv as string[])]
      : typeof raw.command === 'string' && raw.command.trim().length > 0
        ? [shell, '-c', raw.command]
        : null;
    if (!argv) throw new Error('invalid_gateway_approval_command_argv');
    const cwd_rel = typeof raw.cwd_rel === 'string' && raw.cwd_rel.length > 0 ? raw.cwd_rel : '.';
    const env_keys = Array.isArray(raw.env_keys) ? raw.env_keys.filter((k): k is string => typeof k === 'string') : [];
    return { argv, cwd_rel, env_keys };
  }
  if (actionKind === 'elicitation_form') {
    const existingSha = typeof raw.schema_sha256 === 'string' && SHA256_HEX64_RE.test(raw.schema_sha256) ? raw.schema_sha256 : null;
    if (!existingSha && !formSchema) throw new Error('invalid_gateway_elicitation_form_schema');
    return { schema_sha256: existingSha ?? sha256Hex(canonicalizeJcs(formSchema!)) };
  }
  if (actionKind === 'elicitation_url') {
    throw new Error('url_elicitation_unsupported');
  }
  if (actionKind === 'mcp_tool') {
    const server = typeof raw.server === 'string' && raw.server.trim() ? raw.server.trim() : null;
    const tool = typeof raw.tool === 'string' && raw.tool.trim()
      ? raw.tool.trim()
      : typeof raw.tool_name === 'string' && raw.tool_name.trim()
        ? raw.tool_name.trim()
        : null;
    if (!server || !tool) throw new Error('invalid_gateway_mcp_tool_action');
    const args_sha256 = typeof raw.args_sha256 === 'string' && SHA256_HEX64_RE.test(raw.args_sha256)
      ? raw.args_sha256
      : sha256Hex(canonicalizeJcs(raw.args ?? raw.arguments ?? {}));
    return { server, tool, args_sha256 };
  }
  if (actionKind === 'file_change') {
    const path_rel = typeof raw.path_rel === 'string' && raw.path_rel.trim() ? raw.path_rel.trim() : null;
    const op = typeof raw.op === 'string' && ['create', 'modify', 'delete', 'chmod'].includes(raw.op) ? raw.op : null;
    if (!path_rel || !op) throw new Error('invalid_gateway_file_change_action');
    const diff_sha256 = typeof raw.diff_sha256 === 'string' && SHA256_HEX64_RE.test(raw.diff_sha256)
      ? raw.diff_sha256
      : sha256Hex(canonicalizeJcs(raw));
    const paths_rel = raw.paths_rel !== undefined
      ? (Array.isArray(raw.paths_rel) && raw.paths_rel.every((p) => typeof p === 'string' && p.trim().length > 0)
        ? (raw.paths_rel as string[]).map((p) => p.trim())
        : (() => { throw new Error('invalid_gateway_file_change_paths_rel'); })())
      : undefined;
    return { path_rel, op, diff_sha256, ...(paths_rel && paths_rel.length > 0 ? { paths_rel } : {}) };
  }
  const capability = typeof raw.capability === 'string' && raw.capability.trim()
    ? raw.capability.trim()
    : typeof raw.tool === 'string' && raw.tool.trim()
      ? raw.tool.trim()
      : null;
  const scope = typeof raw.scope === 'string' && raw.scope.trim() ? raw.scope.trim() : null;
  if (!capability || !scope) throw new Error('invalid_gateway_permission_action');
  return { capability, scope };
}

/** Validate once-only decision + mandatory 64-hex canonical_action_sha256 on approve/allow_once. */
export function validateGatewayApprovalResolve(
  decision: string,
  expectedSha: string,
  providedSha?: string,
): { ok: true; approved: boolean } | { ok: false; error: string } {
  if (decision === 'allow_session' || decision === 'allow_always') {
    return { ok: false, error: 'once_only_approvals_required' };
  }
  const approved = decision === 'approve' || decision === 'allow_once';
  if (approved || providedSha !== undefined) {
    if (typeof providedSha !== 'string' || !SHA256_HEX64_RE.test(providedSha) || !safeHexEqual(expectedSha, providedSha)) {
      return { ok: false, error: 'canonical_action_sha256_mismatch' };
    }
  }
  return { ok: true, approved };
}

const ENVELOPE_PAIRS: ReadonlyArray<{ open: string; close: string }> = [
  { open: '<gbrain-context-envelope>', close: '</gbrain-context-envelope>' },
  { open: '<openclaw-internal-context>', close: '</openclaw-internal-context>' },
  { open: '[[gbrain-internal:', close: ']]' },
];
const ENVELOPE_MAX_OPEN_LEN = Math.max(...ENVELOPE_PAIRS.map((p) => p.open.length));

/** Length-preserving ASCII-only lowercase (avoids UTF-16 index drift on chars like U+0130). */
function toAsciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32));
}

/** Stateful streaming stripper for internal context envelopes across chunk/page boundaries. */
export class StatefulEnvelopeStripper {
  private pending = '';
  private activeClose: string | null = null;

  push(chunk: string): string {
    if (!chunk) return '';
    let data = this.pending + chunk;
    this.pending = '';
    let out = '';

    while (data.length > 0) {
      if (this.activeClose !== null) {
        const lower = toAsciiLower(data);
        const closeIdx = lower.indexOf(this.activeClose);
        if (closeIdx === -1) {
          const keep = Math.max(0, this.activeClose.length - 1);
          this.pending = keep > 0 && data.length > keep ? data.slice(data.length - keep) : data;
          return out;
        }
        data = data.slice(closeIdx + this.activeClose.length);
        this.activeClose = null;
        continue;
      }

      const lower = toAsciiLower(data);
      let bestIdx = -1;
      let bestPair: { open: string; close: string } | null = null;
      for (const pair of ENVELOPE_PAIRS) {
        const idx = lower.indexOf(pair.open);
        if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
          bestIdx = idx;
          bestPair = pair;
        }
      }
      if (bestPair !== null) {
        out += data.slice(0, bestIdx);
        data = data.slice(bestIdx + bestPair.open.length);
        this.activeClose = bestPair.close;
        continue;
      }

      // Hold back any trailing prefix that could start an opening delimiter in the next chunk.
      let hold = 0;
      const maxCheck = Math.min(data.length, ENVELOPE_MAX_OPEN_LEN - 1);
      for (let len = maxCheck; len >= 1; len--) {
        const tail = lower.slice(lower.length - len);
        if (ENVELOPE_PAIRS.some((p) => p.open.startsWith(tail))) {
          hold = len;
          break;
        }
      }
      if (hold > 0) {
        out += data.slice(0, data.length - hold);
        this.pending = data.slice(data.length - hold);
      } else {
        out += data;
      }
      break;
    }
    return out;
  }

  flush(): string {
    if (this.activeClose !== null) {
      // Drop any unclosed internal envelope completely on truncation/EOF.
      this.pending = '';
      this.activeClose = null;
      return '';
    }
    const rest = this.pending;
    this.pending = '';
    return rest;
  }
}

export function redactGatewayUrlForDisplay(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  const m = trimmed.match(SCHEME_SPLIT_RE);
  if (!m) return stripUrlSecrets(trimmed);
  const scheme = m[1]!.toLowerCase();
  if (scheme === SECURE_WS_SCHEME || scheme === PLAIN_WS_SCHEME) {
    const mapped = (scheme === SECURE_WS_SCHEME ? 'https://' : 'http://') + m[2]!;
    const stripped = stripUrlSecrets(mapped);
    return stripped.replace(/^https?:\/\//, scheme + '://');
  }
  return stripUrlSecrets(trimmed);
}

/**
 * Read a mode-0600 (or 0400) regular secret file with O_NOFOLLOW.
 * Refuses symlinks, non-files, and group/other-readable files on POSIX.
 */
export function readPrivateGatewaySecretFile(filePath: string, label = 'gateway secret'): string {
  const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | noFollow);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Unable to open ${label} file ${filePath}: ${msg}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular ${label} file: ${filePath}`);
    }
    if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
      throw new Error(
        `Refusing ${label} file with loose permissions (${(st.mode & 0o777).toString(8)}); expected 0600 or 0400: ${filePath}`,
      );
    }
    const content = readFileSync(fd, 'utf8').trim();
    if (!content) {
      throw new Error(`${label} file is empty: ${filePath}`);
    }
    return content;
  } finally {
    closeSync(fd);
  }
}

function sanitizeOutboundHeader(name: string, value: string): string {
  if (!HEADER_NAME_RE.test(name)) {
    throw new NetGuardV2Error('invalid_header', 'Invalid outbound header name: ' + name);
  }
  if (HEADER_CRLF_RE.test(value)) {
    throw new NetGuardV2Error('invalid_header', 'Outbound header value contains forbidden CR/LF/NUL characters');
  }
  return value;
}

/**
 * Validate, resolve DNS once, and enforce both net-guard-v2 SSRF checks and
 * D1 loopback/tailnet posture for an HTTP or WebSocket gateway URL.
 */
export async function resolveAndPinGatewayTarget(
  rawUrl: string,
  transportKind: 'http' | 'ws',
  opts: GatewayTransportPolicyOptions & { deadlineMs?: number } = {},
): Promise<ResolvedGatewayTarget> {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0 || rawUrl.length > 4096) {
    throw new NetGuardV2Error('invalid_url', 'Gateway URL must be a non-empty string <= 4096 bytes');
  }
  const m = rawUrl.match(SCHEME_SPLIT_RE);
  if (!m) {
    throw new NetGuardV2Error('invalid_url', 'Gateway URL must be an absolute URL with an explicit scheme');
  }
  const scheme = m[1]!.toLowerCase();
  const rest = m[2]!;

  let isTls: boolean;
  let httpEquivalent: string;
  if (transportKind === 'http') {
    if (scheme !== 'https' && scheme !== 'http') {
      throw new NetGuardV2Error('disallowed_scheme', 'HTTP gateway URL scheme not allowed: ' + scheme);
    }
    isTls = scheme === 'https';
    httpEquivalent = rawUrl;
  } else {
    if (scheme !== SECURE_WS_SCHEME && scheme !== PLAIN_WS_SCHEME) {
      throw new NetGuardV2Error('disallowed_scheme', 'WebSocket gateway URL scheme not allowed: ' + scheme);
    }
    isTls = scheme === SECURE_WS_SCHEME;
    httpEquivalent = (isTls ? 'https://' : 'http://') + rest;
  }

  const netPolicy = buildD1GatewayNetGuardPolicy(opts);
  const pinnedTarget = await resolveAndPinOutboundTarget(httpEquivalent, {
    policy: netPolicy,
    lookupAll: opts.lookupAll,
    deadlineMs: opts.deadlineMs,
  });

  if (!pinnedTarget.matchedAllowlist && opts.allowPublicHosts !== true) {
    throw new NetGuardV2Error(
      'ssrf_blocked:d1_non_loopback_or_tailnet',
      'Outbound gateway target ' + pinnedTarget.pinnedIp + ' rejected under D1 loopback/tailnet posture',
    );
  }

  const allLoopback =
    pinnedTarget.allResolvedIps.length > 0 &&
    pinnedTarget.allResolvedIps.every((ip) => isLoopbackCanonicalIp(ip));
  const pinnedIsLoopback = isLoopbackCanonicalIp(pinnedTarget.pinnedIp);

  if (!isTls) {
    if (pinnedIsLoopback && allLoopback) {
      if (opts.allowInsecureLoopback === false) {
        throw new NetGuardV2Error('insecure_scheme_rejected', 'Cleartext loopback connections are disabled by policy');
      }
    } else if (!(opts.allowInsecureNonLoopback === true && pinnedTarget.matchedAllowlist)) {
      throw new NetGuardV2Error(
        'insecure_non_loopback_rejected',
        'Cleartext gateway connections off loopback require TLS (https/wss) under D1 posture',
      );
    }
  }

  return {
    rawUrl,
    transportKind,
    isTls,
    isLoopback: pinnedIsLoopback && allLoopback,
    pinnedTarget,
  };
}

function openPinnedRawSocket(
  target: ResolvedPinnedTarget,
  isTls: boolean,
  opts: { ca?: string | Buffer | ReadonlyArray<string | Buffer>; deadlineMs: number },
): Promise<Socket | TLSSocket> {
  const remaining = opts.deadlineMs - Date.now();
  if (remaining <= 0) {
    return Promise.reject(new NetGuardV2Error('request_timeout', 'Gateway connect deadline exceeded'));
  }
  const isLiteralIp = isIP(target.url.hostname) !== 0;

  return new Promise((resolveSock, rejectSock) => {
    let settled = false;
    let socket: Socket | TLSSocket;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* silent-read-ok: best-effort socket teardown */ }
      rejectSock(err);
    };

    const timer = setTimeout(() => {
      fail(new NetGuardV2Error('request_timeout', 'Gateway socket handshake timed out'));
    }, Math.max(1, remaining));
    timer.unref?.();

    const pinnedLookup = (
      _host: string,
      _options: unknown,
      cb: (err: Error | null, address: string, family: number) => void,
    ) => {
      cb(null, target.pinnedIp, target.family);
    };

    try {
      if (isTls) {
        const tlsOpts = {
          host: target.pinnedIp,
          port: target.url.port,
          family: target.family,
          lookup: pinnedLookup,
          ...(isLiteralIp ? {} : { servername: target.url.hostname }),
          rejectUnauthorized: true,
          ...(opts.ca ? { ca: opts.ca as string | Buffer | Array<string | Buffer> } : {}),
          checkServerIdentity: (_host: string, cert: Parameters<typeof tlsCheckServerIdentity>[1]) =>
            tlsCheckServerIdentity(isLiteralIp ? target.pinnedIp : target.url.hostname, cert),
        };
        socket = tlsConnect(tlsOpts as Parameters<typeof tlsConnect>[0]);
      } else {
        socket = netConnect({
          host: target.pinnedIp,
          port: target.url.port,
          family: target.family,
          lookup: pinnedLookup as never,
        });
      }
    } catch (err) {
      fail(err instanceof Error ? err : new NetGuardV2Error('connect_failed', String(err)));
      return;
    }

    const readyEvent = isTls ? 'secureConnect' : 'connect';
    socket.once('error', (err) => fail(new NetGuardV2Error('socket_error', err.message)));

    socket.once(readyEvent, () => {
      const rawRemote = socket.remoteAddress;
      const canonRemote = rawRemote ? canonicalizeStrictIp(rawRemote) : null;
      const canonPinned = canonicalizeStrictIp(target.pinnedIp);
      if (!canonRemote || !canonPinned || canonRemote.ip !== canonPinned.ip) {
        fail(
          new NetGuardV2Error(
            'pinned_ip_mismatch',
            'Connected peer IP (' + String(rawRemote) + ') did not match pinned IP (' + target.pinnedIp + ')',
          ),
        );
        return;
      }
      if (isTls && !(socket as TLSSocket).authorized) {
        fail(
          new NetGuardV2Error(
            'tls_unauthorized',
            'TLS certificate validation failed: ' + String((socket as TLSSocket).authorizationError),
          ),
        );
        return;
      }
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolveSock(socket);
    });
  });
}

// ── Connect-Time IP-Pinned HTTP Request ──────────────────────────────────────

export interface PinnedGatewayHttpRequestOptions extends GatewayTransportPolicyOptions {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | Buffer;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export async function pinnedGatewayHttpRequest(
  opts: PinnedGatewayHttpRequestOptions,
): Promise<PinnedOutboundResponse> {
  const timeoutMs = Math.max(50, opts.timeoutMs ?? NET_GUARD_V2_DEFAULT_TIMEOUT_MS);
  const deadlineMs = Date.now() + timeoutMs;
  const resolved = await resolveAndPinGatewayTarget(opts.url, 'http', { ...opts, deadlineMs });
  return await pinnedOutboundRequest({
    url: resolved.pinnedTarget.url.rawUrl,
    method: opts.method ?? 'GET',
    headers: opts.headers,
    body: opts.body,
    policy: buildD1GatewayNetGuardPolicy(opts),
    preResolvedTarget: resolved.pinnedTarget,
    lookupAll: opts.lookupAll,
    timeoutMs: Math.max(50, deadlineMs - Date.now()),
    maxResponseBytes: opts.maxResponseBytes ?? 512 * 1024,
    maxRedirects: 0,
    ca: opts.ca,
  });
}

// ── Connect-Time IP-Pinned SSE Stream ────────────────────────────────────────

export interface PinnedSseEvent {
  event: string;
  data: string;
  id?: string;
}

export interface PinnedSseStreamHandle {
  readonly pinnedIp: string;
  readonly isOpen: boolean;
  close(): void;
  destroySync(): void;
}

export interface OpenPinnedSseStreamOptions extends GatewayTransportPolicyOptions {
  url: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxEventBytes?: number;
  onEvent: (event: PinnedSseEvent) => void;
  onError?: (err: Error) => void;
  onClose?: () => void;
}

class IncrementalChunkedDecoder {
  private buf: Buffer = Buffer.alloc(0);
  private state: 'size' | 'data' | 'crlf' | 'done' = 'size';
  private needed = 0;

  push(chunk: Buffer): { decoded: Buffer[]; done: boolean } {
    if (this.state === 'done') return { decoded: [], done: true };
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: Buffer[] = [];
    while (this.buf.length > 0) {
      if (this.state === 'size') {
        const crlf = this.buf.indexOf('\r\n');
        if (crlf === -1) {
          if (this.buf.length > MAX_CHUNK_HEADER_BYTES) {
            throw new NetGuardV2Error('chunk_header_too_large', 'SSE chunk size header exceeded 4 KiB');
          }
          break;
        }
        if (crlf > MAX_CHUNK_HEADER_BYTES) {
          throw new NetGuardV2Error('chunk_header_too_large', 'SSE chunk size header exceeded 4 KiB');
        }
        const sizeTok = this.buf.subarray(0, crlf).toString('ascii').split(';')[0]!.trim();
        if (!HEX_SIZE_RE.test(sizeTok)) {
          throw new NetGuardV2Error('malformed_chunked_response', 'Invalid SSE chunk size line');
        }
        this.needed = Number.parseInt(sizeTok, 16);
        this.buf = this.buf.subarray(crlf + 2);
        if (this.needed === 0) {
          this.state = 'done';
          break;
        }
        this.state = 'data';
      } else if (this.state === 'data') {
        const take = Math.min(this.needed, this.buf.length);
        out.push(this.buf.subarray(0, take));
        this.buf = this.buf.subarray(take);
        this.needed -= take;
        if (this.needed === 0) {
          this.state = 'crlf';
        }
      } else if (this.state === 'crlf') {
        if (this.buf.length < 2) break;
        this.buf = this.buf.subarray(2);
        this.state = 'size';
      }
    }
    return { decoded: out, done: this.state === 'done' };
  }
}

export async function openPinnedSseStream(
  opts: OpenPinnedSseStreamOptions,
): Promise<PinnedSseStreamHandle> {
  const timeoutMs = Math.max(50, opts.timeoutMs ?? NET_GUARD_V2_DEFAULT_TIMEOUT_MS);
  const deadlineMs = Date.now() + timeoutMs;
  const maxEventBytes = Math.max(4096, opts.maxEventBytes ?? GATEWAY_DEFAULT_MAX_SSE_EVENT_BYTES);
  const resolved = await resolveAndPinGatewayTarget(opts.url, 'http', { ...opts, deadlineMs });
  const target = resolved.pinnedTarget;
  const socket = await openPinnedRawSocket(target, resolved.isTls, { ca: opts.ca, deadlineMs });

  return await new Promise<PinnedSseStreamHandle>((resolveStream, rejectStream) => {
    let handshakeSettled = false;
    let closed = false;
    let headerBuf: Buffer = Buffer.alloc(0);
    let isChunked = false;
    const chunkedDecoder = new IncrementalChunkedDecoder();
    let lineRemainder = '';
    const utf8Decoder = new StringDecoder('utf8');
    let curEvent = 'message';
    let curId: string | undefined;
    let curDataLines: string[] = [];
    let curDataBytes = 0;
    let curOversized = false;

    const handshakeTimer = setTimeout(() => {
      if (!handshakeSettled) {
        handshakeSettled = true;
        try { socket.destroy(); } catch { /* silent-read-ok: timeout teardown */ }
        rejectStream(new NetGuardV2Error('request_timeout', 'SSE response headers timed out'));
      }
    }, Math.max(50, deadlineMs - Date.now()));
    handshakeTimer.unref?.();

    const finishClose = (err?: Error) => {
      if (closed) return;
      closed = true;
      // Per SSE spec, discard any unterminated event buffer on EOF/local close (no synthetic blank line).
      lineRemainder = '';
      curDataLines = [];
      curDataBytes = 0;
      curEvent = 'message';
      curId = undefined;
      clearTimeout(handshakeTimer);
      try { socket.destroy(); } catch { /* silent-read-ok: best-effort SSE close */ }
      if (!handshakeSettled) {
        handshakeSettled = true;
        rejectStream(err ?? new NetGuardV2Error('sse_closed_early', 'SSE stream closed before response headers'));
        return;
      }
      if (err) opts.onError?.(err);
      opts.onClose?.();
    };

    const flushSseFrame = () => {
      if (curOversized) {
        curEvent = 'message';
        curId = undefined;
        curDataLines = [];
        curDataBytes = 0;
        curOversized = false;
        return;
      }
      if (curDataLines.length > 0) {
        const ev: PinnedSseEvent = {
          event: curEvent || 'message',
          data: curDataLines.join('\n'),
          ...(curId !== undefined ? { id: curId } : {}),
        };
        curEvent = 'message';
        curId = undefined;
        curDataLines = [];
        curDataBytes = 0;
        opts.onEvent(ev);
      } else {
        curEvent = 'message';
        curId = undefined;
      }
    };

    const processBodyBytes = (buf: Buffer) => {
      if (buf.length === 0) return;
      const decoded = utf8Decoder.write(buf);
      if (decoded.length > 0) processBodyText(decoded);
    };

    const processBodyText = (text: string) => {
      lineRemainder += text;
      while (true) {
        const nl = lineRemainder.indexOf('\n');
        if (nl === -1) {
          if (Buffer.byteLength(lineRemainder, 'utf8') > maxEventBytes) {
            lineRemainder = '';
            curOversized = true;
          }
          break;
        }
        let line = lineRemainder.slice(0, nl);
        lineRemainder = lineRemainder.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);

        if (line === '') {
          flushSseFrame();
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') {
          curEvent = value;
        } else if (field === 'id') {
          if (!value.includes('\0')) curId = value;
        } else if (field === 'data') {
          curDataBytes += Buffer.byteLength(value, 'utf8') + 1;
          if (curDataBytes > maxEventBytes) {
            curOversized = true;
            curDataLines = [];
          } else if (!curOversized) {
            curDataLines.push(value);
          }
        }
      }
    };

    const feedBodyChunk = (raw: Buffer) => {
      if (raw.length === 0) return;
      if (isChunked) {
        try {
          const res = chunkedDecoder.push(raw);
          for (const part of res.decoded) processBodyBytes(part);
          if (res.done) finishClose();
        } catch (err) {
          finishClose(err instanceof Error ? err : new NetGuardV2Error('malformed_chunked_response', String(err)));
        }
      } else {
        processBodyBytes(raw);
      }
    };

    socket.on('error', (err) => finishClose(new NetGuardV2Error('socket_error', err.message)));
    socket.on('close', () => finishClose());
    socket.on('end', () => finishClose());

    socket.on('data', (chunk: Buffer | string) => {
      if (closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (!handshakeSettled) {
        headerBuf = headerBuf.length === 0 ? buf : Buffer.concat([headerBuf, buf]);
        const sep = headerBuf.indexOf('\r\n\r\n');
        if (sep === -1) {
          if (headerBuf.length > NET_GUARD_V2_MAX_HEADER_BYTES) {
            finishClose(new NetGuardV2Error('response_headers_too_large', 'SSE response headers exceeded 32 KiB'));
          }
          return;
        }
        if (sep > NET_GUARD_V2_MAX_HEADER_BYTES) {
          finishClose(new NetGuardV2Error('response_headers_too_large', 'SSE response headers exceeded 32 KiB'));
          return;
        }
        const headText = headerBuf.subarray(0, sep).toString('latin1');
        const lines = headText.split('\r\n');
        const statusMatch = lines[0]?.match(STATUS_LINE_RE);
        if (!statusMatch) {
          finishClose(new NetGuardV2Error('malformed_response', 'Invalid HTTP status line on SSE stream'));
          return;
        }
        const statusCode = Number.parseInt(statusMatch[1]!, 10);
        const respHeaders: Record<string, string> = {};
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i]!.indexOf(':');
          if (c <= 0) continue;
          const k = lines[i]!.slice(0, c).trim().toLowerCase();
          const v = lines[i]!.slice(c + 1).trim();
          respHeaders[k] = respHeaders[k] ? respHeaders[k] + ', ' + v : v;
        }
        if (statusCode < 200 || statusCode >= 300) {
          finishClose(new NetGuardV2Error('sse_http_' + statusCode, 'SSE endpoint returned HTTP ' + statusCode));
          return;
        }
        isChunked = Boolean(respHeaders['transfer-encoding']?.toLowerCase().includes('chunked'));
        const leftover = headerBuf.subarray(sep + 4);
        headerBuf = Buffer.alloc(0);
        handshakeSettled = true;
        clearTimeout(handshakeTimer);

        const handle: PinnedSseStreamHandle = {
          pinnedIp: target.pinnedIp,
          get isOpen() { return !closed; },
          close() { finishClose(); },
          destroySync() { finishClose(); },
        };
        resolveStream(handle);
        if (leftover.length > 0) feedBodyChunk(leftover);
        return;
      }
      feedBodyChunk(buf);
    });

    try {
      const lines = [
        'GET ' + target.url.pathWithQuery + ' HTTP/1.1',
        'Host: ' + sanitizeOutboundHeader('Host', target.url.hostHeader),
        'Accept: text/event-stream',
        'Cache-Control: no-cache',
        'Connection: keep-alive',
      ];
      const seen = new Set<string>(['host', 'accept', 'cache-control', 'connection']);
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        const lower = k.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        lines.push(k + ': ' + sanitizeOutboundHeader(k, v));
      }
      socket.write(Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8'));
    } catch (err) {
      finishClose(err instanceof Error ? err : new NetGuardV2Error('write_failed', String(err)));
    }
  });
}

// ── Connect-Time IP-Pinned RFC 6455 WebSocket Client ─────────────────────────

export interface PinnedWebSocketOptions extends GatewayTransportPolicyOptions {
  url: string;
  headers?: Record<string, string>;
  protocols?: readonly string[];
  timeoutMs?: number;
  maxFrameBytes?: number;
  onMessage?: (text: string) => void;
  onClose?: (info: { code: number; reason: string }) => void;
  onError?: (err: Error) => void;
}

export interface PinnedWebSocketHandle {
  readonly pinnedIp: string;
  readonly negotiatedProtocol: string | null;
  readonly isOpen: boolean;
  setHandlers(handlers: {
    onMessage?: (text: string) => void;
    onClose?: (info: { code: number; reason: string }) => void;
    onError?: (err: Error) => void;
  }): void;
  sendText(text: string): void;
  close(code?: number, reason?: string): void;
  terminateSync(): void;
}

function encodeMaskedClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  const mask = randomBytes(4);
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  mask.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return frame;
}

interface WsFrameParserState {
  rxBuf: Buffer;
  fragOpcode: number | null;
  fragChunks: Buffer[];
  fragBytes: number;
}

function drainWsFrameBuffer(
  state: WsFrameParserState,
  opts: {
    isClosed: () => boolean;
    maxFrameBytes: number;
    socket: Socket | TLSSocket;
    deliverText: (text: string) => void;
    notifyClose: (code: number, reason: string, err?: Error) => void;
  },
): void {
  while (!opts.isClosed() && state.rxBuf.length >= 2) {
    const b0 = state.rxBuf[0]!;
    const b1 = state.rxBuf[1]!;
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let payloadLen = b1 & 0x7f;
    let pos = 2;

    if (rsv !== 0) {
      opts.notifyClose(1002, 'protocol_error', new NetGuardV2Error('ws_protocol_error', 'Non-zero RSV bits in WebSocket frame'));
      return;
    }
    if (payloadLen === 126) {
      if (state.rxBuf.length < 4) return;
      payloadLen = state.rxBuf.readUInt16BE(2);
      pos = 4;
    } else if (payloadLen === 127) {
      if (state.rxBuf.length < 10) return;
      const bigLen = state.rxBuf.readBigUInt64BE(2);
      if (bigLen > BigInt(opts.maxFrameBytes)) {
        opts.notifyClose(1009, 'frame_too_large', new NetGuardV2Error('ws_frame_too_large', 'WebSocket frame exceeded cap'));
        return;
      }
      payloadLen = Number(bigLen);
      pos = 10;
    }
    if (payloadLen > opts.maxFrameBytes) {
      opts.notifyClose(1009, 'frame_too_large', new NetGuardV2Error('ws_frame_too_large', 'WebSocket frame exceeded ' + opts.maxFrameBytes + ' bytes'));
      return;
    }
    const maskLen = masked ? 4 : 0;
    if (state.rxBuf.length < pos + maskLen + payloadLen) return;

    let payload: Buffer;
    if (masked) {
      const maskKey = state.rxBuf.subarray(pos, pos + 4);
      pos += 4;
      payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = state.rxBuf[pos + i]! ^ maskKey[i & 3]!;
      }
    } else {
      payload = Buffer.from(state.rxBuf.subarray(pos, pos + payloadLen));
    }
    state.rxBuf = state.rxBuf.subarray(pos + payloadLen);

    if (opcode === 0x8) {
      let code = 1000;
      let reason = '';
      if (payload.length >= 2) {
        code = payload.readUInt16BE(0);
        reason = payload.subarray(2).toString('utf8');
      }
      try {
        const ack = Buffer.allocUnsafe(2);
        ack.writeUInt16BE(code, 0);
        opts.socket.write(encodeMaskedClientFrame(0x8, ack));
      } catch { /* silent-read-ok: socket may already be half-closed */ }
      opts.notifyClose(code, reason);
      return;
    }
    if (opcode === 0x9) {
      try {
        opts.socket.write(encodeMaskedClientFrame(0xa, payload.subarray(0, 125)));
      } catch { /* silent-read-ok: socket closing */ }
      continue;
    }
    if (opcode === 0xa) continue;

    if (opcode === 0x0) {
      if (state.fragOpcode === null) {
        opts.notifyClose(1002, 'unexpected_continuation', new NetGuardV2Error('ws_protocol_error', 'Unexpected continuation frame'));
        return;
      }
      state.fragBytes += payload.length;
      if (state.fragBytes > opts.maxFrameBytes) {
        opts.notifyClose(1009, 'message_too_large', new NetGuardV2Error('ws_frame_too_large', 'Fragmented WebSocket message exceeded cap'));
        return;
      }
      state.fragChunks.push(payload);
      if (fin) {
        const assembled = Buffer.concat(state.fragChunks, state.fragBytes);
        const completedOp = state.fragOpcode;
        state.fragOpcode = null;
        state.fragChunks = [];
        state.fragBytes = 0;
        if (completedOp === 0x1 || completedOp === 0x2) opts.deliverText(assembled.toString('utf8'));
      }
      continue;
    }

    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        opts.deliverText(payload.toString('utf8'));
      } else {
        state.fragOpcode = opcode;
        state.fragChunks = [payload];
        state.fragBytes = payload.length;
      }
      continue;
    }

    opts.notifyClose(1002, 'unsupported_opcode', new NetGuardV2Error('ws_protocol_error', 'Unsupported WebSocket opcode ' + opcode));
    return;
  }
}

export async function connectPinnedWebSocket(
  opts: PinnedWebSocketOptions,
): Promise<PinnedWebSocketHandle> {
  const timeoutMs = Math.max(50, opts.timeoutMs ?? NET_GUARD_V2_DEFAULT_TIMEOUT_MS);
  const deadlineMs = Date.now() + timeoutMs;
  const maxFrameBytes = Math.max(4096, opts.maxFrameBytes ?? GATEWAY_DEFAULT_MAX_FRAME_BYTES);
  const resolved = await resolveAndPinGatewayTarget(opts.url, 'ws', { ...opts, deadlineMs });
  const target = resolved.pinnedTarget;
  const socket = await openPinnedRawSocket(target, resolved.isTls, { ca: opts.ca, deadlineMs });

  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(wsKey + WS_RFC6455_GUID).digest('base64');

  return await new Promise<PinnedWebSocketHandle>((resolveWs, rejectWs) => {
    let handshakeSettled = false;
    let closed = false;
    let closeNotified = false;
    let negotiatedProtocol: string | null = null;
    let headerBuf: Buffer = Buffer.alloc(0);
    const frameState: WsFrameParserState = { rxBuf: Buffer.alloc(0), fragOpcode: null, fragChunks: [], fragBytes: 0 };

    let onMessage = opts.onMessage;
    let onClose = opts.onClose;
    let onError = opts.onError;
    const queuedEarlyMessages: string[] = [];

    const handshakeTimer = setTimeout(() => {
      if (!handshakeSettled) {
        handshakeSettled = true;
        try { socket.destroy(); } catch { /* silent-read-ok: handshake timeout teardown */ }
        rejectWs(new NetGuardV2Error('request_timeout', 'WebSocket upgrade handshake timed out'));
      }
    }, Math.max(50, deadlineMs - Date.now()));
    handshakeTimer.unref?.();

    const notifyClose = (code: number, reason: string, err?: Error) => {
      closed = true;
      clearTimeout(handshakeTimer);
      try { socket.destroy(); } catch { /* silent-read-ok: best-effort ws close */ }
      if (!handshakeSettled) {
        handshakeSettled = true;
        rejectWs(err ?? new NetGuardV2Error('ws_handshake_failed', reason || 'WebSocket closed during upgrade'));
        return;
      }
      if (err) onError?.(err);
      if (!closeNotified) {
        closeNotified = true;
        onClose?.({ code, reason });
      }
    };

    const deliverText = (text: string) => {
      if (onMessage) {
        onMessage(text);
      } else {
        queuedEarlyMessages.push(text);
      }
    };

    const parseFrames = () => {
      drainWsFrameBuffer(frameState, { isClosed: () => closed, maxFrameBytes, socket, deliverText, notifyClose });
    };

    socket.on('error', (err) => notifyClose(1006, err.message, new NetGuardV2Error('socket_error', err.message)));
    socket.on('close', () => notifyClose(1006, 'connection_closed'));
    socket.on('end', () => notifyClose(1006, 'connection_ended'));

    socket.on('data', (chunk: Buffer | string) => {
      if (closed) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      if (!handshakeSettled) {
        headerBuf = headerBuf.length === 0 ? buf : Buffer.concat([headerBuf, buf]);
        const sep = headerBuf.indexOf('\r\n\r\n');
        if (sep === -1) {
          if (headerBuf.length > NET_GUARD_V2_MAX_HEADER_BYTES) {
            notifyClose(1002, 'upgrade_headers_too_large', new NetGuardV2Error('response_headers_too_large', 'WebSocket upgrade headers exceeded 32 KiB'));
          }
          return;
        }
        if (sep > NET_GUARD_V2_MAX_HEADER_BYTES) {
          notifyClose(1002, 'upgrade_headers_too_large', new NetGuardV2Error('response_headers_too_large', 'WebSocket upgrade headers exceeded 32 KiB'));
          return;
        }
        const headText = headerBuf.subarray(0, sep).toString('latin1');
        const lines = headText.split('\r\n');
        const statusMatch = lines[0]?.match(STATUS_LINE_RE);
        if (!statusMatch) {
          notifyClose(1002, 'invalid_status', new NetGuardV2Error('ws_handshake_failed', 'Invalid HTTP status line during WebSocket upgrade'));
          return;
        }
        const statusCode = Number.parseInt(statusMatch[1]!, 10);
        const respHeaders: Record<string, string> = {};
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i]!.indexOf(':');
          if (c <= 0) continue;
          const k = lines[i]!.slice(0, c).trim().toLowerCase();
          const v = lines[i]!.slice(c + 1).trim();
          respHeaders[k] = respHeaders[k] ? respHeaders[k] + ', ' + v : v;
        }
        if (statusCode !== 101) {
          notifyClose(1002, 'http_' + statusCode, new NetGuardV2Error('ws_upgrade_rejected_' + statusCode, 'WebSocket upgrade rejected with HTTP ' + statusCode));
          return;
        }
        const accept = respHeaders['sec-websocket-accept'] ?? '';
        const acceptHash = createHash('sha256').update(accept).digest('hex');
        const expectedHash = createHash('sha256').update(expectedAccept).digest('hex');
        if (!safeHexEqual(acceptHash, expectedHash)) {
          notifyClose(1002, 'invalid_accept', new NetGuardV2Error('ws_invalid_accept', 'WebSocket Sec-WebSocket-Accept header mismatch'));
          return;
        }
        negotiatedProtocol = respHeaders['sec-websocket-protocol'] ?? null;
        const leftover = headerBuf.subarray(sep + 4);
        headerBuf = Buffer.alloc(0);
        handshakeSettled = true;
        clearTimeout(handshakeTimer);

        const handle: PinnedWebSocketHandle = {
          pinnedIp: target.pinnedIp,
          get negotiatedProtocol() { return negotiatedProtocol; },
          get isOpen() { return !closed; },
          setHandlers(h) {
            onMessage = h.onMessage;
            onClose = h.onClose;
            onError = h.onError;
            if (onMessage && queuedEarlyMessages.length > 0) {
              const copy = queuedEarlyMessages.splice(0, queuedEarlyMessages.length);
              for (const msg of copy) onMessage(msg);
            }
          },
          sendText(text: string) {
            if (closed) throw new NetGuardV2Error('ws_not_open', 'Cannot send on closed WebSocket');
            socket.write(encodeMaskedClientFrame(0x1, Buffer.from(text, 'utf8')));
          },
          close(code = 1000, reason = '') {
            if (closed) return;
            try {
              const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
              const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
              payload.writeUInt16BE(code, 0);
              reasonBuf.copy(payload, 2);
              socket.write(encodeMaskedClientFrame(0x8, payload));
            } catch { /* silent-read-ok: socket may already be closed */ }
            notifyClose(code, reason);
          },
          terminateSync() {
            notifyClose(1006, 'terminated_sync');
          },
        };
        resolveWs(handle);
        if (leftover.length > 0) {
          frameState.rxBuf = leftover;
          parseFrames();
        }
        return;
      }

      frameState.rxBuf = frameState.rxBuf.length === 0 ? buf : Buffer.concat([frameState.rxBuf, buf]);
      parseFrames();
    });

    try {
      const lines = [
        'GET ' + target.url.pathWithQuery + ' HTTP/1.1',
        'Host: ' + sanitizeOutboundHeader('Host', target.url.hostHeader),
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: ' + wsKey,
        'Sec-WebSocket-Version: 13',
      ];
      if (opts.protocols && opts.protocols.length > 0) {
        lines.push('Sec-WebSocket-Protocol: ' + sanitizeOutboundHeader('Sec-WebSocket-Protocol', opts.protocols.join(', ')));
      }
      const seen = new Set<string>([
        'host',
        'upgrade',
        'connection',
        'sec-websocket-key',
        'sec-websocket-version',
        'sec-websocket-protocol',
      ]);
      for (const [k, v] of Object.entries(opts.headers ?? {})) {
        const lower = k.toLowerCase();
        if (seen.has(lower)) continue;
        seen.add(lower);
        lines.push(k + ': ' + sanitizeOutboundHeader(k, v));
      }
      socket.write(Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'utf8'));
    } catch (err) {
      notifyClose(1006, 'write_failed', err instanceof Error ? err : new NetGuardV2Error('write_failed', String(err)));
    }
  });
}
