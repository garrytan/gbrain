/**
 * Authenticated Level 1 Scoped Grant & Handoff Admin Plane for `gbrain serve --http`
 * (MR-279104 M1B / GST-6802):
 *   POST/GET              /admin/grants
 *   GET/DELETE            /admin/grants/:grantId
 *   POST                  /admin/grants/:grantId/revoke
 *   POST/GET              /admin/handoff
 *   GET/DELETE            /admin/handoff/:handoffId
 *   POST                  /admin/handoff/:handoffId/revoke
 *
 * Auth accepts EITHER an active owner cookie session (`gbrain_admin`, with
 * same-origin CSRF enforcement on state-changing methods) OR a dedicated
 * `GBRAIN_ADMIN_TOKEN` Bearer credential (`ADMIN_TOKEN_SHAPE`, at least 32
 * `[A-Za-z0-9_-]` chars, `safeHexEqual`, NEVER accepted on `/mcp`, NEVER
 * accepting OAuth or worker scoped tokens, NEVER accepting query-string tokens).
 * Every route is rate-limited via the shared `adminLimits.failures` store and
 * enforces `Content-Type: application/json` plus bounded bodies & responses.
 */
import { createHash } from 'node:crypto';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { ADMIN_TOKEN_SHAPE } from '../core/serve-service.ts';
import { safeHexEqual } from '../core/timing-safe.ts';
import { readHonorAliases } from '../core/search/private-visibility.ts';
import {
  extractHeaderBearerToken,
  filterScopedEngineSources,
  runScopedWithTimeout,
  sanitizedScopeError,
  SCOPED_MAX_HTTP_BODY_BYTES,
  SCOPED_READ_TIMEOUT_MS,
} from '../mcp/scope-middleware.ts';
import {
  enforceNoStoreHeader,
  readBoundedStreamBody,
  sendClosedScopedHttpError,
} from '../mcp/scope-http-helpers.ts';
import type { RelayAuditSink } from '../mcp/audit-receipts.ts';
import {
  assertDistinctPeers,
  clampListLimit,
  encodeRelayCursor,
  RELAY_L1_MAX_SOURCES_PER_GRANT,
  RelayStoreError,
  validateOptionalSafeIdentifier,
  type RelayStoreErrorCode,
} from '../mcp/relay-store-schema.ts';
import type {
  CreateRelayHandoffInput,
  IssueRelayGrantInput,
  RelayHandoffStatus,
  RelayHandoffSummary,
  RelayStore,
} from '../mcp/relay-store.ts';
import type { AdminSessions } from './serve-http-admin-sessions.ts';
import type { ServeHttpContext } from './serve-http.ts';

const QUERY_TOKEN_KEYS = new Set([
  'token', 'access_token', 'bearer', 'auth', 'api_key', 'apikey', 'key', 'secret', 'authorization',
]);
const SAFE_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const SAFE_METHOD_RE = /^[A-Z]{1,16}$/;
const ALLOWED_HANDOFF_STATUSES = new Set<RelayHandoffStatus>(['active', 'completed', 'revoked', 'expired']);

export type RelayAdminTokenResolution =
  | { kind: 'unset' }
  | { kind: 'ok'; token: string; tokenSha256: string }
  | { kind: 'invalid'; message: string };

export function resolveRelayAdminToken(raw: string | undefined): RelayAdminTokenResolution {
  if (raw === undefined) return { kind: 'unset' };
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { kind: 'unset' };
  if (!ADMIN_TOKEN_SHAPE.test(trimmed)) {
    return {
      kind: 'invalid',
      message: 'GBRAIN_ADMIN_TOKEN must be at least 32 chars and match [A-Za-z0-9_-]+.',
    };
  }
  return {
    kind: 'ok',
    token: trimmed,
    tokenSha256: createHash('sha256').update(trimmed, 'utf8').digest('hex'),
  };
}

export async function closeRelayResources(
  relayStore?: RelayStore,
  relayAudit?: RelayAuditSink,
): Promise<void> {
  try {
    relayStore?.close();
  } catch { /* silent-read-ok: best-effort RelayStore close during server shutdown */ }
  const sinks = new Set<RelayAuditSink>();
  if (relayAudit) sinks.add(relayAudit);
  if (relayStore?.auditSink) sinks.add(relayStore.auditSink);
  for (const sink of sinks) {
    await sink.close().catch(() => {});
  }
}

export function guardOAuthVerifierFromAdminToken(
  verifier: OAuthTokenVerifier,
  relayAdminTokenHash: string | undefined,
): OAuthTokenVerifier {
  if (!relayAdminTokenHash) return verifier;
  return {
    async verifyAccessToken(token: string) {
      if (safeHexEqual(createHash('sha256').update(token, 'utf8').digest('hex'), relayAdminTokenHash)) {
        throw new InvalidTokenError('Admin token is not valid on this endpoint');
      }
      return verifier.verifyAccessToken(token);
    },
  };
}

export function buildRelayAdminContext(
  adminSessions: AdminSessions,
  opts: {
    scopedGrants?: import('../mcp/scope-middleware.ts').ScopedGrantStore;
    relayAudit?: RelayAuditSink;
    relayStore?: RelayStore;
    relayAdminToken?: string;
    issuerUrl?: URL | string;
  },
): {
  scopedGrants?: import('../mcp/scope-middleware.ts').ScopedGrantStore;
  relayAudit?: RelayAuditSink;
  relayStore?: RelayStore;
  relayAdminTokenHash?: string;
  requireRelayAdmin: RequestHandler;
} {
  const scopedGrants = opts.scopedGrants ?? opts.relayStore?.grantStore;
  const relayAudit = opts.relayAudit ?? opts.relayStore?.auditSink;
  const tokenRes = resolveRelayAdminToken(opts.relayAdminToken ?? process.env.GBRAIN_ADMIN_TOKEN);
  if (tokenRes.kind === 'invalid') {
    if (opts.relayAdminToken !== undefined) throw new Error(tokenRes.message);
    console.warn(`[serve-http] ignoring invalid GBRAIN_ADMIN_TOKEN env var: ${tokenRes.message}`);
  }
  const relayAdminTokenHash = tokenRes.kind === 'ok' ? tokenRes.tokenSha256 : undefined;
  return {
    ...(scopedGrants ? { scopedGrants } : {}),
    ...(relayAudit ? { relayAudit } : {}),
    ...(opts.relayStore ? { relayStore: opts.relayStore } : {}),
    ...(relayAdminTokenHash ? { relayAdminTokenHash } : {}),
    requireRelayAdmin: createRequireRelayAdmin(adminSessions, relayAdminTokenHash, relayAudit, opts.issuerUrl),
  };
}

function hasQueryToken(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const qIdx = rawUrl.indexOf('?');
  if (qIdx === -1) return false;
  const qs = rawUrl.slice(qIdx + 1).split('#')[0] ?? '';
  for (const key of new URLSearchParams(qs).keys()) {
    if (QUERY_TOKEN_KEYS.has(key.toLowerCase())) return true;
  }
  return false;
}

function parseHttpOrigin(raw: string | URL | undefined): string | null {
  if (raw === undefined) return null;
  try {
    const url = raw instanceof URL ? raw : new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.port === '0') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function parseStrictOriginHeader(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.port === '0') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    if (u.pathname !== '/' || trimmed.endsWith('/')) return null;
    if (u.origin.toLowerCase() !== trimmed.toLowerCase()) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function resolveRequestExpectedOrigins(req: Request, issuerUrl?: URL | string): Set<string> {
  const allowed = new Set<string>();
  const issuerOrigin = parseHttpOrigin(issuerUrl);
  let issuerParsed: URL | null = null;
  if (issuerOrigin) {
    allowed.add(issuerOrigin);
    try { issuerParsed = new URL(issuerOrigin); } catch { issuerParsed = null; }
  }
  const rawHost = req.headers.host;
  if (typeof rawHost === 'string') {
    const host = rawHost.trim();
    if (host.length > 0 && !/[\s/@?#\\]/.test(host)) {
      const isSecure = Boolean(req.secure || (req.socket as { encrypted?: boolean } | undefined)?.encrypted);
      let scheme: 'http:' | 'https:' = isSecure ? 'https:' : 'http:';
      if (issuerParsed && issuerParsed.protocol === 'https:') {
        try {
          const probe = new URL(`https://${host}`);
          if (probe.hostname.toLowerCase() === issuerParsed.hostname.toLowerCase()) {
            scheme = 'https:';
          }
        } catch { /* silent-read-ok: malformed Host header ignored */ }
      }
      const reqOrigin = parseHttpOrigin(`${scheme}//${host}`);
      if (reqOrigin) {
        try {
          const parsedReq = new URL(reqOrigin);
          const defaultPort = scheme === 'https:' ? '443' : '80';
          const normalizedHost = parsedReq.host.toLowerCase();
          const hostWithDefault = parsedReq.port ? normalizedHost : `${parsedReq.hostname.toLowerCase()}:${defaultPort}`;
          if (host.toLowerCase() === normalizedHost || host.toLowerCase() === hostWithDefault) {
            allowed.add(reqOrigin);
          }
        } catch { /* silent-read-ok: malformed synthesized origin ignored */ }
      }
    }
  }
  return allowed;
}

function verifySameOriginCookieRequest(req: Request, issuerUrl?: URL | string): boolean {
  const method = (req.method || '').toUpperCase();
  if (SAFE_HTTP_METHODS.has(method)) return true;

  const rawSecFetchSite = req.headers['sec-fetch-site'];
  const rawOrigin = req.headers.origin;
  if (Array.isArray(rawSecFetchSite) || Array.isArray(rawOrigin)) return false;

  const hasSecFetchSite = typeof rawSecFetchSite === 'string' && rawSecFetchSite.trim().length > 0;
  const hasOrigin = typeof rawOrigin === 'string' && rawOrigin.trim().length > 0;
  if (!hasSecFetchSite && !hasOrigin) return false;

  if (hasSecFetchSite && rawSecFetchSite.trim().toLowerCase() !== 'same-origin') {
    return false;
  }
  if (hasOrigin) {
    const parsedOrigin = parseStrictOriginHeader(rawOrigin);
    if (!parsedOrigin) return false;
    const expected = resolveRequestExpectedOrigins(req, issuerUrl);
    if (!expected.has(parsedOrigin)) return false;
  }
  return true;
}

function parseMediaType(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  if (Array.isArray(header)) return '';
  return header.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function sendRelayJson(res: Response, status: number, body: Record<string, unknown>): void {
  enforceNoStoreHeader(res);
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, 'utf8') > SCOPED_MAX_HTTP_BODY_BYTES) {
    const err = sanitizedScopeError('PAYLOAD_TOO_LARGE');
    res.status(err.http_status).json(err);
    return;
  }
  res.status(status).type('application/json').send(serialized);
}

function sendRelayError(res: Response, err: unknown): void {
  if (err instanceof RelayStoreError) {
    if (err.retry_after_ms !== undefined) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil(err.retry_after_ms / 1_000))));
    }
    sendRelayJson(res, err.http_status, err.toSanitizedJson());
    return;
  }
  const fallback = new RelayStoreError('RELAY_UNAVAILABLE', 'Admin relay backend unavailable.');
  sendRelayJson(res, fallback.http_status, fallback.toSanitizedJson());
}

async function readBoundedJsonObject(
  req: Request,
  res: Response,
  opts?: { allowEmpty?: boolean },
): Promise<Record<string, unknown> | null> {
  const mediaType = parseMediaType(req.headers['content-type']);
  if (mediaType !== null && mediaType !== 'application/json') {
    sendRelayError(res, new RelayStoreError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.'));
    return null;
  }
  if (mediaType === null && !opts?.allowEmpty) {
    sendRelayError(res, new RelayStoreError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json is required.'));
    return null;
  }

  const cl = req.headers['content-length'];
  if (cl !== undefined) {
    const declared = Number.parseInt(Array.isArray(cl) ? cl[0]! : cl, 10);
    if (Number.isFinite(declared) && declared > SCOPED_MAX_HTTP_BODY_BYTES) {
      sendClosedScopedHttpError(req, res, sanitizedScopeError('PAYLOAD_TOO_LARGE'));
      return null;
    }
    if (mediaType === null && Number.isFinite(declared) && declared > 0) {
      sendRelayError(res, new RelayStoreError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json is required for non-empty request bodies.'));
      return null;
    }
  }

  let raw: unknown;
  if (req.body !== undefined) {
    if (mediaType === null) {
      if (typeof req.body === 'string' && req.body.length === 0) return {};
      if (req.body instanceof Uint8Array && req.body.byteLength === 0) return {};
      sendRelayError(res, new RelayStoreError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json is required for non-empty request bodies.'));
      return null;
    }
    const serialized = typeof req.body === 'string' || req.body instanceof Uint8Array
      ? req.body
      : JSON.stringify(req.body);
    const bytes = typeof serialized === 'string' ? Buffer.byteLength(serialized, 'utf8') : serialized.byteLength;
    if (bytes > SCOPED_MAX_HTTP_BODY_BYTES) {
      sendClosedScopedHttpError(req, res, sanitizedScopeError('PAYLOAD_TOO_LARGE'));
      return null;
    }
    if (typeof req.body === 'string' || req.body instanceof Uint8Array) {
      const text = typeof req.body === 'string' ? req.body : Buffer.from(req.body).toString('utf8');
      if (text.trim().length === 0 && opts?.allowEmpty) return {};
      try { raw = JSON.parse(text); } catch {
        sendRelayError(res, new RelayStoreError('INVALID_INPUT', 'Malformed JSON body.'));
        return null;
      }
    } else {
      raw = req.body;
    }
  } else {
    const streamed = await readBoundedStreamBody(req, SCOPED_MAX_HTTP_BODY_BYTES, SCOPED_READ_TIMEOUT_MS);
    if (streamed.status !== 'ok') {
      const code = streamed.status === 'too_large' ? 'PAYLOAD_TOO_LARGE' : streamed.status === 'timeout' ? 'TIMEOUT' : 'DENIED';
      sendClosedScopedHttpError(req, res, sanitizedScopeError(code));
      return null;
    }
    if (streamed.buffer.byteLength === 0) {
      if (opts?.allowEmpty) return {};
      sendRelayError(res, new RelayStoreError('INVALID_INPUT', 'Request body required.'));
      return null;
    }
    if (mediaType === null) {
      sendRelayError(res, new RelayStoreError('UNSUPPORTED_MEDIA_TYPE', 'Content-Type: application/json is required for non-empty request bodies.'));
      return null;
    }
    try { raw = JSON.parse(streamed.buffer.toString('utf8')); } catch {
      sendRelayError(res, new RelayStoreError('INVALID_INPUT', 'Malformed JSON body.'));
      return null;
    }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    sendRelayError(res, new RelayStoreError('INVALID_INPUT', 'JSON body must be an object.'));
    return null;
  }
  return raw as Record<string, unknown>;
}

/**
 * Named middleware verifying owner cookie (with same-origin CSRF enforcement on
 * state-changing methods) OR `GBRAIN_ADMIN_TOKEN` Bearer credential.
 * Fails closed when an Authorization header is present and invalid (never
 * falling back to cookie). Rejects query-string tokens outright and logs only
 * the parameterized Express route template on auth/CSRF denials.
 */
export function createRequireRelayAdmin(
  adminSessions: AdminSessions,
  relayAdminTokenHash: string | undefined,
  auditSink?: RelayAuditSink,
  issuerUrl?: URL | string,
): RequestHandler {
  return function requireRelayAdmin(req: Request, res: Response, next: NextFunction): void {
    const startedMs = Date.now();
    enforceNoStoreHeader(res);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');

    const failAuth = (code: RelayStoreErrorCode = 'UNAUTHORIZED', message = 'Admin authentication required.') => {
      const method = SAFE_METHOD_RE.test(req.method) ? req.method : 'UNKNOWN';
      const routePath = typeof req.route?.path === 'string' ? req.route.path : '/admin';
      const err = new RelayStoreError(code, message);
      auditSink?.record({
        namespace_id: 'admin',
        agent_id: 'admin',
        worker_id: 'admin',
        grant_id: 'admin',
        token_sha256: '0'.repeat(64),
        tool: `http:${method} ${routePath}`.slice(0, 128),
        outcome: 'deny',
        status: err.http_status,
        code,
        latency_ms: Math.max(0, Date.now() - startedMs),
      });
      sendRelayError(res, err);
    };

    if (hasQueryToken(req.originalUrl || req.url)) {
      failAuth('UNAUTHORIZED');
      return;
    }

    const rawAuth = req.headers.authorization;
    if (rawAuth !== undefined) {
      if (!relayAdminTokenHash) {
        failAuth('UNAUTHORIZED');
        return;
      }
      const extracted = extractHeaderBearerToken({ headers: req.headers, url: req.originalUrl || req.url });
      if (!extracted.ok || !safeHexEqual(extracted.token_sha256, relayAdminTokenHash)) {
        failAuth('UNAUTHORIZED');
        return;
      }
      res.locals.ownerAuthenticated = true;
      next();
      return;
    }

    const sessionId = (req.cookies as Record<string, string> | undefined)?.gbrain_admin;
    if (!sessionId || !adminSessions.has(sessionId)) {
      failAuth('UNAUTHORIZED');
      return;
    }
    const expiresAt = adminSessions.get(sessionId)!;
    if (Date.now() > expiresAt) {
      adminSessions.delete(sessionId);
      failAuth('UNAUTHORIZED');
      return;
    }
    if (!verifySameOriginCookieRequest(req, issuerUrl)) {
      failAuth('DENIED', 'Cross-origin cookie request blocked by CSRF policy.');
      return;
    }
    res.locals.ownerAuthenticated = true;
    next();
  };
}

function requireConfiguredRelayStore(ctx: ServeHttpContext, res: Response): RelayStore | null {
  if (!ctx.relayStore) {
    sendRelayError(res, new RelayStoreError('RELAY_UNAVAILABLE', 'Level 1 relay store is not configured on this server.'));
    return null;
  }
  return ctx.relayStore;
}

function queryStringParam(req: Request, name: string): string | undefined {
  const v = req.query?.[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    throw new RelayStoreError('INVALID_INPUT', `Query parameter '${name}' must be a single string.`);
  }
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

function queryBoolParam(req: Request, name: string): boolean | undefined {
  const v = queryStringParam(req, name);
  if (v === undefined) return undefined;
  const lowered = v.toLowerCase();
  if (lowered === 'true' || lowered === '1') return true;
  if (lowered === 'false' || lowered === '0') return false;
  throw new RelayStoreError('INVALID_INPUT', `Query parameter '${name}' must be true, false, 1, or 0.`);
}

function declaredSourcesFromBody(body: Record<string, unknown>): string[] {
  if (body.allowed_source_ids !== undefined) {
    if (!Array.isArray(body.allowed_source_ids)) {
      throw new RelayStoreError('DENIED', 'allowed_source_ids must be an array of explicit source IDs.');
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of body.allowed_source_ids) {
      if (typeof entry !== 'string' || entry.trim().length === 0) {
        throw new RelayStoreError('DENIED', 'allowed_source_ids must contain non-empty strings.');
      }
      const trimmed = entry.trim();
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        if (out.length >= RELAY_L1_MAX_SOURCES_PER_GRANT) {
          throw new RelayStoreError('INVALID_INPUT', `allowed_source_ids exceeds maximum of ${RELAY_L1_MAX_SOURCES_PER_GRANT}.`);
        }
        out.push(trimmed);
      }
    }
    if (body.source_id !== undefined) {
      if (typeof body.source_id !== 'string' || !seen.has(body.source_id.trim())) {
        throw new RelayStoreError('DENIED', 'source_id conflicts with allowed_source_ids.');
      }
    }
    return out;
  }
  if (body.source_id !== undefined) {
    if (typeof body.source_id !== 'string' || body.source_id.trim().length === 0) {
      throw new RelayStoreError('DENIED', 'source_id must be a non-empty string.');
    }
    return [body.source_id.trim()];
  }
  return [];
}

function safeOptionalId(raw: unknown, field: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return validateOptionalSafeIdentifier(raw, field);
  } catch {
    return undefined;
  }
}

function mountRelayHandoffAdmin(app: Express, ctx: ServeHttpContext): void {
  const { adminLimits, requireRelayAdmin } = ctx;

  app.post('/admin/handoff', adminLimits.failures, requireRelayAdmin, async (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    const body = await readBoundedJsonObject(req, res);
    if (!body) return;
    try {
      try {
        assertDistinctPeers(body.sender_agent_id, body.recipient_agent_id);
      } catch (peerErr) {
        if (peerErr instanceof RelayStoreError && peerErr.code === 'SELF_PEER_FORBIDDEN') {
          const safeFrom = safeOptionalId(body.from_grant_id, 'from_grant_id');
          const safeTo = safeOptionalId(body.to_grant_id, 'to_grant_id');
          store.recordDistinctPeerViolation({
            namespace_id: safeOptionalId(body.namespace_id, 'namespace_id') ?? 'unknown',
            sender_agent_id: safeOptionalId(body.sender_agent_id, 'sender_agent_id') ?? 'unknown',
            recipient_agent_id: safeOptionalId(body.recipient_agent_id, 'recipient_agent_id') ?? 'unknown',
            grant_id: safeFrom ?? safeTo ?? 'admin',
            run_id: safeOptionalId(body.run_id, 'run_id'),
            assignment_id: safeOptionalId(body.assignment_id, 'assignment_id'),
            worker_id: safeOptionalId(body.worker_id, 'worker_id'),
            thread_id: safeOptionalId(body.thread_id, 'thread_id'),
            tool: 'http:POST /admin/handoff',
          });
        }
        throw peerErr;
      }
      const result = store.createHandoff(body as unknown as CreateRelayHandoffInput);
      sendRelayJson(res, result.idempotent_replay ? 200 : 201, {
        handoff: result.handoff,
        revoked_from_grant: result.revoked_from_grant,
        reclaimed_asks: result.reclaimed_asks,
        idempotent_replay: result.idempotent_replay,
      });
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.get('/admin/handoff', adminLimits.failures, requireRelayAdmin, (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    try {
      const limit = clampListLimit(queryStringParam(req, 'limit'));
      const rawStatus = queryStringParam(req, 'status');
      if (rawStatus !== undefined && !ALLOWED_HANDOFF_STATUSES.has(rawStatus as RelayHandoffStatus)) {
        throw new RelayStoreError('INVALID_INPUT', 'Invalid handoff status filter.');
      }
      const page = store.listHandoffsPage({
        namespace_id: queryStringParam(req, 'namespace_id'),
        thread_id: queryStringParam(req, 'thread_id'),
        run_id: queryStringParam(req, 'run_id'),
        status: rawStatus as RelayHandoffStatus | undefined,
        cursor: queryStringParam(req, 'cursor'),
        limit,
      });
      let summaries: RelayHandoffSummary[] = page.handoffs.map(({ checkpoint, ...rest }) => ({
        ...rest,
        has_checkpoint: checkpoint !== null,
      }));
      let hasMore = page.has_more;
      let nextCursor = page.next_cursor;
      const buildPayload = () => ({
        handoffs: summaries,
        count: summaries.length,
        limit,
        has_more: hasMore,
        next_cursor: nextCursor,
      });
      while (summaries.length > 1 && Buffer.byteLength(JSON.stringify(buildPayload()), 'utf8') > SCOPED_MAX_HTTP_BODY_BYTES) {
        summaries = summaries.slice(0, summaries.length - 1);
        hasMore = true;
        const last = summaries[summaries.length - 1]!;
        nextCursor = encodeRelayCursor(last.created_at_ms, last.handoff_id);
      }
      sendRelayJson(res, 200, buildPayload());
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.get('/admin/handoff/:handoffId', adminLimits.failures, requireRelayAdmin, (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    try {
      const handoff = store.getHandoff(String(req.params.handoffId ?? ''));
      if (!handoff) {
        sendRelayError(res, new RelayStoreError('NOT_FOUND', 'Handoff not found.'));
        return;
      }
      const thread = store.getThreadState(handoff.namespace_id, handoff.thread_id);
      sendRelayJson(res, 200, {
        handoff,
        current_policy_epoch: thread?.policy_epoch ?? handoff.policy_epoch,
      });
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.post('/admin/handoff/:handoffId/revoke', adminLimits.failures, requireRelayAdmin, async (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    const body = await readBoundedJsonObject(req, res, { allowEmpty: true });
    if (!body) return;
    try {
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        throw new RelayStoreError('INVALID_INPUT', 'reason must be a string.');
      }
      if (body.revoke_to_grant !== undefined && typeof body.revoke_to_grant !== 'boolean') {
        throw new RelayStoreError('INVALID_INPUT', 'revoke_to_grant must be a boolean.');
      }
      const result = store.revokeHandoff(String(req.params.handoffId ?? ''), {
        revokeToGrant: body.revoke_to_grant === true,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      });
      sendRelayJson(res, 200, result as unknown as Record<string, unknown>);
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.delete('/admin/handoff/:handoffId', adminLimits.failures, requireRelayAdmin, (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    try {
      const result = store.revokeHandoff(String(req.params.handoffId ?? ''));
      sendRelayJson(res, 200, result as unknown as Record<string, unknown>);
    } catch (err) {
      sendRelayError(res, err);
    }
  });
}

/** Mount Level 1 /admin/grants and /admin/handoff routes (before mountSpa). */
export function mountRelayAdmin(app: Express, ctx: ServeHttpContext): void {
  const { adminLimits, requireRelayAdmin } = ctx;

  app.post('/admin/grants', adminLimits.failures, requireRelayAdmin, async (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    let clientDisconnected = false;
    const onPrematureClose = () => {
      if (!res.writableEnded) clientDisconnected = true;
    };
    res.once('close', onPrematureClose);
    const body = await readBoundedJsonObject(req, res);
    if (!body) {
      res.off('close', onPrematureClose);
      return;
    }
    try {
      const declared = declaredSourcesFromBody(body);
      if (declared.length === 0 || declared.includes('__all__')) {
        throw new RelayStoreError('DENIED', 'At least one explicit non-__all__ allowed source ID is required.');
      }
      const eligibility = await runScopedWithTimeout(async () => {
        await readHonorAliases(ctx.engine, { onError: 'fail_closed', timeoutMs: SCOPED_READ_TIMEOUT_MS });
        return filterScopedEngineSources(ctx.engine, new Set(declared), false);
      }, SCOPED_READ_TIMEOUT_MS);
      if (eligibility.status === 'timeout') {
        throw new RelayStoreError('TIMEOUT', 'Source eligibility check timed out.');
      }
      if (eligibility.status === 'error') {
        throw eligibility.error;
      }
      const liveSet = new Set(eligibility.value);
      for (const s of declared) {
        if (!liveSet.has(s)) {
          throw new RelayStoreError('DENIED', 'Requested source is unavailable or restricted under strictScopedPrivacy.');
        }
      }
      if (clientDisconnected || res.destroyed || res.writableEnded || res.closed || req.socket?.destroyed) return;
      const result = store.issueGrant(body as unknown as IssueRelayGrantInput);
      sendRelayJson(res, result.idempotent_replay ? 200 : 201, {
        grant: result.grant,
        token: result.token,
        idempotent_replay: result.idempotent_replay,
      });
    } catch (err) {
      if (!clientDisconnected && !res.destroyed && !res.writableEnded && !res.closed) {
        sendRelayError(res, err);
      }
    } finally {
      res.off('close', onPrematureClose);
    }
  });

  app.get('/admin/grants', adminLimits.failures, requireRelayAdmin, (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    try {
      const limit = clampListLimit(queryStringParam(req, 'limit'));
      const page = store.listGrantsPage({
        namespace_id: queryStringParam(req, 'namespace_id'),
        run_id: queryStringParam(req, 'run_id'),
        assignment_id: queryStringParam(req, 'assignment_id'),
        worker_id: queryStringParam(req, 'worker_id'),
        agent_id: queryStringParam(req, 'agent_id'),
        include_revoked: queryBoolParam(req, 'include_revoked'),
        include_expired: queryBoolParam(req, 'include_expired'),
        cursor: queryStringParam(req, 'cursor'),
        limit,
      });
      let grants = page.grants;
      let hasMore = page.has_more;
      let nextCursor = page.next_cursor;
      const buildPayload = () => ({
        grants,
        count: grants.length,
        limit,
        has_more: hasMore,
        next_cursor: nextCursor,
      });
      while (grants.length > 1 && Buffer.byteLength(JSON.stringify(buildPayload()), 'utf8') > SCOPED_MAX_HTTP_BODY_BYTES) {
        grants = grants.slice(0, grants.length - 1);
        hasMore = true;
        const last = grants[grants.length - 1]!;
        nextCursor = encodeRelayCursor(last.created_at_ms, last.grant_id);
      }
      sendRelayJson(res, 200, buildPayload());
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.get('/admin/grants/:grantId', adminLimits.failures, requireRelayAdmin, (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    try {
      const grant = store.getGrant(String(req.params.grantId ?? ''));
      if (!grant) {
        sendRelayError(res, new RelayStoreError('NOT_FOUND', 'Grant not found.'));
        return;
      }
      sendRelayJson(res, 200, { grant });
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.post('/admin/grants/:grantId/revoke', adminLimits.failures, requireRelayAdmin, async (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    const body = await readBoundedJsonObject(req, res, { allowEmpty: true });
    if (!body) return;
    try {
      if (body.reason !== undefined && typeof body.reason !== 'string') {
        throw new RelayStoreError('INVALID_INPUT', 'reason must be a string.');
      }
      const result = store.revokeGrant(String(req.params.grantId ?? ''), {
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      });
      sendRelayJson(res, 200, result as unknown as Record<string, unknown>);
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  app.delete('/admin/grants/:grantId', adminLimits.failures, requireRelayAdmin, (req: Request, res: Response) => {
    const store = requireConfiguredRelayStore(ctx, res);
    if (!store) return;
    try {
      const result = store.revokeGrant(String(req.params.grantId ?? ''));
      sendRelayJson(res, 200, result as unknown as Record<string, unknown>);
    } catch (err) {
      sendRelayError(res, err);
    }
  });

  mountRelayHandoffAdmin(app, ctx);
}
