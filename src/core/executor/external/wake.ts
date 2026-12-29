/**
 * Optional signed wake push to the external executor.
 *
 * When `executor.wake_url` and `executor.wake_secret_ref` are set, a new
 * outbox event triggers `POST <wake_url>` with body `{ brain_id, cursor_hint }`
 * and headers `X-Gbrain-Timestamp` (epoch seconds), `X-Gbrain-Nonce` (random
 * hex) and `X-Gbrain-Signature` (hex HMAC-SHA256 over `ts.nonce.body` under the
 * shared secret). The receiver rejects a timestamp more than 300 s off and a
 * nonce it has seen. A wake push carries no work: it only tells the executor to
 * poll `list_events` now. It is best effort and rate-limited (one push per
 * WAKE_MIN_INTERVAL_MS per process); a failed push is dropped, never retried,
 * because the executor's poll is the backstop.
 *
 * The secret never sits in the database: `executor.wake_secret_ref` names
 * where to read it, `env:<VAR>` or `file:<absolute path>` (a mounted secret).
 */
import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { BrainEngine } from '../../engine.ts';

export const WAKE_URL_KEY = 'executor.wake_url';
export const WAKE_SECRET_REF_KEY = 'executor.wake_secret_ref';
export const WAKE_BRAIN_ID_KEY = 'executor.brain_id';
export const WAKE_MIN_INTERVAL_MS = 2_000;
const WAKE_TIMEOUT_MS = 5_000;

export class WakeConfigError extends Error {
  constructor(message: string) { super(message); this.name = 'WakeConfigError'; }
}

/** Resolves `env:<VAR>` or `file:<absolute path>`; anything else is refused (no inline secrets). */
export function resolveSecretRef(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  const m = /^(env|file):(.+)$/.exec(ref.trim());
  if (!m) throw new WakeConfigError('executor.wake_secret_ref must be env:<VAR> or file:<absolute path>; an inline secret is refused');
  const [, kind, target] = m;
  let value: string | undefined;
  if (kind === 'env') {
    if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(target)) throw new WakeConfigError('env secret ref must name an UPPER_SNAKE variable');
    value = env[target];
  } else {
    if (!isAbsolute(target)) throw new WakeConfigError('file secret ref must be an absolute path');
    value = readFileSync(target, 'utf8');
  }
  const secret = (value ?? '').trim();
  if (secret.length < 32) throw new WakeConfigError('the wake secret is missing or shorter than 32 characters');
  return secret;
}

/** `ts.nonce.body`, HMAC-SHA256, hex. */
export function signWake(secret: string, ts: string, nonce: string, body: string): string {
  return createHmac('sha256', secret).update(`${ts}.${nonce}.${body}`).digest('hex');
}

export interface WakeRequest { url: string; headers: Record<string, string>; body: string }

export function buildWakeRequest(opts: { url: string; secret: string; brainId: string; cursorHint: string; nowMs?: number; nonce?: string }): WakeRequest {
  const body = JSON.stringify({ brain_id: opts.brainId, cursor_hint: opts.cursorHint });
  const ts = String(Math.floor((opts.nowMs ?? Date.now()) / 1000));
  const nonce = opts.nonce ?? randomBytes(16).toString('hex');
  return {
    url: opts.url,
    body,
    headers: {
      'content-type': 'application/json',
      'X-Gbrain-Timestamp': ts,
      'X-Gbrain-Nonce': nonce,
      'X-Gbrain-Signature': signWake(opts.secret, ts, nonce, body),
    },
  };
}

/** A wake URL must be https (http only to loopback, for local testing). */
export function validateWakeUrl(raw: string): string {
  let u: URL;
  try { u = new URL(raw); } catch { throw new WakeConfigError('executor.wake_url is not a URL'); }
  const loopback = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new WakeConfigError('executor.wake_url must use https');
  if (u.username || u.password) throw new WakeConfigError('executor.wake_url must not carry credentials');
  return u.toString();
}

let lastWakeMs = 0;
export function _resetWakeClockForTests(): void { lastWakeMs = 0; }

export type WakeFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number }>;

/**
 * Sends one wake push if configured and not rate-limited. Never throws; the
 * outcome is returned for tests and doctor.
 */
export async function maybeSendWake(engine: Pick<BrainEngine, 'getConfig'>, cursorHint: string,
  deps: { fetch?: WakeFetch; nowMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<'sent' | 'not_configured' | 'rate_limited' | 'failed'> {
  const now = deps.nowMs ?? Date.now();
  try {
    const [url, ref, brainId] = await Promise.all([engine.getConfig(WAKE_URL_KEY), engine.getConfig(WAKE_SECRET_REF_KEY), engine.getConfig(WAKE_BRAIN_ID_KEY)]);
    if (!url || !ref) return 'not_configured';
    if (now - lastWakeMs < WAKE_MIN_INTERVAL_MS) return 'rate_limited';
    lastWakeMs = now;
    const req = buildWakeRequest({ url: validateWakeUrl(url), secret: resolveSecretRef(ref, deps.env), brainId: brainId ?? 'host', cursorHint, nowMs: now });
    const doFetch: WakeFetch = deps.fetch ?? ((u, init) => fetch(u, init));
    const res = await doFetch(req.url, { method: 'POST', headers: req.headers, body: req.body, signal: AbortSignal.timeout(WAKE_TIMEOUT_MS) });
    return res.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}
