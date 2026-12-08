/**
 * Fail-closed secret and host-path masking for the relay surface.
 *
 * Everything that crosses the relay boundary, in either direction, is walked
 * here. A finding never produces a redacted copy: the whole value is refused
 * with one constant reason, so no part of a secret (or a preview of it) can
 * reach a kid device, the parent's triage card, or a log line.
 */
import { homedir } from 'node:os';
import { scanText } from '../core/secret-scan.ts';
import { stripUrlSecrets } from '../core/url-redact.ts';

export type RelaySanitizeResult = { ok: true } | { ok: false; reason: string };

export interface RelaySanitizeOpts {
  extraNeedles?: string[];
  env?: Record<string, string | undefined>;
}

const BLOCKED: RelaySanitizeResult = Object.freeze({ ok: false, reason: 'secret_or_path_blocked' });
const SECRET_ENV_NAME_RE = /KEY|TOKEN|SECRET|PASS|CRED|DSN|URL|COOKIE/i;
const NEEDLE_MIN_CHARS = 8;
const MAX_WALK_NODES = 20000;

function needleForms(value: string): string[] {
  const forms = [value, encodeURIComponent(value)];
  const bytes = Buffer.from(value, 'utf8');
  forms.push(bytes.toString('base64'), bytes.toString('base64').replace(/=+$/, ''), bytes.toString('base64url'));
  return forms;
}

/**
 * Collect secret values to look for verbatim: every env var whose name looks
 * credential-bearing (8+ characters long), plus caller-supplied extras, each
 * in raw, base64 (padded, unpadded, url-safe), and percent-encoded form.
 */
export function buildEnvSecretNeedles(env: Record<string, string | undefined> = process.env, extra: string[] = []): string[] {
  const needles = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== 'string' || value.length < NEEDLE_MIN_CHARS) return;
    for (const form of needleForms(value)) if (form.length >= NEEDLE_MIN_CHARS) needles.add(form);
  };
  for (const [name, value] of Object.entries(env)) if (SECRET_ENV_NAME_RE.test(name)) add(value);
  for (const value of extra) add(value);
  return [...needles];
}

const STRIP_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Cn}\p{Zl}\p{Zp}\uFE00-\uFE0F]/gu;

/**
 * Reduce untrusted text to inert plain text: NFKC, whitespace runs to one
 * space, then control, format, bidi, private-use, surrogate, unassigned,
 * line/paragraph-separator and variation-selector characters removed, trimmed
 * and cut to `maxCodePoints` whole code points.
 */
export function sanitizePlainText(input: string, maxCodePoints: number): string {
  if (typeof input !== 'string' || !(maxCodePoints > 0)) return '';
  const cleaned = input
    .normalize('NFKC')
    .replace(/[\s\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(STRIP_RE, '')
    .replace(/ {2,}/g, ' ')
    .trim();
  return [...cleaned].slice(0, Math.floor(maxCodePoints)).join('').trim();
}

// Strictly shaped identifiers that cannot carry a credential or a URL: YouTube
// channel and video ids, hex op/result/digest ids, and ISO dates.
const EXEMPT_ID_RES = [
  /^UC[A-Za-z0-9_-]{22}$/,
  /^[A-Za-z0-9_-]{11}$/,
  /^[0-9a-f]{32}$/,
  /^[0-9a-f]{64}$/,
  /^\d{4}-\d{2}-\d{2}$/,
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/,
];

const HOST_PATH_RE = /(?:^|[\s"'(=:])\/(?:home|Users|data|root|var|workspace)\//i;
const WINDOWS_PATH_RE = /(?:^|[\s"'(=])[A-Za-z]:\\(?:Users|Documents and Settings)\\/;
const RELAY_BEARER_RE = /gbrain_rl_[0-9a-f]{16}/i;
const LABELED_ASSIGNMENT_RE =
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|private[_-]?key|client[_-]?secret|bearer)\s*[:=]\s*["']?[A-Za-z0-9+/=_-]{16,}/i;
const MIN_HOST_DIR_CHARS = 4;

function hostDirs(): string[] {
  const dirs: string[] = [];
  for (const read of [homedir, () => process.cwd()]) {
    try {
      const dir = read();
      if (typeof dir === 'string' && dir.length >= MIN_HOST_DIR_CHARS) dirs.push(dir);
    } catch {
      // An unreadable cwd or home leaves the fixed path patterns in force.
    }
  }
  return dirs;
}

function stringBlocked(text: string, needles: readonly string[], dirs: readonly string[]): boolean {
  if (text.length === 0) return false;
  for (const needle of needles) if (text.includes(needle)) return true;
  for (const dir of dirs) if (text.includes(dir)) return true;
  if (
    HOST_PATH_RE.test(text) ||
    WINDOWS_PATH_RE.test(text) ||
    RELAY_BEARER_RE.test(text) ||
    LABELED_ASSIGNMENT_RE.test(text)
  ) {
    return true;
  }
  if (EXEMPT_ID_RES.some((re) => re.test(text))) return false;
  if (stripUrlSecrets(text) !== text) return true;
  return scanText(text, { highEntropy: true, labeledCredentials: true }).length > 0;
}

/**
 * Walk `value` (iteratively; no recursion) and refuse it when any object key
 * or string leaf carries a credential, a credential-bearing URL, a configured
 * secret in raw/base64/percent-encoded form, a relay bearer token, or a host
 * filesystem path. Any finding, an oversized value, or a thrown error returns
 * the same `{ ok: false, reason: 'secret_or_path_blocked' }`. A cyclic value
 * runs into the node cap and is refused the same way.
 */
export function relaySanitize(value: unknown, direction: 'inbound' | 'outbound', opts: RelaySanitizeOpts = {}): RelaySanitizeResult {
  try {
    if (direction !== 'inbound' && direction !== 'outbound') return BLOCKED;
    const needles = buildEnvSecretNeedles(opts.env ?? process.env, opts.extraNeedles ?? []);
    const dirs = hostDirs();
    const stack: unknown[] = [value];
    let visited = 0;
    while (stack.length > 0) {
      const node = stack.pop();
      if (++visited > MAX_WALK_NODES) return BLOCKED;
      if (typeof node === 'string') {
        if (stringBlocked(node, needles, dirs)) return BLOCKED;
      } else if (node !== null && typeof node === 'object') {
        if (Array.isArray(node)) {
          for (const item of node) stack.push(item);
        } else {
          for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
            if (stringBlocked(key, needles, dirs)) return BLOCKED;
            stack.push(child);
          }
        }
      } else if (typeof node === 'function' || typeof node === 'symbol' || typeof node === 'bigint') {
        return BLOCKED;
      }
    }
    return { ok: true };
  } catch {
    return BLOCKED;
  }
}
