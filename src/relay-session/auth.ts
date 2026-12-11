/**
 * Mandatory cryptographic authentication (gbrain_rs_ Bearer OR versioned
 * gbrain-relay-ed25519-v1 signed requests), two-stage zero-oracle verification,
 * >= 605s scoped nonce enforcement, and listener-classified route matrix for
 * GBrain Agent Relay v2.
 *
 * Uses ONLY allowlisted engine-free helpers (src/core/timing-safe.ts and
 * src/mcp/rate-limit.ts). Zero imports from src/relay/.
 */
import { createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { safeHexEqual } from '../core/timing-safe.ts';
import { RateLimiter } from '../mcp/rate-limit.ts';
import { decodeRelayV2Ed25519PublicKeyDer, hashRelayV2Token } from './grants.ts';
import type { RelayV2Store } from './store.ts';
import {
  RELAY_V2_ED25519_SCHEME,
  RELAY_V2_NONCE_MAX_SKEW_SEC,
  type RelayV2GrantRecord,
  type RelayV2ListenerRouteClass,
  type RelayV2TailnetIdentity,
} from './types.ts';

export const RELAY_V2_DEFAULT_MAX_BODY_BYTES = 262_144;
export const RELAY_V2_EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const BEARER_V2_RE = /^Bearer[ \t]+(gbrain_rs_[0-9a-f]{64})$/;
const CONTENT_LENGTH_RE = /^\d{1,15}$/;
const NONCE_HEX_RE = /^[0-9a-f]{16,64}$/i;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const EPOCH_SEC_RE = /^\d{9,12}$/;

const UNIFORM_401_BODY = Object.freeze({ error: 'unauthorized', code: 'unauthorized' });
// Constant dummy Ed25519 key used on missing/revoked/expired Ed25519 grants so
// verification CPU cost matches an active-grant signature check (zero-oracle).
const DUMMY_ED25519_PUBKEY = generateKeyPairSync('ed25519').publicKey;
// Bounded in-memory replay guard used when skipLastUsedWrite defers SQLite
// nonce writes (e.g., non-persistent artifact quarantine) so rejected requests
// leave zero SQLite and zero WAL bytes while still preventing replay.
// Scoped per-grant map so noisy/compromised grants can never starve other Ed25519 workers.
const DEFERRED_NONCE_CACHE = new Map<string, Map<string, number>>();
const DEFERRED_NONCE_MAX_PER_GRANT = 1_024;
const DEFERRED_NONCE_MAX_GRANTS = 4_096;

export function canonicalizeRelayV2Audience(audience: string): string {
  try {
    const u = new URL(audience);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.origin;
  } catch { // silent-read-ok: non-HTTP audiences such as unix:// keep literal form
  }
  return audience;
}

export function evictDeferredNonces(entries: ReadonlyArray<{ grantId: string; nonce: string }>): void {
  for (const e of entries) {
    const bucket = DEFERRED_NONCE_CACHE.get(e.grantId);
    if (!bucket) continue;
    bucket.delete(e.nonce);
    if (bucket.size === 0) DEFERRED_NONCE_CACHE.delete(e.grantId);
  }
}

function reserveDeferredNonce(grantId: string, nonce: string, requestTsSec: number, nowSec: number): boolean {
  let bucket = DEFERRED_NONCE_CACHE.get(grantId);
  if (!bucket) {
    if (DEFERRED_NONCE_CACHE.size >= DEFERRED_NONCE_MAX_GRANTS) {
      for (const [gid, b] of DEFERRED_NONCE_CACHE) {
        for (const [n, exp] of b) if (exp <= nowSec) b.delete(n);
        if (b.size === 0) DEFERRED_NONCE_CACHE.delete(gid);
      }
      if (DEFERRED_NONCE_CACHE.size >= DEFERRED_NONCE_MAX_GRANTS) return false;
    }
    bucket = new Map<string, number>();
    DEFERRED_NONCE_CACHE.set(grantId, bucket);
  }
  const existingExp = bucket.get(nonce);
  if (existingExp !== undefined && existingExp > nowSec) return false;
  if (bucket.size >= DEFERRED_NONCE_MAX_PER_GRANT) {
    for (const [n, exp] of bucket) if (exp <= nowSec) bucket.delete(n);
    if (bucket.size >= DEFERRED_NONCE_MAX_PER_GRANT) return false;
  }
  bucket.set(nonce, Math.max(nowSec + 605, requestTsSec + 305));
  return true;
}

export class RelayV2BodyTooLargeError extends Error {
  readonly status = 413 as const;
  constructor(maxBytes: number) {
    super(`Request body exceeds maximum allowed size of ${maxBytes} bytes`);
    this.name = 'RelayV2BodyTooLargeError';
  }
}

export class RelayV2JsonPreScanError extends Error {
  readonly status = 400 as const;
  constructor(message: string) {
    super(message);
    this.name = 'RelayV2JsonPreScanError';
  }
}

/**
 * Read request body up to maxBytes without buffering unbounded payloads into
 * memory. Works cleanly for empty-body GET requests without Content-Length.
 */
export async function readCappedBody(req: Request, maxBytes: number): Promise<Buffer> {
  const clHeader = req.headers.get('content-length');
  if (clHeader !== null) {
    if (!CONTENT_LENGTH_RE.test(clHeader.trim())) {
      throw new RelayV2JsonPreScanError('Invalid Content-Length header');
    }
    const declared = Number.parseInt(clHeader.trim(), 10);
    if (declared > maxBytes) {
      throw new RelayV2BodyTooLargeError(maxBytes);
    }
  }
  if (!req.body) return Buffer.alloc(0);

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RelayV2BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

/**
 * Lightweight pre-scan before JSON.parse to bound nesting depth and key count
 * against pathological inputs (self-contained inside src/relay-session/).
 */
export function preScanJsonBody(
  raw: string,
  limits: { maxDepth?: number; maxKeys?: number } = {},
): void {
  const maxDepth = limits.maxDepth ?? 32;
  const maxKeys = limits.maxKeys ?? 4096;
  let depth = 0;
  let keys = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
      if (depth > maxDepth) {
        throw new RelayV2JsonPreScanError(`JSON nesting depth exceeds limit (${maxDepth})`);
      }
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth < 0) {
        throw new RelayV2JsonPreScanError('Unbalanced JSON closing bracket');
      }
    } else if (ch === ':') {
      keys++;
      if (keys > maxKeys) {
        throw new RelayV2JsonPreScanError(`JSON key count exceeds limit (${maxKeys})`);
      }
    }
  }
}

export function normalizeIpAddress(ip: string): string {
  const bare = ip.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!bare) return '';
  if (bare.includes(':')) {
    try {
      const canonical = new URL(`http://[${bare}]`).hostname.replace(/^\[|\]$/g, '');
      if (canonical.startsWith('::ffff:')) {
        const tail = canonical.slice(7);
        if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) return tail;
        const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
        if (hexMatch) {
          const hi = Number.parseInt(hexMatch[1]!, 16);
          const lo = Number.parseInt(hexMatch[2]!, 16);
          return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        }
      }
      return canonical;
    } catch { // silent-read-ok: fall through to raw string for non-IP hostnames such as localhost
      return bare;
    }
  }
  return bare;
}

export function isLoopbackAddress(hostOrIp: string): boolean {
  const norm = normalizeIpAddress(hostOrIp);
  if (norm === 'localhost' || norm === '::1') return true;
  const m = norm.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (octets.some((o) => o > 255)) return false;
  return octets[0] === 127;
}

export function isTailnetAddress(hostOrIp: string): boolean {
  const norm = normalizeIpAddress(hostOrIp);
  if (norm.startsWith('fd7a:115c:a1e0:')) return true;
  const m = norm.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const o1 = Number(m[1]);
  const o2 = Number(m[2]);
  const o3 = Number(m[3]);
  const o4 = Number(m[4]);
  if (o1 > 255 || o2 > 255 || o3 > 255 || o4 > 255) return false;
  return o1 === 100 && o2 >= 64 && o2 <= 127;
}

/**
 * Determine listener route class strictly from listener socket/mode config —
 * NEVER from proxy headers or peer IP behind a proxy.
 */
export function classifyListenerRouteClass(opts: {
  host: string;
  behindServe?: boolean;
  funnel?: boolean;
}): RelayV2ListenerRouteClass {
  if (opts.behindServe || opts.funnel) return 'proxied';
  if (isLoopbackAddress(opts.host)) return 'loopback';
  if (isTailnetAddress(opts.host)) return 'tailnet';
  return 'proxied';
}

export function collectLocalInterfaceIps(): Set<string> {
  const ips = new Set<string>();
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      ips.add(normalizeIpAddress(entry.address));
    }
  }
  return ips;
}

export function buildEd25519SigningPayload(parts: {
  audience: string;
  method: string;
  rawPathWithQuery: string;
  grantId: string;
  timestamp: string;
  nonce: string;
  bodySha256: string;
}): string {
  return [
    RELAY_V2_ED25519_SCHEME,
    parts.audience,
    parts.method.toUpperCase(),
    parts.rawPathWithQuery,
    parts.grantId,
    parts.timestamp,
    parts.nonce,
    parts.bodySha256,
  ].join('\n');
}

/**
 * Sign a request using gbrain-relay-ed25519-v1 (for clients, workers, and tests).
 */
export function signRelayV2Ed25519Request(opts: {
  privateKeyPem: string;
  grantId: string;
  audience: string;
  method: string;
  rawPathWithQuery: string;
  body?: string | Buffer | Uint8Array;
  timestampSec?: number;
  nonce: string;
}): Record<string, string> {
  const bodyBuf =
    opts.body === undefined
      ? Buffer.alloc(0)
      : typeof opts.body === 'string'
        ? Buffer.from(opts.body, 'utf8')
        : Buffer.from(opts.body);
  const bodySha256 = createHash('sha256').update(bodyBuf).digest('hex');
  const timestamp = String(opts.timestampSec ?? Math.floor(Date.now() / 1000));
  const payload = buildEd25519SigningPayload({
    audience: opts.audience,
    method: opts.method,
    rawPathWithQuery: opts.rawPathWithQuery,
    grantId: opts.grantId,
    timestamp,
    nonce: opts.nonce,
    bodySha256,
  });
  const sig = cryptoSign(null, Buffer.from(payload, 'utf8'), opts.privateKeyPem);
  return {
    'x-gbrain-grant-id': opts.grantId,
    'x-gbrain-audience': opts.audience,
    'x-gbrain-timestamp': timestamp,
    'x-gbrain-nonce': opts.nonce,
    'x-gbrain-body-sha256': bodySha256,
    'x-gbrain-signature': sig.toString('base64url'),
  };
}

function hasAnyTailscaleHeader(headers: Headers): boolean {
  for (const [name] of headers.entries()) {
    if (name.toLowerCase().startsWith('tailscale-')) return true;
  }
  return false;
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

export interface AuthenticateRelayV2RequestOpts {
  store: RelayV2Store;
  request: Request;
  listenerRouteClass: RelayV2ListenerRouteClass;
  expectedAudience: string;
  maxBodyBytes?: number;
  peerIp?: string;
  peerPort?: number;
  localInterfaceIps?: ReadonlySet<string>;
  resolveTailnetIdentity?: (
    peerIp: string,
    peerPort?: number,
  ) => Promise<RelayV2TailnetIdentity | null> | RelayV2TailnetIdentity | null;
  rateLimiter?: RateLimiter;
  failedAuthLimiter?: RateLimiter;
  /** Skip the non-security last_used_at SQLite UPDATE while still enforcing a read-only post-body grant liveness check (used by non-persistent quarantine routes to guarantee zero SQLite/WAL bytes on rejected payloads). */
  skipLastUsedWrite?: boolean;
  requiredRole?: RelayV2GrantRecord['role'];
  now?: () => number;
}

export type AuthenticateRelayV2Result =
  | {
      ok: true;
      grant: RelayV2GrantRecord;
      authMethod: 'bearer' | 'ed25519';
      rawBody: Buffer;
      deferredNonce?: { grantId: string; nonce: string; requestTsSec: number; nowSec: number };
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 413 | 429;
      body: { error: string; code: string };
      retryAfter?: number;
    };

export function createDefaultRelayV2RateLimiters(now: () => number = Date.now): {
  rateLimiter: RateLimiter;
  failedAuthLimiter: RateLimiter;
} {
  return {
    rateLimiter: new RateLimiter({ limit: 300, windowMs: 60_000, lruCap: 2048 }, now),
    failedAuthLimiter: new RateLimiter({ limit: 20, windowMs: 60_000, lruCap: 2048 }, now),
  };
}

/**
 * Two-stage zero-oracle authentication and listener-route enforcement.
 *
 * Stage 1 (Pre-body): rate limit, Origin/Sec-Fetch, loopback Tailscale-*
 * header rejection, Content-Length cap, header syntax, timestamp skew, audience.
 * Stage 2 (Post-body): capped body read, constant-time body SHA-256, Bearer or
 * Ed25519 cryptographic verification + >=605s atomic scoped nonce consumption.
 * Any auth failure returns the identical uniform 401 body (zero grant-existence
 * or route-class oracle).
 * Stage 3 (Post-auth): listener route compatibility (403) + optional Tailnet
 * LocalAPI WhoIs node/tag AND check (never trusting Tailscale-* headers!).
 */
export async function authenticateRelayV2Request(
  opts: AuthenticateRelayV2RequestOpts,
): Promise<AuthenticateRelayV2Result> {
  const nowFn = opts.now ?? Date.now;
  const nowMs = nowFn();
  const nowSec = Math.floor(nowMs / 1000);
  const maxBodyBytes = opts.maxBodyBytes ?? RELAY_V2_DEFAULT_MAX_BODY_BYTES;
  const clientKey = opts.peerIp ? normalizeIpAddress(opts.peerIp) : 'unknown';

  if (opts.rateLimiter) {
    const rl = opts.rateLimiter.check(clientKey);
    if (!rl.allowed) {
      return {
        ok: false,
        status: 429,
        body: { error: 'rate_limited', code: 'rate_limited' },
        retryAfter: rl.retryAfter,
      };
    }
  }

  // Charge failedAuthLimiter only on actual auth failures so unauthenticated
  // callers sharing a proxy IP (e.g., Tailscale Serve on 127.0.0.1) cannot lock
  // out legitimate token holders. Once exhausted, subsequent failures get 429.
  const chargeFailedAuth = (): AuthenticateRelayV2Result => {
    if (opts.failedAuthLimiter) {
      const failCheck = opts.failedAuthLimiter.check(clientKey);
      if (!failCheck.allowed) {
        return {
          ok: false,
          status: 429,
          body: { error: 'rate_limited', code: 'rate_limited' },
          retryAfter: failCheck.retryAfter,
        };
      }
    }
    return {
      ok: false,
      status: 401,
      body: { ...UNIFORM_401_BODY },
    };
  };

  const headers = opts.request.headers;

  if (hasForbiddenBrowserHeaders(headers)) {
    return { ok: false, status: 403, body: { error: 'forbidden_origin', code: 'forbidden_origin' } };
  }

  // Reject Tailscale-* proxy headers on every non-proxied listener (both
  // direct loopback and direct tailnet binds).
  if (opts.listenerRouteClass !== 'proxied' && hasAnyTailscaleHeader(headers)) {
    return {
      ok: false,
      status: 403,
      body: { error: 'forbidden_proxy_header', code: 'forbidden_proxy_header' },
    };
  }

  const clHeader = headers.get('content-length');
  if (clHeader !== null) {
    const clTrimmed = clHeader.trim();
    if (!CONTENT_LENGTH_RE.test(clTrimmed)) {
      return { ok: false, status: 400, body: { error: 'invalid_content_length', code: 'invalid_content_length' } };
    }
    const clNum = Number.parseInt(clTrimmed, 10);
    if (!Number.isSafeInteger(clNum)) {
      return { ok: false, status: 400, body: { error: 'invalid_content_length', code: 'invalid_content_length' } };
    }
    if (clNum > maxBodyBytes) {
      return { ok: false, status: 413, body: { error: 'payload_too_large', code: 'payload_too_large' } };
    }
  }

  const authHeader = headers.get('authorization');
  const grantIdHeader = headers.get('x-gbrain-grant-id');
  const sigHeader = headers.get('x-gbrain-signature');
  const hasBearer = authHeader !== null;
  const hasEd25519 =
    grantIdHeader !== null ||
    sigHeader !== null ||
    headers.has('x-gbrain-audience') ||
    headers.has('x-gbrain-timestamp') ||
    headers.has('x-gbrain-nonce') ||
    headers.has('x-gbrain-body-sha256');

  if ((hasBearer && hasEd25519) || (!hasBearer && !hasEd25519)) {
    return chargeFailedAuth();
  }

  let verifiedGrant: RelayV2GrantRecord | null = null;
  let authMethod: 'bearer' | 'ed25519';
  let rawBody: Buffer;
  let ed25519RequestTsSec: number | null = null;
  let deferredNonce: { grantId: string; nonce: string; requestTsSec: number; nowSec: number } | undefined;

  if (hasBearer) {
    authMethod = 'bearer';
    const m = authHeader!.match(BEARER_V2_RE);
    if (!m) {
      return chargeFailedAuth();
    }
    // Read capped body BEFORE any SQLite lookup so chunked oversize requests
    // return identical 413 regardless of whether the Bearer token exists.
    try {
      rawBody = await readCappedBody(opts.request, maxBodyBytes);
    } catch (err) {
      if (err instanceof RelayV2BodyTooLargeError) {
        return { ok: false, status: 413, body: { error: 'payload_too_large', code: 'payload_too_large' } };
      }
      return { ok: false, status: 400, body: { error: 'invalid_body', code: 'invalid_body' } };
    }
    const postReadNowMs = nowFn();
    const tokenHash = hashRelayV2Token(m[1]!);
    const candidate = opts.store.getGrantByTokenHash(tokenHash);
    if (
      !candidate ||
      !candidate.token_sha256 ||
      !safeHexEqual(candidate.token_sha256, tokenHash) ||
      candidate.revoked_at !== null ||
      !(Date.parse(candidate.expires_at) > postReadNowMs)
    ) {
      return chargeFailedAuth();
    }
    if (opts.requiredRole && candidate.role !== opts.requiredRole) {
      return { ok: false, status: 403, body: { error: `${opts.requiredRole}_role_required`, code: `${opts.requiredRole}_role_required` } };
    }
    verifiedGrant = candidate;
  } else {
    authMethod = 'ed25519';
    const audienceHeader = headers.get('x-gbrain-audience');
    const tsHeader = headers.get('x-gbrain-timestamp');
    const nonceHeader = headers.get('x-gbrain-nonce');
    const bodyShaHeader = headers.get('x-gbrain-body-sha256');

    if (
      !grantIdHeader ||
      grantIdHeader.length > 128 ||
      !audienceHeader ||
      !tsHeader ||
      !EPOCH_SEC_RE.test(tsHeader) ||
      !nonceHeader ||
      !NONCE_HEX_RE.test(nonceHeader) ||
      !bodyShaHeader ||
      !SHA256_LOWER_HEX_RE.test(bodyShaHeader) ||
      !sigHeader
    ) {
      return chargeFailedAuth();
    }

    const requestTsSec = Number.parseInt(tsHeader, 10);
    if (Math.abs(requestTsSec - nowSec) > RELAY_V2_NONCE_MAX_SKEW_SEC) {
      return chargeFailedAuth();
    }
    const expectedAudHash = createHash('sha256').update(canonicalizeRelayV2Audience(opts.expectedAudience), 'utf8').digest('hex');
    const actualAudHash = createHash('sha256').update(canonicalizeRelayV2Audience(audienceHeader), 'utf8').digest('hex');
    if (!safeHexEqual(expectedAudHash, actualAudHash)) {
      return chargeFailedAuth();
    }

    const sigBytes = Buffer.from(sigHeader, 'base64url');
    if (sigBytes.length !== 64 || sigBytes.toString('base64url') !== sigHeader) {
      return chargeFailedAuth();
    }

    try {
      rawBody = await readCappedBody(opts.request, maxBodyBytes);
    } catch (err) {
      if (err instanceof RelayV2BodyTooLargeError) {
        return { ok: false, status: 413, body: { error: 'payload_too_large', code: 'payload_too_large' } };
      }
      return { ok: false, status: 400, body: { error: 'invalid_body', code: 'invalid_body' } };
    }

    const actualBodySha256 = createHash('sha256').update(rawBody).digest('hex');
    if (!safeHexEqual(actualBodySha256, bodyShaHeader)) {
      return chargeFailedAuth();
    }

    const postReadNowMs = nowFn();
    const postReadNowSec = Math.floor(postReadNowMs / 1000);
    // Re-check Ed25519 timestamp skew against the post-read clock so a slow
    // body read cannot stretch signature validity past the nonce window.
    if (Math.abs(requestTsSec - postReadNowSec) > RELAY_V2_NONCE_MAX_SKEW_SEC) {
      return chargeFailedAuth();
    }
    ed25519RequestTsSec = requestTsSec;
    const candidate = opts.store.getGrantById(grantIdHeader);
    const spkiDer =
      candidate?.ed25519_pubkey_b64url ? decodeRelayV2Ed25519PublicKeyDer(candidate.ed25519_pubkey_b64url) : null;
    const grantActive = Boolean(
      candidate &&
        spkiDer &&
        candidate.revoked_at === null &&
        Date.parse(candidate.expires_at) > postReadNowMs,
    );

    const parsedUrl = new URL(opts.request.url);
    const signingPayload = buildEd25519SigningPayload({
      audience: audienceHeader,
      method: opts.request.method,
      rawPathWithQuery: `${parsedUrl.pathname}${parsedUrl.search}`,
      grantId: grantIdHeader,
      timestamp: tsHeader,
      nonce: nonceHeader,
      bodySha256: bodyShaHeader,
    });
    const payloadBuf = Buffer.from(signingPayload, 'utf8');

    // Always execute an Ed25519 verify even on missing/revoked/expired grants
    // so response timing cannot distinguish grant existence or status.
    let sigValid = false;
    try {
      const verifyKey = spkiDer
        ? createPublicKey({ key: spkiDer, format: 'der', type: 'spki' })
        : DUMMY_ED25519_PUBKEY;
      sigValid = cryptoVerify(null, payloadBuf, verifyKey, sigBytes);
    } catch {
      sigValid = false;
    }
    if (!grantActive || !candidate || !sigValid) {
      return chargeFailedAuth();
    }

    if (opts.skipLastUsedWrite) {
      const existingDbNonce = opts.store.getNonceRecord(candidate.grant_id, nonceHeader);
      if (existingDbNonce && Date.parse(existingDbNonce.expires_at) > postReadNowMs) return chargeFailedAuth();
      if (!reserveDeferredNonce(candidate.grant_id, nonceHeader, requestTsSec, postReadNowSec)) return chargeFailedAuth();
      deferredNonce = { grantId: candidate.grant_id, nonce: nonceHeader, requestTsSec, nowSec: postReadNowSec };
    } else if (!opts.store.consumeNonce(candidate.grant_id, nonceHeader, requestTsSec, postReadNowSec).accepted) {
      return chargeFailedAuth();
    }
    if (opts.requiredRole && candidate.role !== opts.requiredRole) {
      return { ok: false, status: 403, body: { error: `${opts.requiredRole}_role_required`, code: `${opts.requiredRole}_role_required` } };
    }
    const edRoute = await enforceListenerRoutePolicy({ grant: candidate, listenerRouteClass: opts.listenerRouteClass, peerIp: opts.peerIp, peerPort: opts.peerPort, localInterfaceIps: opts.localInterfaceIps, resolveTailnetIdentity: opts.resolveTailnetIdentity });
    if (!edRoute.ok) return { ok: false, status: 403, body: { error: edRoute.reason, code: edRoute.reason } };
    verifiedGrant = candidate;
  }

  if (authMethod === 'bearer') {
    const routeOutcome = await enforceListenerRoutePolicy({ grant: verifiedGrant, listenerRouteClass: opts.listenerRouteClass, peerIp: opts.peerIp, peerPort: opts.peerPort, localInterfaceIps: opts.localInterfaceIps, resolveTailnetIdentity: opts.resolveTailnetIdentity });
    if (!routeOutcome.ok) return { ok: false, status: 403, body: { error: routeOutcome.reason, code: routeOutcome.reason } };
  }

  // Re-verify Ed25519 timestamp freshness and grant liveness atomically AFTER
  // async body read + async WhoIs so slow waits cannot exceed the skew window
  // or complete auth after mid-request revocation/expiry.
  const finalNowMs = nowFn();
  if (
    ed25519RequestTsSec !== null &&
    Math.abs(ed25519RequestTsSec - Math.floor(finalNowMs / 1000)) > RELAY_V2_NONCE_MAX_SKEW_SEC
  ) {
    return chargeFailedAuth();
  }
  const finalNowIso = new Date(finalNowMs).toISOString();
  if (opts.skipLastUsedWrite) {
    const liveGrant = opts.store.getGrantById(verifiedGrant.grant_id);
    if (!liveGrant || liveGrant.revoked_at !== null || !(Date.parse(liveGrant.expires_at) > finalNowMs)) {
      return chargeFailedAuth();
    }
  } else if (!opts.store.touchActiveGrantLastUsed(verifiedGrant.grant_id, finalNowIso)) {
    return chargeFailedAuth();
  }
  return {
    ok: true,
    grant: verifiedGrant,
    authMethod,
    rawBody,
    ...(deferredNonce ? { deferredNonce } : {}),
  };
}

async function enforceListenerRoutePolicy(opts: {
  grant: RelayV2GrantRecord;
  listenerRouteClass: RelayV2ListenerRouteClass;
  peerIp?: string;
  peerPort?: number;
  localInterfaceIps?: ReadonlySet<string>;
  resolveTailnetIdentity?: (
    peerIp: string,
    peerPort?: number,
  ) => Promise<RelayV2TailnetIdentity | null> | RelayV2TailnetIdentity | null;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const { grant, listenerRouteClass, peerIp, peerPort } = opts;

  if (listenerRouteClass === 'proxied') {
    if (grant.require_route !== 'any') {
      return { ok: false, reason: 'route_policy_rejected_behind_proxy' };
    }
    if (grant.allowed_tailnet_node_id || grant.allowed_tailnet_tag) {
      return { ok: false, reason: 'tailnet_constraint_rejected_behind_proxy' };
    }
    return { ok: true };
  }

  if (listenerRouteClass === 'loopback') {
    if (grant.require_route !== 'any' && grant.require_route !== 'loopback') {
      return { ok: false, reason: 'route_policy_requires_tailnet' };
    }
    if (!peerIp) {
      return { ok: false, reason: 'missing_peer_ip' };
    }
    if (!isLoopbackAddress(peerIp)) {
      return { ok: false, reason: 'non_loopback_peer_rejected' };
    }
    return { ok: true };
  }

  if (grant.require_route !== 'any' && grant.require_route !== 'tailnet') {
    return { ok: false, reason: 'route_policy_requires_loopback' };
  }
  if (!peerIp) {
    return { ok: false, reason: 'missing_peer_ip' };
  }
  const normalizedPeerIp = normalizeIpAddress(peerIp);
  if (!isTailnetAddress(normalizedPeerIp)) {
    return { ok: false, reason: 'non_tailnet_peer_rejected' };
  }
  if (grant.require_route === 'tailnet' || grant.allowed_tailnet_node_id || grant.allowed_tailnet_tag) {
    const rawLocalIps = opts.localInterfaceIps ?? collectLocalInterfaceIps();
    const localIps = new Set<string>();
    for (const ip of rawLocalIps) localIps.add(normalizeIpAddress(ip));
    if (localIps.has(normalizedPeerIp)) {
      return { ok: false, reason: 'tailnet_self_ip_rejected' };
    }
  }
  if (grant.allowed_tailnet_node_id || grant.allowed_tailnet_tag) {
    if (!opts.resolveTailnetIdentity) {
      return { ok: false, reason: 'tailnet_identity_unavailable' };
    }
    let identity: RelayV2TailnetIdentity | null = null;
    try {
      identity = await opts.resolveTailnetIdentity(peerIp, peerPort);
    } catch { // silent-read-ok: fail closed on Tailscale local-API lookup errors
      return { ok: false, reason: 'tailnet_whois_failed' };
    }
    if (!identity) {
      return { ok: false, reason: 'tailnet_whois_failed' };
    }
    if (grant.allowed_tailnet_node_id && identity.node_id !== grant.allowed_tailnet_node_id) {
      return { ok: false, reason: 'tailnet_node_mismatch' };
    }
    if (grant.allowed_tailnet_tag && !identity.tags.includes(grant.allowed_tailnet_tag)) {
      return { ok: false, reason: 'tailnet_tag_mismatch' };
    }
  }
  return { ok: true };
}
