/**
 * Owner-only /admin/api/v1/connections/* and /admin/api/v1/capabilities HTTP
 * contract plus cookie-less /oauth/callback/:provider ticket handoff.
 *
 * Every /admin/* route carries `requireAdmin` FIRST (pinned by
 * test/serve-http-admin-route-guard.test.ts) followed by session-keyed rate
 * limiting. All error responses use secret-redacting RFC 9457
 * (application/problem+json).
 */

import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Express, NextFunction, Request, RequestHandler, Response } from 'express';
import {
  PROBLEM_CONTENT_TYPE,
  buildProblemDetails,
  formatSafeConnectionLog,
  isConnectionProblemError,
  normalizeConnectionError,
  type ProblemDetails,
} from '../core/creds/problem-details.ts';
import { PROVIDER_SLUG_RE, redactCredentialText } from '../core/creds/redact.ts';
import { safeHexEqual } from '../core/timing-safe.ts';
import { VERSION } from '../version.ts';
import {
  CONNECTIONS_API_VERSION,
  CONNECTIONS_CONTRACT_SCHEMA_VERSION,
  ConnectionsService,
  hashSessionId,
  parseConnectionId,
  type ConnectionStore,
  type ConnectionsServiceDeps,
} from './serve-http-connections-service.ts';
import { createAdminLimiters } from './serve-http-admin-limits.ts';
import { mountAdminServices } from './serve-http-services.ts';
import { getOrCreateAdminCsrfForSession } from './serve-http-admin-csrf.ts';
import { FileVaultBackend } from '../core/creds/vault.ts';
import { mountKeyFiles } from './serve-http-key-files.ts';
import { mountOnePassword } from './serve-http-onepassword.ts';
import { mountPayments } from './serve-http-payments.ts';
import { mountConversations } from './serve-http-conversations.ts';
import { logSavedKeyAction, mayShowKeys, mountShowSavedKey, type SavedKeyAction } from './serve-http-key-view.ts';
import { editOwnerDetails } from './serve-http-owner-details.ts';
import type { ServeHttpContext } from './serve-http.ts';

const MAX_BODY_BYTES = 64 * 1024;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,128}$/;
const DEFAULT_IDEMPOTENCY_TTL_MS = 10 * 60_000;
const MAX_IDEMPOTENCY_ENTRIES = 512;
const CSRF_HEX_RE = /^[a-f0-9]{64}$/;

interface IdempotencyEntry {
  fingerprint: string;
  state: 'inflight' | 'settled';
  status?: number;
  bodyJson?: string;
  expiresAt: number;
}

class IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(opts: { ttlMs?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  private sweep(nowMs: number): void {
    for (const [k, v] of this.entries) {
      if (v.expiresAt <= nowMs) this.entries.delete(k);
    }
    if (this.entries.size >= MAX_IDEMPOTENCY_ENTRIES) {
      for (const [k, v] of this.entries) {
        if (this.entries.size < MAX_IDEMPOTENCY_ENTRIES) break;
        if (v.state !== 'inflight') this.entries.delete(k);
      }
    }
  }

  begin(
    key: string,
    fingerprint: string,
  ): { kind: 'proceed' } | { kind: 'replay'; status: number; bodyJson: string } | { kind: 'conflict' } | { kind: 'inflight' } {
    const nowMs = this.now();
    this.sweep(nowMs);
    const hit = this.entries.get(key);
    if (hit && hit.expiresAt > nowMs) {
      if (hit.fingerprint !== fingerprint) return { kind: 'conflict' };
      if (hit.state === 'inflight') return { kind: 'inflight' };
      return { kind: 'replay', status: hit.status!, bodyJson: hit.bodyJson! };
    }
    this.entries.set(key, { fingerprint, state: 'inflight', expiresAt: nowMs + this.ttlMs });
    return { kind: 'proceed' };
  }

  settle(key: string, status: number, bodyJson: string): void {
    const hit = this.entries.get(key);
    if (!hit) return;
    hit.state = 'settled';
    hit.status = status;
    hit.bodyJson = bodyJson;
    hit.expiresAt = this.now() + this.ttlMs;
  }

  abort(key: string): void {
    const hit = this.entries.get(key);
    if (hit && hit.state === 'inflight') this.entries.delete(key);
  }
}

export function setSecurityHeaders(res: Response, correlationId: string): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; frame-ancestors 'none'");
  res.setHeader('X-Correlation-Id', correlationId);
}

export function sendProblem(res: Response, problem: Omit<ProblemDetails, 'code'> & { code: string }): void {
  setSecurityHeaders(res, problem.correlation_id);
  if (problem.retry_after !== null) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil(problem.retry_after))));
  }
  res.status(problem.status).type(PROBLEM_CONTENT_TYPE).send(JSON.stringify(problem));
}

const PROTOCOL_SAFE_KEYS = new Set([
  'api_version',
  'server_version',
  'contract_schema_version',
  'redirect_uri',
  'csrf_token',
  'completion_ticket',
  'state',
  'authorization_url',
  'expires_at',
  'checked_at',
  'connected_at',
  'last_refresh_ok_at',
  'last_used_at',
  'last_verified_at',
  'fingerprint_last4',
  'url',
  'username',
  'title',
  'saved_as',
]);

function redactJsonValue(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === 'string') return redactCredentialText(value, secrets);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, secrets));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = PROTOCOL_SAFE_KEYS.has(k) ? v : redactJsonValue(v, secrets);
    }
    return out;
  }
  return value;
}

function sendJsonSafe(
  res: Response,
  status: number,
  payload: unknown,
  correlationId: string,
  secrets: readonly string[],
): string {
  setSecurityHeaders(res, correlationId);
  const filteredNeedles = secrets.filter((s) => s.length >= 8);
  const scrubbedObj = redactJsonValue(payload, filteredNeedles);
  const serialized = JSON.stringify(scrubbedObj);
  res.status(status).type('application/json; charset=utf-8').send(serialized);
  return serialized;
}

function parseConnectionsMediaType(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  if (Array.isArray(header)) return '';
  return header.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function parseStrictOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/' || trimmed.endsWith('/')) return null;
    return u.origin;
  } catch {
    return null;
  }
}

function expectedOrigins(req: Request, issuerUrl: URL): Set<string> {
  const allowed = new Set<string>([issuerUrl.origin]);
  const host = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (host && !/[\s/@?#\\]/.test(host)) {
    const scheme = req.secure ? 'https:' : 'http:';
    try {
      allowed.add(new URL(`${scheme}//${host}`).origin);
    } catch { /* ignore malformed Host */ }
  }
  return allowed;
}

function verifyMutationCsrf(
  req: Request,
  issuerUrl: URL,
  csrfForSession: (sessionId: string) => string,
): { ok: true } | { ok: false; detail: string } {
  let hasProof = false;

  const secFetchSite = req.headers['sec-fetch-site'];
  if (Array.isArray(secFetchSite)) return { ok: false, detail: 'Duplicate Sec-Fetch-Site header.' };
  if (typeof secFetchSite === 'string' && secFetchSite.trim().length > 0) {
    const norm = secFetchSite.trim().toLowerCase();
    if (norm !== 'same-origin' && norm !== 'none') {
      return { ok: false, detail: `Cross-site request blocked (Sec-Fetch-Site: ${norm}).` };
    }
    if (norm === 'same-origin') hasProof = true;
  }

  const originHeader = req.headers.origin;
  if (Array.isArray(originHeader)) return { ok: false, detail: 'Duplicate Origin header.' };
  if (typeof originHeader === 'string' && originHeader.trim().length > 0) {
    const parsed = parseStrictOrigin(originHeader);
    if (!parsed || !expectedOrigins(req, issuerUrl).has(parsed)) {
      return { ok: false, detail: 'Origin header does not match this server origin.' };
    }
    hasProof = true;
  }

  const csrfHeader = req.headers['x-gbrain-csrf'];
  if (Array.isArray(csrfHeader)) return { ok: false, detail: 'Duplicate X-GBrain-CSRF header.' };
  if (typeof csrfHeader === 'string' && csrfHeader.trim().length > 0) {
    const sessionId = String((req.cookies as Record<string, string> | undefined)?.gbrain_admin ?? '');
    const candidate = csrfHeader.trim();
    if (!CSRF_HEX_RE.test(candidate) || !safeHexEqual(candidate, csrfForSession(sessionId))) {
      return { ok: false, detail: 'Invalid X-GBrain-CSRF token.' };
    }
    hasProof = true;
  }

  if (!hasProof) {
    return { ok: false, detail: 'Missing CSRF proof: send X-GBrain-CSRF, same-origin Origin, or Sec-Fetch-Site: same-origin.' };
  }

  return { ok: true };
}

async function readBoundedJsonBody(
  req: Request,
  correlationId: string,
  opts: { allowEmpty?: boolean; maxBytes?: number } = {},
): Promise<{ ok: true; body: Record<string, unknown>; rawBytes: Buffer } | { ok: false; problem: ProblemDetails }> {
  const { maxBytes = MAX_BODY_BYTES } = opts;
  const tooLarge = `Request body exceeds the limit of ${Math.floor(maxBytes / 1024)} KiB.`;
  const mediaType = parseConnectionsMediaType(req.headers['content-type']);
  const contentLength = Number.parseInt(String(req.headers['content-length'] ?? '0'), 10);
  if (mediaType !== null && mediaType !== 'application/json') {
    if (!(opts.allowEmpty && contentLength === 0 && mediaType === '')) {
      return {
        ok: false,
        problem: buildProblemDetails({
          code: 'UNSUPPORTED_MEDIA_TYPE',
          detail: 'Content-Type must be application/json.',
          correlationId,
        }),
      };
    }
  }

  // If upstream middleware already parsed req.body into a plain object, use it directly.
  if (req.body && typeof req.body === 'object' && !Array.isArray(req.body) && !Buffer.isBuffer(req.body)) {
    const raw = Buffer.from(JSON.stringify(req.body), 'utf8');
    if (raw.byteLength > maxBytes) {
      return {
        ok: false,
        problem: buildProblemDetails({ code: 'PAYLOAD_TOO_LARGE', detail: tooLarge, correlationId }),
      };
    }
    return { ok: true, body: req.body as Record<string, unknown>, rawBytes: raw };
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        return {
          ok: false,
          problem: buildProblemDetails({ code: 'PAYLOAD_TOO_LARGE', detail: tooLarge, correlationId }),
        };
      }
      chunks.push(buf);
    }
  } catch {
    return {
      ok: false,
      problem: buildProblemDetails({ code: 'INVALID_JSON', detail: 'Failed to read request body.', correlationId }),
    };
  }

  const rawBytes = Buffer.concat(chunks);
  if (rawBytes.byteLength === 0) {
    if (opts.allowEmpty) return { ok: true, body: {}, rawBytes };
    return {
      ok: false,
      problem: buildProblemDetails({ code: 'INVALID_JSON', detail: 'Request body must be a JSON object.', correlationId }),
    };
  }

  if (mediaType !== 'application/json') {
    return {
      ok: false,
      problem: buildProblemDetails({
        code: 'UNSUPPORTED_MEDIA_TYPE',
        detail: 'Content-Type must be application/json.',
        correlationId,
      }),
    };
  }

  try {
    const parsed = JSON.parse(rawBytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        problem: buildProblemDetails({ code: 'INVALID_JSON', detail: 'Request body must be a JSON object.', correlationId }),
      };
    }
    return { ok: true, body: parsed as Record<string, unknown>, rawBytes };
  } catch {
    // Never include JSON.parse error message: it can quote raw secret bytes from malformed JSON.
    return {
      ok: false,
      problem: buildProblemDetails({ code: 'INVALID_JSON', detail: 'Request body is not valid JSON.', correlationId }),
    };
  }
}

function readIdempotencyKey(
  req: Request,
  required: boolean,
  correlationId: string,
): { ok: true; key: string | null } | { ok: false; problem: ProblemDetails } {
  const raw = req.headers['idempotency-key'];
  if (raw === undefined) {
    if (required) {
      return {
        ok: false,
        problem: buildProblemDetails({
          code: 'IDEMPOTENCY_KEY_REQUIRED',
          detail: 'Idempotency-Key header is required for this operation.',
          correlationId,
        }),
      };
    }
    return { ok: true, key: null };
  }
  if (Array.isArray(raw) || !IDEMPOTENCY_KEY_RE.test(raw.trim())) {
    return {
      ok: false,
      problem: buildProblemDetails({
        code: 'IDEMPOTENCY_KEY_INVALID',
        detail: 'Idempotency-Key must be 1-128 printable ASCII characters with no whitespace.',
        correlationId,
      }),
    };
  }
  return { ok: true, key: raw.trim() };
}

function requestFingerprint(method: string, path: string, rawBytes: Buffer): string {
  return createHash('sha256').update(method).update('\0').update(path).update('\0').update(rawBytes).digest('hex');
}

function sessionFromReq(req: Request): string {
  return String((req.cookies as Record<string, string> | undefined)?.gbrain_admin ?? '');
}

function paramId(req: Request): string {
  const raw = req.params.id;
  return Array.isArray(raw) ? raw[0] ?? '' : String(raw ?? '');
}

/** What every owner-only change here goes through: the CSRF proof, a bounded JSON body, and one run per Idempotency-Key. */
export function createAdminMutations(app: Express, issuerUrl: URL, area: string, opts: { idempotencyTtlMs?: number; now?: () => number; log?: (line: string) => void } = {}) {
  const idempotency = new IdempotencyStore({ ttlMs: opts.idempotencyTtlMs, now: opts.now });
  const csrfForSession = getOrCreateAdminCsrfForSession(app);
  const log = opts.log ?? ((line: string) => { console.error(line); });
  const guardMutation = (req: Request, res: Response, next: NextFunction): void => {
    const correlationId = randomUUID();
    res.locals.correlationId = correlationId;
    const csrf = verifyMutationCsrf(req, issuerUrl, csrfForSession);
    if (!csrf.ok) {
      sendProblem(res, buildProblemDetails({ code: 'CSRF_REJECTED', detail: csrf.detail, correlationId }));
      return;
    }
    next();
  };

  const runIdempotentMutation = async (
    req: Request,
    res: Response,
    opts: { action: string; pathSuffix: string; allowEmpty: boolean; requireIdempotencyKey: boolean },
    exec: (ctxRun: {
      id: string;
      sessionHash: string;
      body: Record<string, unknown>;
      correlationId: string;
      secrets: string[];
    }) => Promise<unknown>,
  ): Promise<void> => {
    const correlationId = String(res.locals.correlationId ?? randomUUID());
    const secrets: string[] = [];
    const parsedBody = await readBoundedJsonBody(req, correlationId, { allowEmpty: opts.allowEmpty });
    if (!parsedBody.ok) { sendProblem(res, parsedBody.problem); return; }
    if (typeof parsedBody.body.secret === 'string' && parsedBody.body.secret.length > 0) {
      secrets.push(parsedBody.body.secret);
    }
    const idem = readIdempotencyKey(req, opts.requireIdempotencyKey, correlationId);
    if (!idem.ok) { sendProblem(res, idem.problem); return; }

    const id = paramId(req);
    const sessionHash = hashSessionId(sessionFromReq(req));
    const cacheKey = idem.key ? `${sessionHash}:${opts.action}:${id}:${idem.key}` : null;
    if (cacheKey) {
      const fp = requestFingerprint('POST', `/admin/api/v1/${area}/${id}/${opts.pathSuffix}`, parsedBody.rawBytes);
      const state = idempotency.begin(cacheKey, fp);
      if (state.kind === 'replay') {
        setSecurityHeaders(res, correlationId);
        res.setHeader('Idempotency-Replayed', 'true');
        res.status(state.status).type('application/json; charset=utf-8').send(state.bodyJson);
        return;
      }
      if (state.kind === 'conflict') {
        sendProblem(res, buildProblemDetails({ code: 'IDEMPOTENCY_KEY_CONFLICT', detail: 'Idempotency-Key was previously used with a different payload.', correlationId, secrets }));
        return;
      }
      if (state.kind === 'inflight') {
        sendProblem(res, buildProblemDetails({ code: 'IDEMPOTENCY_IN_FLIGHT', detail: 'A matching request with this Idempotency-Key is already in progress.', correlationId, secrets }));
        return;
      }
    }

    try {
      const result = await exec({ id, sessionHash, body: parsedBody.body, correlationId, secrets });
      const bodyJson = sendJsonSafe(res, 200, result, correlationId, secrets);
      if (cacheKey) idempotency.settle(cacheKey, 200, bodyJson);
    } catch (err) {
      if (cacheKey) idempotency.abort(cacheKey);
      if (!isConnectionProblemError(err)) {
        log(formatSafeConnectionLog(`unhandled_${opts.action}`, correlationId, err, secrets));
      }
      sendProblem(res, normalizeConnectionError(err, { correlationId, secrets }));
    }
  };
  return { csrfForSession, guardMutation, runIdempotentMutation, log };
}

export function mountAdminConnections(
  app: Express,
  ctx: Pick<ServeHttpContext, 'engine' | 'issuerUrl' | 'requireAdmin' | 'usageGbrainHome'> & {
    adminLimits?: Partial<ServeHttpContext['adminLimits']>;
  },
  depsOverride: Partial<ConnectionsServiceDeps> = {},
): ConnectionsService {
  const { requireAdmin, adminLimits, issuerUrl } = ctx;
  const service = new ConnectionsService({
    engine: ctx.engine,
    issuerUrl,
    gbrainHome: ctx.usageGbrainHome,
    ...depsOverride,
  });
  const { csrfForSession, guardMutation, runIdempotentMutation, log } = createAdminMutations(app, issuerUrl, 'connections', depsOverride);
  const fallbackLimits = (!adminLimits?.connections || !adminLimits?.oauthCallback)
    ? createAdminLimiters()
    : null;
  const connectionsLimit: RequestHandler = adminLimits?.connections ?? fallbackLimits!.connections;
  const oauthCallbackLimit: RequestHandler = adminLimits?.oauthCallback ?? fallbackLimits!.oauthCallback;

  app.get('/admin/api/v1/capabilities', requireAdmin, connectionsLimit, (req: Request, res: Response) => {
    const correlationId = randomUUID();
    sendJsonSafe(
      res,
      200,
      {
        api_version: CONNECTIONS_API_VERSION,
        server_version: VERSION,
        contract_schema_version: CONNECTIONS_CONTRACT_SCHEMA_VERSION,
        csrf_token: csrfForSession(sessionFromReq(req)),
        features: {
          connections_v1: true,
          continuity_v1: true,
          async_vault_lock: true,
          save_unverified: true,
          oauth_completion_ticket: true,
          connected_services: true,
          idempotency_key: true,
          show_saved_key: true,
          edit_details: true,
          key_files: service.vault instanceof FileVaultBackend,
          onepassword: service.vault instanceof FileVaultBackend,
          cas_expected_generation: true,
          rfc9457_errors: true,
          message_connections_v1: true,
          oauth_client_file: true,
          conversation_imports: true,
        },
        supported_providers: {
          vault: ['google', 'openai', 'anthropic', 'gemini', 'voyage', 'exa', 'github'],
          connector: ['chatgpt', 'claude', 'perplexity', 'fireflies', 'slack', 'imessage'],
          oauth: ['google'],
        },
      },
      correlationId,
      [],
    );
  });

  app.get('/admin/api/v1/connections', requireAdmin, connectionsLimit, async (req: Request, res: Response) => {
    const correlationId = randomUUID();
    try {
      const providerRaw = typeof req.query.provider === 'string' && req.query.provider.trim()
        ? req.query.provider.trim().toLowerCase()
        : undefined;
      if (providerRaw !== undefined && !PROVIDER_SLUG_RE.test(providerRaw)) {
        sendProblem(res, buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: 'provider filter must be a valid lowercase provider slug.',
          correlationId,
        }));
        return;
      }
      const storeRaw = typeof req.query.store === 'string' && req.query.store.trim()
        ? req.query.store.trim().toLowerCase()
        : undefined;
      if (storeRaw !== undefined && storeRaw !== 'vault' && storeRaw !== 'connector') {
        sendProblem(res, buildProblemDetails({
          code: 'INVALID_REQUEST',
          detail: 'store filter must be "vault" or "connector".',
          correlationId,
        }));
        return;
      }
      const filter = {
        ...(providerRaw ? { provider: providerRaw } : {}),
        ...(storeRaw ? { store: storeRaw as ConnectionStore } : {}),
      };
      const connections = await service.listConnections(filter);
      const providers = await service.listProviders(filter);
      sendJsonSafe(
        res,
        200,
        {
          api_version: CONNECTIONS_API_VERSION,
          csrf_token: csrfForSession(sessionFromReq(req)),
          connections,
          providers,
          keys_encrypted: service.vault instanceof FileVaultBackend ? await service.vault.encrypted() : null, // null: not in the file of this computer
          can_show_keys: mayShowKeys(req, issuerUrl, depsOverride.env ?? process.env),
        },
        correlationId,
        [],
      );
    } catch (err) {
      log(formatSafeConnectionLog('list_failed', correlationId, err, []));
      sendProblem(res, normalizeConnectionError(err, { correlationId, upstream: 'vault' }));
    }
  });

  /** Writes down what was done with a saved key once it is done. A log that can't be written doesn't undo it. */
  const logged = async <T>(req: Request, id: string, action: (result: T) => SavedKeyAction | null, run: Promise<T>): Promise<T> => {
    const result = await run;
    const { credentialId, store } = parseConnectionId(id);
    const done = store === 'vault' ? action(result) : null;
    if (done) {
      try { await logSavedKeyAction(ctx.engine, done, credentialId, sessionFromReq(req)); }
      catch { log(`[connections] ${done} of ${credentialId} is done, but its log row could not be written`); }
    }
    return result;
  };

  mountShowSavedKey(app, {
    requireAdmin, connectionsLimit, guardMutation, vault: service.vault, engine: ctx.engine, issuerUrl, env: depsOverride.env ?? process.env,
    sessionOf: sessionFromReq, setSecurityHeaders,
    fail: (res, err, correlationId) => {
      if (!isConnectionProblemError(err)) log(formatSafeConnectionLog('show_failed', correlationId, err, []));
      sendProblem(res, normalizeConnectionError(err, { correlationId, upstream: 'vault' }));
    },
  });

  mountKeyFiles(app, {
    requireAdmin, connectionsLimit, guardMutation, vault: service.vault, engine: ctx.engine, issuerUrl, env: depsOverride.env ?? process.env, target: depsOverride.backupTarget,
    csrf: req => csrfForSession(sessionFromReq(req)), sessionOf: sessionFromReq, setSecurityHeaders, sendProblem, log,
    readBody: (req, correlationId, maxBytes) => readBoundedJsonBody(req, correlationId, { allowEmpty: true, maxBytes }),
  });

  mountOnePassword(app, {
    requireAdmin, connectionsLimit, guardMutation, vault: service.vault, engine: ctx.engine, env: depsOverride.env ?? process.env, run: depsOverride.runOnePassword,
    csrf: req => csrfForSession(sessionFromReq(req)), sessionOf: sessionFromReq, setSecurityHeaders, sendProblem, log,
    readBody: (req, correlationId, maxBytes) => readBoundedJsonBody(req, correlationId, { allowEmpty: true, maxBytes }),
  });

  mountPayments(app, {
    requireAdmin, connectionsLimit, guardMutation, vault: service.vault, connect: depsOverride.connectPaymentBrowser, watchMs: depsOverride.paymentWatchMs,
    csrf: req => csrfForSession(sessionFromReq(req)), setSecurityHeaders, sendProblem, log,
    readBody: (req, correlationId, maxBytes) => readBoundedJsonBody(req, correlationId, { allowEmpty: true, maxBytes }),
  });

  mountConversations(app, {
    engine: ctx.engine, requireAdmin, connectionsLimit, guardMutation, encrypted: provider => service.encryptedFor(provider), sync: depsOverride.conversations,
    csrf: req => csrfForSession(sessionFromReq(req)), send: sendJsonSafe, sendProblem, log,
    readBody: (req, correlationId, maxBytes) => readBoundedJsonBody(req, correlationId, { allowEmpty: true, maxBytes }),
  });

  app.post('/admin/api/v1/connections/:id/secret', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'secret', pathSuffix: 'secret', allowEmpty: false, requireIdempotencyKey: false },
      ({ id, body, correlationId, secrets }) => logged(req, id, result => result.prior_secret_replaced ? 'replace' : 'save', service.saveSecret(id, body, correlationId, secrets))));

  app.post('/admin/api/v1/connections/:id/use', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'use', pathSuffix: 'use', allowEmpty: false, requireIdempotencyKey: false },
      ({ id, body, correlationId }) => logged(req, id, () => body.enabled ? 'switch_on' : 'switch_off', service.setKeyUse(id, body, correlationId))));

  app.post('/admin/api/v1/connections/:id/details', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'details', pathSuffix: 'details', allowEmpty: false, requireIdempotencyKey: false },
      ({ id, body, correlationId }) => logged(req, id, () => 'edit', editOwnerDetails(service.vault, id, body, correlationId))));

  app.post('/admin/api/v1/connections/:id/client', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'client', pathSuffix: 'client', allowEmpty: false, requireIdempotencyKey: false },
      async ({ id, body, correlationId, secrets }) => service.clientFiles.save(id, body, correlationId, secrets)));

  app.post('/admin/api/v1/connections/:id/oauth/start', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'oauth_start', pathSuffix: 'oauth/start', allowEmpty: true, requireIdempotencyKey: false },
      ({ id, sessionHash, body, correlationId }) => service.startOAuth(id, sessionHash, body, correlationId)));

  app.post('/admin/api/v1/connections/:id/oauth/complete', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'oauth_complete', pathSuffix: 'oauth/complete', allowEmpty: false, requireIdempotencyKey: true },
      ({ id, sessionHash, body, correlationId, secrets }) => service.completeOAuth(id, sessionHash, body, correlationId, secrets)));

  app.post('/admin/api/v1/connections/:id/test', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'test', pathSuffix: 'test', allowEmpty: true, requireIdempotencyKey: false },
      ({ id, correlationId, secrets }) => service.testConnection(id, correlationId, secrets)));

  app.post('/admin/api/v1/connections/:id/revoke', requireAdmin, connectionsLimit, guardMutation, (req, res) =>
    runIdempotentMutation(req, res, { action: 'revoke', pathSuffix: 'revoke', allowEmpty: true, requireIdempotencyKey: false },
      ({ id, body, correlationId, secrets }) => logged(req, id, result => result.file_deleted ? 'remove' : null, service.revokeConnection(id, body, correlationId, secrets))));

  mountAdminServices(app, {
    requireAdmin, connectionsLimit, guardMutation, now: depsOverride.now, log,
    readBody: readBoundedJsonBody, send: sendJsonSafe, sendProblem, csrfForSession, sessionOf: sessionFromReq,
  });

  // Cookie-less two-step OAuth callback: validates 10-min HMAC state and issues
  // a 60-second single-use completion_ticket without reading/setting admin cookies
  // or mutating the vault.
  app.get('/oauth/callback/:provider', oauthCallbackLimit, (req: Request, res: Response) => {
    const correlationId = randomUUID();
    const rawProvider = Array.isArray(req.params.provider) ? req.params.provider[0] ?? '' : String(req.params.provider ?? '');
    const state = typeof req.query.state === 'string' ? req.query.state : undefined;
    const code = typeof req.query.code === 'string' ? req.query.code : undefined;
    const error = typeof req.query.error === 'string' ? req.query.error : undefined;
    try {
      const result = service.redeemOAuthCallback(rawProvider, { state, code, error }, correlationId);
      const accept = String(req.headers.accept ?? '');
      if (result.return_url && accept.includes('text/html') && !accept.includes('application/json')) {
        setSecurityHeaders(res, correlationId);
        const dest = new URL(result.return_url);
        dest.hash = new URLSearchParams({
          completion_ticket: result.completion_ticket,
          credential_id: result.credential_id,
        }).toString();
        res.redirect(302, dest.toString());
        return;
      }
      sendJsonSafe(
        res,
        200,
        {
          api_version: result.api_version,
          credential_id: result.credential_id,
          provider: result.provider,
          completion_ticket: result.completion_ticket,
          expires_at: result.expires_at,
        },
        correlationId,
        code ? [code] : [],
      );
    } catch (err) {
      sendProblem(res, normalizeConnectionError(err, { correlationId, upstream: rawProvider, secrets: code ? [code] : [] }));
    }
  });

  return service;
}
