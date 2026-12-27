/**
 * Shared admin CSRF token derivation, security headers, and bounded JSON reader
 * for /admin/api/v1/connections/* and /admin/api/v1/continuity/*.
 *
 * Keyed per Express app instance so GET /admin/api/v1/capabilities issues one
 * session CSRF token valid across both admin v1 API families.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { Express, Request, Response } from 'express';
import { buildProblemDetails, type ProblemDetails } from '../core/creds/problem-details.ts';
import { safeHexEqual } from '../core/timing-safe.ts';

const MAX_BODY_BYTES = 64 * 1024;
const CSRF_HEX_RE = /^[a-f0-9]{64}$/;

const APP_CSRF_SECRETS = new WeakMap<Express, Buffer>();

export function getOrCreateAdminCsrfForSession(app: Express): (sessionId: string) => string {
  let secret = APP_CSRF_SECRETS.get(app);
  if (!secret) {
    secret = randomBytes(32);
    APP_CSRF_SECRETS.set(app, secret);
  }
  const key = secret;
  return (sessionId: string): string => createHmac('sha256', key).update(sessionId).digest('hex');
}

export function setAdminSecurityHeaders(res: Response, correlationId: string): void {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; frame-ancestors 'none'");
  res.setHeader('X-Correlation-Id', correlationId);
}

function parseAdminMediaType(header: string | string[] | undefined): string | null {
  if (header === undefined) return null;
  if (Array.isArray(header)) return '';
  return header.split(';', 1)[0]?.trim().toLowerCase() ?? '';
}

function parseAdminStrictOrigin(raw: string): string | null {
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

function expectedAdminOrigins(req: Request, issuerUrl: URL): Set<string> {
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

export function verifyAdminMutationCsrf(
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
    const parsed = parseAdminStrictOrigin(originHeader);
    if (!parsed || !expectedAdminOrigins(req, issuerUrl).has(parsed)) {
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

export async function readAdminBoundedJsonBody(
  req: Request,
  correlationId: string,
  opts: { allowEmpty?: boolean } = {},
): Promise<{ ok: true; body: Record<string, unknown>; rawBytes: Buffer } | { ok: false; problem: ProblemDetails }> {
  const mediaType = parseAdminMediaType(req.headers['content-type']);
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

  if (req.body !== undefined && typeof req.body === 'object' && req.body !== null && !Array.isArray(req.body) && !Buffer.isBuffer(req.body)) {
    const rawBytes = Buffer.from(JSON.stringify(req.body), 'utf8');
    if (rawBytes.length > MAX_BODY_BYTES) {
      return {
        ok: false,
        problem: buildProblemDetails({ code: 'PAYLOAD_TOO_LARGE', detail: 'Request body exceeds 64 KiB limit.', correlationId }),
      };
    }
    return { ok: true, body: req.body as Record<string, unknown>, rawBytes };
  }

  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > MAX_BODY_BYTES) {
        return {
          ok: false,
          problem: buildProblemDetails({ code: 'PAYLOAD_TOO_LARGE', detail: 'Request body exceeds 64 KiB limit.', correlationId }),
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
  if (rawBytes.length === 0) {
    if (opts.allowEmpty) return { ok: true, body: {}, rawBytes };
    return {
      ok: false,
      problem: buildProblemDetails({ code: 'INVALID_JSON', detail: 'Request body must be a JSON object.', correlationId }),
    };
  }

  if (mediaType !== 'application/json') {
    return {
      ok: false,
      problem: buildProblemDetails({ code: 'UNSUPPORTED_MEDIA_TYPE', detail: 'Content-Type must be application/json.', correlationId }),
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
    return {
      ok: false,
      problem: buildProblemDetails({ code: 'INVALID_JSON', detail: 'Request body is not valid JSON.', correlationId }),
    };
  }
}
