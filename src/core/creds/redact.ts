/**
 * creds/redact — pure validation, readiness computation, and secret scrubbing
 * for the generic credential vault surface.
 *
 * Pure module: no filesystem, process.env, or CLI imports so it obeys
 * check:core-world-reads and remains reusable by hosted backends.
 */

import { redactConnectionInfo } from '../audit/redact-connection-info.ts';
import { redactUrlsInText } from '../url-redact.ts';
import { CredentialError } from './errors.ts';
import type { CredentialKind, CredentialMeta } from './vault.ts';

/** Provider slug: 1..48 chars, starts with lowercase ASCII letter (allows single-char 'x'). */
export const PROVIDER_SLUG_RE = /^[a-z][a-z0-9_-]{0,47}$/;

/** The keys of the chat apps' own sign-ins (messages/collectors.ts): GBrain makes them, and the dashboard neither lists, shows nor changes them. */
export const CHAT_LOGIN_PROVIDER = 'chat-app-login';

/** Providers whose vault namespace is owned by a dedicated OAuth connect command, not `creds set`. */
export const OAUTH_MANAGED_PROVIDERS: Readonly<Record<string, string>> = {
  google: 'gbrain google connect',
  'onepassword-sync': 'gbrain creds 1password connect',
  [CHAT_LOGIN_PROVIDER]: 'GBrain’s chat apps',
};

/** POSIX environment variable name for --from-env <VAR> (blocks raw secrets passed as var names). */
export const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const SECRET_SHAPES: readonly RegExp[] = [
  /\bops_[A-Za-z0-9_+/=-]{8,}/g,
  /AGE-SECRET-KEY-[A-Z0-9-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bAIza[A-Za-z0-9_-]{12,}\b/g,
  /\bya29\.[A-Za-z0-9._-]{8,}/g,
  /\b1\/\/[A-Za-z0-9._-]{8,}/g,
  /\bGOCSPX-[A-Za-z0-9._-]{6,}/g,
  /(Authorization:\s*Bearer\s+|\bBearer\s+)[^\s'",;}{\]]+/gi,
  /(\bCookie:\s*)[^\r\n]+/gi,
  /("(?:token|access_token|refresh_token|client_secret|api_key|secret|password|cookie|secret_access_key|access_key_id)"\s*:\s*")([^"]*)(")/gi,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /(AWS4-HMAC-SHA256\s+[^\r\n]*?Credential=)([^,\s'"]+)()/gi,
  /(AWS4-HMAC-SHA256\s+[^\r\n]*?Signature=)([0-9a-fA-F]{16,})()/gi,
  /(\b(?:X-Amz-Security-Token|X-Amz-Signature|X-Amz-Credential|AWSAccessKeyId)[=:]\s*)([^&\s'",;}{\]<>]+)()/gi,
  /(<(?:AWSAccessKeyId|StringToSign|SignatureProvided)>)([\s\S]*?)(<\/(?:AWSAccessKeyId|StringToSign|SignatureProvided)>)/gi,
];

export type CredentialReadiness = 'ready' | 'expired' | 'missing';

export interface CredentialStatusEntry {
  id: string;
  provider: string;
  account: string;
  kind: CredentialKind | null;
  scopes: string[];
  grant_generation: number;
  mutating: boolean;
  offline_capable: boolean;
  readiness: CredentialReadiness;
  expiry?: string;
}

/** Validate a single-line non-empty secret value; fails closed with creds_secret_empty. */
export function validateSecretValue(raw: string, source: 'env' | 'stdin', label: string): string {
  const normalized = source === 'stdin' ? raw.replace(/\r?\n$/, '') : raw;
  if (normalized.trim().length === 0) {
    throw new CredentialError('creds_secret_empty', ` (${label} is empty or whitespace-only)`);
  }
  if (/[\r\n]/.test(normalized)) {
    throw new CredentialError('creds_secret_empty', ` (${label} contains multiple lines)`);
  }
  if (CONTROL_CHAR_RE.test(normalized)) {
    throw new CredentialError('creds_secret_empty', ` (${label} contains control characters)`);
  }
  return normalized;
}

/**
 * Scrub every known secret needle (raw, JSON-escaped, URL-encoded) plus URL
 * credentials and common token shapes from text before emitting or logging.
 */
export function redactCredentialText(text: string, secrets: readonly string[]): string {
  let out = text;
  const variants = new Set<string>();
  for (const s of secrets) {
    if (!s || s.trim().length === 0) continue;
    variants.add(s);
    const jsonEscaped = JSON.stringify(s).slice(1, -1);
    if (jsonEscaped) variants.add(jsonEscaped);
    try {
      const urlEncoded = encodeURIComponent(s);
      if (urlEncoded) variants.add(urlEncoded);
    } catch {
      // Surrogate edge case: raw & json-escaped forms remain covered.
    }
    if (s.length >= 8) {
      const b64 = Buffer.from(s, 'utf8').toString('base64');
      if (b64.length >= 8) {
        variants.add(b64);
        variants.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
      }
    }
  }
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  for (const needle of ordered) {
    if (needle.length > 0 && out.includes(needle)) {
      out = out.split(needle).join('[REDACTED]');
    }
  }
  out = redactConnectionInfo(redactUrlsInText(out));
  for (const re of SECRET_SHAPES) {
    out = out.replace(re, (...args) => {
      if (args.length >= 6 && typeof args[3] === 'string' && typeof args[1] === 'string') {
        return `${args[1]}[REDACTED]${args[3]}`;
      }
      if (args.length >= 4 && typeof args[1] === 'string' && (args[0].toLowerCase().includes('bearer') || args[0].toLowerCase().startsWith('cookie:'))) {
        return `${args[1]}[REDACTED]`;
      }
      return '[REDACTED]';
    });
  }
  return out;
}

/** Render a scrubbed, cycle-safe diagnostic trace for unexpected creds errors. */
export function formatRedactedErrorTrace(
  err: unknown,
  context: { command: string; at: string },
  secrets: readonly string[],
): string {
  const lines: string[] = [
    `gbrain creds internal error trace`,
    `at: ${context.at}`,
    `command: ${context.command}`,
  ];
  const seen = new Set<unknown>();
  let cur: unknown = err;
  let depth = 0;
  while (cur !== undefined && cur !== null && depth < 8 && !seen.has(cur)) {
    seen.add(cur);
    const prefix = depth === 0 ? 'error' : `cause[${depth}]`;
    if (cur instanceof Error) {
      const code = (cur as { code?: unknown }).code;
      lines.push(`${prefix}: ${cur.name}${typeof code === 'string' ? ` [${code}]` : ''}: ${cur.message}`);
      if (cur.stack) lines.push(cur.stack);
      cur = (cur as { cause?: unknown }).cause;
    } else {
      lines.push(`${prefix}: ${String(cur)}`);
      break;
    }
    depth++;
  }
  return redactCredentialText(lines.join('\n'), secrets) + '\n';
}

export function splitCredentialId(id: string): { provider: string; account: string } {
  const idx = id.indexOf(':');
  if (idx <= 0) return { provider: id, account: '' };
  return { provider: id.slice(0, idx), account: id.slice(idx + 1) };
}

/**
 * Derive authoritative local readiness for one vault entry:
 * - No expiry or future expiry -> 'ready'
 * - Non-parseable/blank explicit expiry -> 'expired' (fail closed)
 * - Past expiry on a refreshable OAuth2 grant -> 'ready' (access token refreshes on demand)
 * - Past expiry on api_key, bearer, or non-refreshable OAuth2 -> 'expired'
 */
export function computeCredentialReadiness(meta: CredentialMeta, nowMs: number): 'ready' | 'expired' {
  if (meta.expiry !== undefined) {
    const expMs = Date.parse(meta.expiry);
    if (!Number.isFinite(expMs)) return 'expired';
    if (expMs <= nowMs) {
      if (meta.kind === 'oauth2' && meta.refreshable === true) return 'ready';
      return 'expired';
    }
  }
  return 'ready';
}

export function statusEntryFromMeta(meta: CredentialMeta, nowMs: number): CredentialStatusEntry {
  const parsed = splitCredentialId(meta.id);
  return {
    id: meta.id,
    provider: meta.provider,
    account: meta.account ?? parsed.account,
    kind: meta.kind,
    scopes: meta.scopes ? [...meta.scopes] : [],
    grant_generation: meta.grant_generation ?? 0,
    mutating: meta.mutating ?? false,
    offline_capable: meta.offline_capable ?? false,
    readiness: computeCredentialReadiness(meta, nowMs),
    ...(meta.expiry !== undefined ? { expiry: meta.expiry } : {}),
  };
}

export function missingStatusEntry(id: string): CredentialStatusEntry {
  const parsed = splitCredentialId(id);
  return {
    id,
    provider: parsed.provider,
    account: parsed.account,
    kind: null,
    scopes: [],
    grant_generation: 0,
    mutating: false,
    offline_capable: false,
    readiness: 'missing',
  };
}

/** Build the sorted, secret-free credentials status map (with missing rows for absent --ids). */
export function buildCredentialStatusRecord(
  metas: readonly CredentialMeta[],
  opts: { ids?: readonly string[]; nowMs: number },
): Record<string, CredentialStatusEntry> {
  const rows: Array<[string, CredentialStatusEntry]> = [];
  if (opts.ids) {
    const byId = new Map<string, CredentialMeta>();
    for (const m of metas) byId.set(m.id, m);
    const uniqueIds = [...new Set(opts.ids)];
    for (const id of uniqueIds) {
      const hit = byId.get(id);
      rows.push([id, hit ? statusEntryFromMeta(hit, opts.nowMs) : missingStatusEntry(id)]);
    }
  } else {
    for (const m of metas) {
      rows.push([m.id, statusEntryFromMeta(m, opts.nowMs)]);
    }
  }
  rows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(rows);
}
