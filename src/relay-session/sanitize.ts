/**
 * Sanitizer, env-needle collector, workspace path hygiene, and 16 KiB streaming
 * hold-back buffer for GBrain Agent Relay v2.
 *
 * It blocks what belongs to the relay's host: GBrain's own tokens and webhook
 * secrets, the keys and logins in GBrain's own files, the values of its secret
 * environment variables, and its credential paths. Text that only looks like somebody's key passes, unless the caller
 * sets `blockLikelyKeys` (the text goes to another agent or a git remote).
 *
 * Uses ONLY allowlisted engine-free helpers (src/core/secret-scan.ts,
 * src/core/url-redact.ts and src/core/creds/vault-seal.ts). Zero imports from src/relay/.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, normalize, posix, resolve, sep } from 'node:path';
import { openHere, parseSealedVault } from '../core/creds/vault-seal.ts';
import { scanText, scanTextSpans } from '../core/secret-scan.ts';
import { stripUrlSecrets } from '../core/url-redact.ts';
import { resolveGbrainHomeForRelayV2 } from './paths.ts';

export const RELAY_V2_STREAM_HOLD_BACK_BYTES = 16 * 1024;
export const RELAY_V2_STREAM_DEFAULT_IDLE_STALL_MS = 2_000;
export const RELAY_V2_STREAM_MAX_PENDING_BYTES = 512 * 1024;
export const RELAY_V2_STREAM_STALL_NOTICE = '[stream_tail_pending_scan]' as const;

export type RelayV2SanitizeResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; reason: 'secret_blocked' };

export interface RelayV2SanitizeOpts {
  env?: Record<string, string | undefined>;
  extraNeedles?: readonly string[];
  allowedWorkspaceRoots?: readonly string[];
  gbrainHome?: string;
  homeDir?: string;
  detectOnly?: boolean;
  /** Also block text that is shaped like a key, token, cookie or password. Default false. */
  blockLikelyKeys?: boolean;
}

const BLOCKED = Object.freeze({ ok: false as const, reason: 'secret_blocked' as const });

const NEEDLE_MIN_CHARS = 8;
const MAX_WALK_NODES = 20_000;

/**
 * Anchored on token boundaries so benign names like KEYBOARD_LAYOUT or
 * AUTHOR_NAME are ignored while real secret env vars match.
 */
const SECRET_ENV_NAME_RE =
  /(?:^|_)(?:APIKEY|KEY|TOKEN|SECRET|PASS(?:WORD)?|CRED(?:ENTIAL)?|COOKIE|AUTH|PAT|CONNECTION_STRING)(?:$|_)|^(?:PGPASSWORD|MYSQL_PWD)$/i;
const FILE_POINTER_ENV_RE = /(?:^|_)(?:PATH|FILE|DIR|BIN)$/i;
const URL_ENV_NAME_RE = /(?:^|_)(?:URL|DSN|URI|ENDPOINT)$/i;
const SECRET_PATH_URL_ENV_RE = /(?:^|_)(?:WEBHOOK|SECRET|TOKEN|PRIVATE)(?:$|_)/i;

/** GBrain's own tokens: relay v1, v2 and Level 1, server access, refresh and client secrets (including short/partial 16+ hex tokens), and Standard Webhooks secrets. */
const ISSUED_TOKEN_RE = /gbrain_(?:(?:rl|rs|l1|at|rt|cs|code)_[0-9a-f]{16,}|[0-9a-f]{64})/i;
/** An Ed25519 or X25519 private key in PKCS#8, the format GBrain gives out for relay grants, peers and devices: a fixed 16-byte header, then the 32 key bytes. */
const ISSUED_PRIVATE_KEY_RE = /MC4CAQAwBQYDK2V[uw]BCIEI[A-Za-z0-9+/]{43}/;
const WEBHOOK_SECRET_RE = /whsec_[A-Za-z0-9+/=_-]{20,}/;

/**
 * Compute the overlap window (in bytes) required to catch any configured
 * environment/extra needle or forbidden host path across chunk/delta boundaries.
 */
export function computeRelayV2ScanOverlapBytes(opts: RelayV2SanitizeOpts = {}): number {
  const env = opts.env ?? process.env;
  const needles = [...buildEnvSecretNeedles(env, opts.extraNeedles ?? []), ...hostFileNeedles(env, opts.gbrainHome)];
  const forbiddenDirs = buildForbiddenDirNeedles(env, opts.gbrainHome, opts.homeDir);
  let maxNeedleBytes = 0;
  for (const n of needles) {
    maxNeedleBytes = Math.max(maxNeedleBytes, Buffer.byteLength(n, 'utf8'));
  }
  for (const d of forbiddenDirs) {
    maxNeedleBytes = Math.max(maxNeedleBytes, Buffer.byteLength(d, 'utf8'));
  }
  return Math.max(
    RELAY_V2_STREAM_HOLD_BACK_BYTES,
    maxNeedleBytes + 64,
  );
}

/**
 * Bounded 3-segment base64url JWT candidate matcher (linear-time, handles up to
 * 16 KiB claim payloads AND whitespace-prefixed JSON payloads like '  {"sub":...}').
 */
const LONG_JWT_CANDIDATE_RE =
  /(?:^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{8,4096})\.([A-Za-z0-9_-]{8,16384})\.([A-Za-z0-9_-]{16,4096})(?![A-Za-z0-9_-])/g;

/** Credential-bearing URL userinfo (`scheme://user:pass@host`) or secret query parameters (linear-time). */
const URL_USERINFO_CRED_RE =
  /\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/"'<>:@]{1,128}:[^\s/"'<>@]{1,256}@[^\s/"'<>]+/i;
const URL_QUERY_SECRET_RE =
  /[?&](?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|token|secret|password|passwd|sig|signature|client[_-]?secret)=[^&#\s"']{8,}/i;

/** Forbidden credential/system paths outside any allowed workspace root. */
const FORBIDDEN_PATH_RES: readonly RegExp[] = [
  /(?:^|[^A-Za-z0-9_.-])\.ssh(?:[/\\]|$)/i,
  /(?:^|[^A-Za-z0-9_.-])\.aws(?:[/\\]|$)/i,
  /(?:^|[^A-Za-z0-9_.-])\.gnupg(?:[/\\]|$)/i,
  /(?:^|[^A-Za-z0-9_.-])\.gbrain[/\\]relay(?:[/\\]|$)/i,
  /(?:^|[^A-Za-z0-9_.-])\/etc\/(?:shadow|gshadow|master\.passwd)(?:$|[^A-Za-z0-9_.-])/i,
  /(?:^|[^A-Za-z0-9_.-])\/proc\/(?:self|\d+)\/environ(?:$|[^A-Za-z0-9_.-])/i,
  /(?:^|[^A-Za-z0-9_.-])\/run\/secrets(?:[/\\]|$|[^A-Za-z0-9_.-])/i,
];

const SENSITIVE_QUERY_KEY_RE = /(?:key|token|secret|pass|auth|sig|cred|cookie)/i;

function needleForms(value: string): string[] {
  const forms = [value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)];
  const bytes = Buffer.from(value, 'utf8');
  const b64 = bytes.toString('base64');
  forms.push(b64, b64.replace(/=+$/, ''), bytes.toString('base64url'));
  return forms;
}

function addNeedleValue(needles: Set<string>, raw: unknown): void {
  if (typeof raw !== 'string' || raw.length < NEEDLE_MIN_CHARS) return;
  for (const form of needleForms(raw)) {
    if (form.length >= NEEDLE_MIN_CHARS) needles.add(form);
  }
  if (raw.includes('PRIVATE KEY-----')) {
    for (const line of raw.split(/\r?\n/)) {
      if (/^[A-Za-z0-9+/=]{16,}$/.test(line)) needles.add(line);
    }
  }
}

function extractUrlSecretComponents(rawUrl: string): string[] {
  if (stripUrlSecrets(rawUrl) === rawUrl) return [];
  const extracted: string[] = [];
  try {
    const parsed = new URL(rawUrl);
    if (parsed.password) {
      extracted.push(parsed.password);
      try {
        extracted.push(decodeURIComponent(parsed.password));
      } catch {
        // keep raw password
      }
    } else if (parsed.username && parsed.username.length >= 16) {
      extracted.push(parsed.username);
    }
    for (const [k, v] of parsed.searchParams.entries()) {
      if (v.length >= NEEDLE_MIN_CHARS && (SENSITIVE_QUERY_KEY_RE.test(k) || (v.length >= 16 && /\d/.test(v) && !v.includes('/')))) {
        extracted.push(v);
      }
    }
    if (parsed.hash && parsed.hash.length > NEEDLE_MIN_CHARS) {
      const frag = parsed.hash.slice(1);
      if (SENSITIVE_QUERY_KEY_RE.test(frag) || frag.length >= 16) {
        extracted.push(frag);
      }
    }
  } catch {
    const m = rawUrl.match(/^[a-z][a-z0-9+.-]*:\/\/([^/\s@]+)@/i);
    if (m?.[1]) {
      const colonIdx = m[1].indexOf(':');
      const secretPart = colonIdx >= 0 ? m[1].slice(colonIdx + 1) : m[1];
      if (secretPart.length >= NEEDLE_MIN_CHARS) extracted.push(secretPart);
    }
  }
  return extracted;
}

/**
 * Safe env-secret needle collector:
 *  - Anchors secret env names on token boundaries.
 *  - Excludes *_PATH / *_FILE / *_DIR / *_BIN file-pointer variables.
 *  - Inspects *_URL / *_DSN ONLY when stripUrlSecrets(val) !== val and indexes
 *    ONLY the embedded userinfo/query secret component (never bare origins).
 */
export function buildEnvSecretNeedles(
  env: Record<string, string | undefined> = process.env,
  extra: readonly string[] = [],
): string[] {
  const needles = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string' || value.length < NEEDLE_MIN_CHARS) continue;
    if (FILE_POINTER_ENV_RE.test(name)) continue;
    if (URL_ENV_NAME_RE.test(name)) {
      for (const secretPart of extractUrlSecretComponents(value)) {
        addNeedleValue(needles, secretPart);
      }
      if (SECRET_PATH_URL_ENV_RE.test(name)) {
        try {
          const parsed = new URL(value);
          for (const seg of parsed.pathname.split('/')) {
            if (seg.length >= 16 && /[A-Za-z]/.test(seg) && /[0-9_-]/.test(seg)) {
              addNeedleValue(needles, seg);
            }
          }
        } catch { // silent-read-ok: non-URL value handled by userinfo regex fallback above
        }
      }
      continue;
    }
    if (SECRET_ENV_NAME_RE.test(name)) {
      addNeedleValue(needles, value);
    }
  }
  for (const value of extra) {
    addNeedleValue(needles, value);
  }
  return [...needles];
}

/** Where GBrain keeps its own settings, logins and keys, under its home directory. */
const HOST_FILE_DIRS = ['', 'connectors', 'persistence', 'relay', 'remote-tokens', 'run', 'secret-store/keys', 'serve'] as const;
const HOST_SETTINGS_FILE_RE = /(?:^\.?env|\.json)$/;
const HOST_KEY_FILE_RE = /(?:^|[._-])(?:key|pem|secret|token)$/;
const HOST_FILE_MAX_BYTES = 1024 * 1024;
const HOST_VALUE_MAX_CHARS = 4096;
const HOST_FILE_RECHECK_MS = 2_000;
const hostFileCache = new Map<string, { checkedAt: number; stamp: string; needles: string[] }>();

/** The keys and logins in one of GBrain's own files: a value counts when its name says so, or when it is shaped like a key. */
function hostFileSecrets(name: string, text: string): string[] {
  if (HOST_KEY_FILE_RE.test(name)) return [text.trim()];
  const out: string[] = [];
  const add = (key: string, value: string): void => {
    const envName = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
    const named = SECRET_ENV_NAME_RE.test(envName) && !FILE_POINTER_ENV_RE.test(envName);
    if (named || looksLikeKey(value) || looksLikeKey(`${JSON.stringify(key)}: ${JSON.stringify(value)}`)) out.push(value);
    if (value.includes('://')) out.push(...extractUrlSecretComponents(value));
    for (const span of scanTextSpans(value, { labeledCredentials: true, transcriptRules: true })) out.push(value.slice(span.start, span.end));
  };
  if (name.endsWith('.json')) {
    JSON.parse(text, (key, value) => {
      if (typeof value === 'string') add(key, value);
      return value;
    });
  } else {
    for (const line of text.split(/\r\n?|\n/)) {
      const m = /^\s*(?:export\s+)?(\w+)\s*=\s*(.*)$/.exec(line);
      if (!m) continue;
      const raw = m[2]!.trim();
      const single = /^'((?:[^']|'\\'')*)'/.exec(raw)?.[1]?.replaceAll(`'\\''`, "'");
      const double = /^"((?:[^"\\]|\\.)*)"/.exec(raw)?.[1]?.replace(/\\(["$`\\])/g, '$1');
      add(m[1]!, single ?? double ?? raw.replace(/\s+#.*$/, ''));
    }
  }
  // A short plain word ("postgres" as a local password) would block ordinary text.
  return out.filter((value) => !/^[a-z]{1,15}$/i.test(value));
}

/** The text of one of GBrain's own files. The saved keys can be encrypted; null while this computer's machine key doesn't open them. */
function readHostFile(file: string, name: string): string | null {
  const text = readFileSync(file, 'utf8');
  const sealed = name === 'credentials.json' ? parseSealedVault(text) : null;
  return sealed ? openHere(sealed)?.text ?? null : text;
}

/** The keys and logins in GBrain's own files on this machine, as needles; a changed file is read again within two seconds. */
function hostFileNeedles(env: Record<string, string | undefined>, gbrainHome?: string): readonly string[] {
  const base = gbrainHome ?? env.GBRAIN_HOME;
  const homes = base ? [base, join(base, '.gbrain')] : [join(env.HOME || homedir(), '.gbrain')];
  const cacheKey = JSON.stringify([homes, env.GBRAIN_MOUNTS_PATH]);
  const cached = hostFileCache.get(cacheKey);
  const now = Date.now();
  if (cached && now >= cached.checkedAt && now - cached.checkedAt < HOST_FILE_RECHECK_MS) return cached.needles;
  const files: string[] = env.GBRAIN_MOUNTS_PATH ? [env.GBRAIN_MOUNTS_PATH] : [];
  for (const dir of homes.flatMap((home) => HOST_FILE_DIRS.map((sub) => join(home, sub)))) {
    try {
      for (const name of readdirSync(dir)) {
        if (HOST_SETTINGS_FILE_RE.test(name) || HOST_KEY_FILE_RE.test(name)) files.push(join(dir, name));
      }
    } catch { // silent-read-ok: this installation has no such folder
    }
  }
  const readable: string[] = [];
  let stamp = '';
  for (const file of files) {
    try {
      const st = statSync(file);
      if (!st.isFile() || st.size > HOST_FILE_MAX_BYTES) continue;
      readable.push(file);
      stamp += `${file}:${st.mtimeMs}:${st.size}:${st.ino}\n`;
    } catch { // silent-read-ok: the file went away between the listing and this look
    }
  }
  if (cached?.stamp === stamp) {
    cached.checkedAt = now;
    return cached.needles;
  }
  const needles = new Set<string>();
  for (const file of readable) {
    try {
      const name = posix.basename(file.replace(/\\/g, '/')), text = readHostFile(file, name);
      if (text === null) stamp = ''; // the machine key can come back without a change to this file, so look again
      else for (const value of hostFileSecrets(name, text)) {
        addNeedleValue(needles, value.slice(0, HOST_VALUE_MAX_CHARS));
      }
    } catch { // silent-read-ok: an unreadable or broken settings file holds no login GBrain can use
    }
  }
  hostFileCache.set(cacheKey, { checkedAt: now, stamp, needles: [...needles] });
  return [...needles];
}

function buildForbiddenDirNeedles(
  env: Record<string, string | undefined>,
  gbrainHome?: string,
  homeDir?: string,
): string[] {
  const dirs = new Set<string>();
  const resolvedGbrainHome = gbrainHome ?? resolveGbrainHomeForRelayV2(env);
  if (resolvedGbrainHome && resolvedGbrainHome.length >= 2) {
    const relayDir = normalize(`${resolvedGbrainHome}/relay`).replace(/\\/g, '/');
    dirs.add(relayDir);
  }
  let resolvedHome = homeDir;
  if (!resolvedHome) {
    try {
      resolvedHome = homedir();
    } catch {
      resolvedHome = undefined;
    }
  }
  if (resolvedHome && resolvedHome.length >= 2) {
    const normHome = normalize(resolvedHome).replace(/\\/g, '/').replace(/\/+$/, '');
    dirs.add(`${normHome}/.gbrain/relay`);
    dirs.add(`${normHome}/.ssh`);
    dirs.add(`${normHome}/.aws`);
    dirs.add(`${normHome}/.gnupg`);
  }
  return [...dirs];
}

function normalizeWorkspaceRoots(roots: readonly string[] | undefined): string[] {
  if (!roots || roots.length === 0) return [];
  return [...new Set(roots.map((r) => resolve(r).replace(/\\/g, '/').replace(/\/+$/, '')))]
    .filter((r) => r.length >= 2)
    .sort((a, b) => b.length - a.length);
}

const WS_TOKEN_STOP = new Set([
  ' ', '\t', '\r', '\n', '\f', '\v',
  '"', "'", '`', '<', '>', '(', ')', '[', ']', '{', '}', ',', ':', ';',
]);

function decodeJwtJsonObject(b64url: string): Record<string, unknown> | null {
  try {
    const decoded = Buffer.from(b64url, 'base64url').toString('utf8').trimStart();
    if (!decoded.startsWith('{')) return null;
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch { // silent-read-ok: non-JSON base64url candidate is not a JWT
    return null;
  }
}

function containsLongJwt(text: string): boolean {
  if (!text.includes('.')) return false;
  LONG_JWT_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LONG_JWT_CANDIDATE_RE.exec(text)) !== null) {
    const hdrB64 = match[1]!;
    const payB64 = match[2]!;
    if (hdrB64.startsWith('eyJ') && payB64.startsWith('eyJ')) return true;
    const hdr = decodeJwtJsonObject(hdrB64);
    if (!hdr || (typeof hdr.alg !== 'string' && typeof hdr.typ !== 'string')) continue;
    const pay = decodeJwtJsonObject(payB64);
    if (pay) return true;
  }
  return false;
}

function rewriteAllowedWorkspacePrefixes(text: string, roots: readonly string[]): string {
  if (roots.length === 0) return text;
  let out = text;
  for (const root of roots) {
    const posixRoot = posix.normalize(root);
    const winRoot = root.replace(/\//g, '\\');
    for (const prefix of posixRoot === winRoot ? [posixRoot] : [posixRoot, winRoot]) {
      if (!out.includes(prefix)) continue;
      // Scan linearly with indexOf (zero dynamic RegExp / zero ReDoS) and
      // rewrite ONLY when the token's normalized path stays inside posixRoot.
      let rebuilt = '';
      let pos = 0;
      while (pos < out.length) {
        const hit = out.indexOf(prefix, pos);
        if (hit === -1) {
          rebuilt += out.slice(pos);
          break;
        }
        rebuilt += out.slice(pos, hit);
        let end = hit + prefix.length;
        while (end < out.length && !/\s/.test(out[end]!) && !WS_TOKEN_STOP.has(out[end]!)) end++;
        const token = out.slice(hit, end);
        const boundaryOk =
          token.length === prefix.length || token[prefix.length] === '/' || token[prefix.length] === '\\';
        if (boundaryOk) {
          const normToken = posix.normalize(token.replace(/\\/g, '/'));
          if (normToken === posixRoot || normToken.startsWith(`${posixRoot}/`)) {
            rebuilt += `<workspace>${token.slice(prefix.length)}`;
            pos = end;
            continue;
          }
        }
        rebuilt += token;
        pos = end;
      }
      out = rebuilt;
    }
  }
  return out;
}

const PATH_TOKEN_RE = /[^\s"'`<>()[\]{},;]+/g;

function matchesAnyForbiddenDir(candidate: string, forbiddenDirs: readonly string[]): boolean {
  for (const dir of forbiddenDirs) {
    let fromIdx = 0;
    while (fromIdx < candidate.length) {
      const idx = candidate.indexOf(dir, fromIdx);
      if (idx === -1) break;
      const next = candidate[idx + dir.length];
      if (next === undefined || next === '/' || /[\s"'`<>()[\]{},:;?#]/.test(next)) {
        return true;
      }
      fromIdx = idx + 1;
    }
  }
  return false;
}

function hasForbiddenPath(
  text: string,
  forbiddenDirs: readonly string[],
  normHome: string | undefined,
): boolean {
  const normText = text.replace(/\\/g, '/');
  if (matchesAnyForbiddenDir(normText, forbiddenDirs)) return true;
  for (const re of FORBIDDEN_PATH_RES) {
    if (re.test(text) || re.test(normText)) return true;
  }

  // Normalize path-like tokens (collapsing //, /./, /../ and expanding ~/) so
  // dot-segment or repeated-slash obfuscations cannot bypass forbidden paths.
  if (normText.includes('/')) {
    PATH_TOKEN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PATH_TOKEN_RE.exec(normText)) !== null) {
      let tok = m[0]!;
      if (!tok.includes('/')) continue;
      // Strip optional leading key= prefix (e.g. path=/etc/./shadow)
      const eqIdx = tok.indexOf('=');
      if (eqIdx > 0 && eqIdx < tok.indexOf('/')) {
        tok = tok.slice(eqIdx + 1);
      }
      if (tok.startsWith('file://')) {
        tok = tok.replace(/^file:\/{2,}/i, '/');
      }
      if (normHome && (tok === '~' || tok.startsWith('~/'))) {
        tok = `${normHome}${tok.slice(1)}`;
      }
      const collapsed = posix.normalize(tok);
      if (matchesAnyForbiddenDir(collapsed, forbiddenDirs)) return true;
      for (const re of FORBIDDEN_PATH_RES) {
        if (re.test(collapsed)) return true;
      }
    }
  }
  return false;
}

function looksLikeKey(text: string): boolean {
  if (containsLongJwt(text)) return true;
  if (text.includes('://') && text.includes('@') && URL_USERINFO_CRED_RE.test(text)) return true;
  if (text.includes('=') && URL_QUERY_SECRET_RE.test(text)) return true;
  return scanText(text, { highEntropy: true, labeledCredentials: true, transcriptRules: true }).length > 0;
}

function sanitizeLeafString(
  text: string,
  needles: readonly string[],
  forbiddenDirs: readonly string[],
  workspaceRoots: readonly string[],
  normHome: string | undefined,
  detectOnly = false,
  blockLikelyKeys = false,
): string | null {
  if (text.length === 0) return '';
  for (const needle of needles) {
    if (text.includes(needle)) return null;
  }
  if (ISSUED_TOKEN_RE.test(text)) return null;
  if (ISSUED_PRIVATE_KEY_RE.test(text)) return null;
  if (WEBHOOK_SECRET_RE.test(text)) return null;
  if (hasForbiddenPath(text, forbiddenDirs, normHome)) return null;
  if (blockLikelyKeys && looksLikeKey(text)) return null;

  if (detectOnly) return text;
  const rewritten = rewriteAllowedWorkspacePrefixes(text, workspaceRoots);
  if (rewritten !== text) {
    if (hasForbiddenPath(rewritten, forbiddenDirs, normHome)) return null;
    if (blockLikelyKeys && looksLikeKey(rewritten)) return null;
  }
  return rewritten;
}

/**
 * Walk a value iteratively and either return a workspace-path-rewritten clone
 * or fail closed with { ok: false, reason: 'secret_blocked' } (never leaking a
 * secret preview).
 */
export function relayV2Sanitize<T>(value: T, opts: RelayV2SanitizeOpts = {}): RelayV2SanitizeResult<T> {
  try {
    const env = opts.env ?? process.env;
    const needles = [...buildEnvSecretNeedles(env, opts.extraNeedles ?? []), ...hostFileNeedles(env, opts.gbrainHome)];
    const forbiddenDirs = buildForbiddenDirNeedles(env, opts.gbrainHome, opts.homeDir);
    const workspaceRoots = normalizeWorkspaceRoots(opts.allowedWorkspaceRoots);
    let rawHome = opts.homeDir;
    if (!rawHome) {
      try {
        rawHome = homedir();
      } catch { // silent-read-ok: homedir() unavailable in restricted env
        rawHome = undefined;
      }
    }
    const normHome = rawHome && rawHome.length >= 2
      ? normalize(rawHome).replace(/\\/g, '/').replace(/\/+$/, '')
      : undefined;

    if (typeof value === 'string') {
      const cleaned = sanitizeLeafString(value, needles, forbiddenDirs, workspaceRoots, normHome, opts.detectOnly === true, opts.blockLikelyKeys === true);
      return cleaned === null ? BLOCKED : { ok: true, value: cleaned as T };
    }
    if (value === null || typeof value === 'number' || typeof value === 'boolean' || value === undefined) {
      return { ok: true, value };
    }
    if (typeof value !== 'object') {
      return BLOCKED;
    }

    const seen = new WeakSet<object>();
    const rootOut: unknown = Array.isArray(value) ? [] : {};
    const stack: Array<{ src: object; dst: unknown }> = [{ src: value as object, dst: rootOut }];
    let visited = 0;

    while (stack.length > 0) {
      const frame = stack.pop()!;
      if (seen.has(frame.src)) return BLOCKED;
      seen.add(frame.src);
      if (++visited > MAX_WALK_NODES) return BLOCKED;

      if (Array.isArray(frame.src)) {
        const dstArr = frame.dst as unknown[];
        for (let i = 0; i < frame.src.length; i++) {
          if (++visited > MAX_WALK_NODES) return BLOCKED;
          const item = frame.src[i];
          if (typeof item === 'string') {
            const cleaned = sanitizeLeafString(item, needles, forbiddenDirs, workspaceRoots, normHome, opts.detectOnly === true, opts.blockLikelyKeys === true);
            if (cleaned === null) return BLOCKED;
            dstArr[i] = cleaned;
          } else if (item === null || typeof item === 'number' || typeof item === 'boolean' || item === undefined) {
            dstArr[i] = item;
          } else if (typeof item === 'object') {
            const childDst: unknown = Array.isArray(item) ? [] : {};
            dstArr[i] = childDst;
            stack.push({ src: item as object, dst: childDst });
          } else {
            return BLOCKED;
          }
        }
      } else {
        const dstObj = frame.dst as Record<string, unknown>;
        const setOwn = (key: string, val: unknown): boolean => {
          if (Object.prototype.hasOwnProperty.call(dstObj, key)) return false;
          Object.defineProperty(dstObj, key, {
            value: val,
            enumerable: true,
            writable: true,
            configurable: true,
          });
          return true;
        };
        for (const [k, child] of Object.entries(frame.src as Record<string, unknown>)) {
          if (++visited > MAX_WALK_NODES) return BLOCKED;
          const cleanedKey = sanitizeLeafString(k, needles, forbiddenDirs, workspaceRoots, normHome, opts.detectOnly === true, opts.blockLikelyKeys === true);
          if (cleanedKey === null) return BLOCKED;
          if (typeof child === 'string') {
            // Preserve structured key:value context so labeled-credential detection
            // catches e.g. {"password":"..."} or {"api_key":"..."} that would look
            // benign when key and value are scanned independently.
            if (
              opts.blockLikelyKeys === true &&
              scanText(`${JSON.stringify(k)}: ${JSON.stringify(child)}`, {
                highEntropy: false,
                labeledCredentials: true,
              }).length > 0
            ) {
              return BLOCKED;
            }
            const cleanedVal = sanitizeLeafString(child, needles, forbiddenDirs, workspaceRoots, normHome, opts.detectOnly === true, opts.blockLikelyKeys === true);
            if (cleanedVal === null) return BLOCKED;
            if (!setOwn(cleanedKey, cleanedVal)) return BLOCKED;
          } else if (child === null || typeof child === 'number' || typeof child === 'boolean' || child === undefined) {
            if (!setOwn(cleanedKey, child)) return BLOCKED;
          } else if (typeof child === 'object') {
            const childDst: unknown = Array.isArray(child) ? [] : {};
            if (!setOwn(cleanedKey, childDst)) return BLOCKED;
            stack.push({ src: child as object, dst: childDst });
          } else {
            return BLOCKED;
          }
        }
      }
    }

    return { ok: true, value: rootOut as T };
  } catch {
    return BLOCKED;
  }
}

export interface RelayV2StreamSanitizerOpts extends Omit<RelayV2SanitizeOpts, 'blockLikelyKeys'> {
  holdBackBytes?: number;
  idleStallMs?: number;
  maxPendingBytes?: number;
}

export interface RelayV2StreamPushResult {
  emit: string;
  redacted: boolean;
  pendingBytes: number;
}

export interface RelayV2StreamIdleResult {
  emit: '';
  notice: typeof RELAY_V2_STREAM_STALL_NOTICE | null;
}

export interface RelayV2StreamFinishResult {
  emit: string;
  redacted: boolean;
}

function findIndexLeavingTailBytes(text: string, minTailBytes: number): number {
  let tailBytes = 0;
  let cut = text.length;
  while (cut > 0 && tailBytes < minTailBytes) {
    cut--;
    const code = text.charCodeAt(cut);
    if (code >= 0xdc00 && code <= 0xdfff && cut > 0) {
      cut--;
      tailBytes += 4;
    } else if (code < 0x80) {
      tailBytes += 1;
    } else if (code < 0x800) {
      tailBytes += 2;
    } else {
      tailBytes += 3;
    }
  }
  return cut;
}

function findSafeHoldBackCut(pending: string, holdBackBytes: number): number {
  const totalBytes = Buffer.byteLength(pending, 'utf8');
  if (totalBytes <= holdBackBytes) return 0;

  const rawCut = findIndexLeavingTailBytes(pending, holdBackBytes);
  if (rawCut <= 0) return 0;

  let cut = rawCut;
  // Prefer snapping backward to a whitespace/newline boundary so we never split mid-token.
  while (cut > 0 && !/[\r\n\t ]/.test(pending[cut - 1]!)) {
    cut--;
  }
  // For long whitespace-free streams (e.g. minified JSON/bundles), fall back to a
  // token-safe structural delimiter once buffered bytes pass 2x holdBackBytes, or a
  // raw cut only once buffered bytes pass 4x holdBackBytes, while keeping at least
  // holdBackBytes (covering full needle spans) in the tail.
  if (cut <= 0 && totalBytes >= holdBackBytes * 2) {
    let delimCut = rawCut;
    while (delimCut > 0 && !/[,;{}\[\]()]/.test(pending[delimCut - 1]!)) {
      delimCut--;
    }
    if (delimCut > 0) {
      cut = delimCut;
    } else if (totalBytes >= holdBackBytes * 4) {
      cut = rawCut;
    }
  }
  if (cut <= 0) return 0;

  return cut;
}

/**
 * Streaming hold-back sanitizer for message.delta / tool.update chunks.
 *
 * Always retains at least the trailing 16 KiB undecidable suffix in memory,
 * snapping commits back to a whitespace boundary outside any open token. Idle
 * pauses (>= 2s) NEVER flush raw bytes — they emit only the inert
 * [stream_tail_pending_scan] notice. The held tail flushes ONLY on finish().
 */
export class RelayV2StreamSanitizer {
  private readonly holdBackBytes: number;
  private readonly idleStallMs: number;
  private readonly maxPendingBytes: number;
  private readonly fixedNeedles: readonly string[];
  private readonly hostNeedles: () => readonly string[];
  private readonly forbiddenDirs: readonly string[];
  private readonly workspaceRoots: readonly string[];
  private readonly normHome: string | undefined;

  private pending = '';
  private scannedCleanChars = 0;
  private redacted = false;
  private lastChunkAtMs: number | null = null;
  private stallNoticeEmitted = false;

  constructor(opts: RelayV2StreamSanitizerOpts = {}) {
    const env = opts.env ?? process.env;
    this.fixedNeedles = buildEnvSecretNeedles(env, opts.extraNeedles ?? []);
    this.hostNeedles = () => hostFileNeedles(env, opts.gbrainHome);
    this.forbiddenDirs = buildForbiddenDirNeedles(env, opts.gbrainHome, opts.homeDir);
    let maxNeedleBytes = 0;
    for (const n of this.needles) {
      maxNeedleBytes = Math.max(maxNeedleBytes, Buffer.byteLength(n, 'utf8'));
    }
    for (const d of this.forbiddenDirs) {
      maxNeedleBytes = Math.max(maxNeedleBytes, Buffer.byteLength(d, 'utf8'));
    }
    this.holdBackBytes = Math.max(
      opts.holdBackBytes ?? RELAY_V2_STREAM_HOLD_BACK_BYTES,
      RELAY_V2_STREAM_HOLD_BACK_BYTES,
      maxNeedleBytes + 64,
    );
    this.idleStallMs = Math.max(opts.idleStallMs ?? RELAY_V2_STREAM_DEFAULT_IDLE_STALL_MS, 100);
    this.maxPendingBytes = Math.max(
      opts.maxPendingBytes ?? RELAY_V2_STREAM_MAX_PENDING_BYTES,
      this.holdBackBytes * 2,
    );
    this.workspaceRoots = normalizeWorkspaceRoots(opts.allowedWorkspaceRoots);
    let rawHome = opts.homeDir;
    if (!rawHome) {
      try {
        rawHome = homedir();
      } catch { // silent-read-ok: homedir() unavailable in restricted env
        rawHome = undefined;
      }
    }
    this.normHome = rawHome && rawHome.length >= 2
      ? normalize(rawHome).replace(/\\/g, '/').replace(/\/+$/, '')
      : undefined;
  }

  private get needles(): readonly string[] {
    return [...this.fixedNeedles, ...this.hostNeedles()];
  }

  get isRedacted(): boolean {
    return this.redacted;
  }

  get pendingByteLength(): number {
    return Buffer.byteLength(this.pending, 'utf8');
  }

  push(chunk: string, nowMs: number = Date.now()): RelayV2StreamPushResult {
    if (this.redacted) {
      return { emit: '', redacted: true, pendingBytes: 0 };
    }
    if (chunk.length === 0) {
      return { emit: '', redacted: false, pendingBytes: this.pendingByteLength };
    }

    this.pending += chunk;
    this.lastChunkAtMs = nowMs;
    this.stallNoticeEmitted = false;

    const pendingBytes = this.pendingByteLength;
    if (pendingBytes > this.maxPendingBytes) {
      this.pending = '';
      this.scannedCleanChars = 0;
      this.redacted = true;
      return { emit: '', redacted: true, pendingBytes: 0 };
    }

    // Scan newly arrived bytes plus the hold-back overlap (covering needle spans)
    // so push() stays O(chunk + overlap).
    const scanStart = Math.max(0, this.scannedCleanChars - this.holdBackBytes);
    const scanWindow = scanStart === 0 ? this.pending : this.pending.slice(scanStart);
    if (sanitizeLeafString(scanWindow, this.needles, this.forbiddenDirs, this.workspaceRoots, this.normHome) === null) {
      this.pending = '';
      this.scannedCleanChars = 0;
      this.redacted = true;
      return { emit: '', redacted: true, pendingBytes: 0 };
    }
    this.scannedCleanChars = this.pending.length;

    if (pendingBytes <= this.holdBackBytes) {
      return { emit: '', redacted: false, pendingBytes };
    }

    const cut = findSafeHoldBackCut(this.pending, this.holdBackBytes);
    if (cut <= 0) {
      return { emit: '', redacted: false, pendingBytes };
    }

    const candidate = this.pending.slice(0, cut);
    const cleaned = sanitizeLeafString(candidate, this.needles, this.forbiddenDirs, this.workspaceRoots, this.normHome);
    if (cleaned === null) {
      this.pending = '';
      this.scannedCleanChars = 0;
      this.redacted = true;
      return { emit: '', redacted: true, pendingBytes: 0 };
    }

    this.pending = this.pending.slice(cut);
    this.scannedCleanChars = Math.max(0, this.scannedCleanChars - cut);
    return {
      emit: cleaned,
      redacted: false,
      pendingBytes: this.pendingByteLength,
    };
  }

  /**
   * Idle pauses NEVER release raw undecidable tail bytes; past idleStallMs
   * emit the inert notice once per stall.
   */
  checkIdle(nowMs: number = Date.now()): RelayV2StreamIdleResult {
    if (
      !this.redacted &&
      this.pending.length > 0 &&
      this.lastChunkAtMs !== null &&
      nowMs - this.lastChunkAtMs >= this.idleStallMs &&
      !this.stallNoticeEmitted
    ) {
      this.stallNoticeEmitted = true;
      return { emit: '', notice: RELAY_V2_STREAM_STALL_NOTICE };
    }
    return { emit: '', notice: null };
  }

  /**
   * Flush the held tail ONLY on message.complete / turn completion after a full
   * scan of the complete buffered suffix.
   */
  finish(): RelayV2StreamFinishResult {
    if (this.redacted) {
      this.pending = '';
      this.scannedCleanChars = 0;
      return { emit: '', redacted: true };
    }
    if (this.pending.length === 0) {
      return { emit: '', redacted: false };
    }
    const tail = this.pending;
    this.pending = '';
    this.scannedCleanChars = 0;
    const cleaned = sanitizeLeafString(tail, this.needles, this.forbiddenDirs, this.workspaceRoots, this.normHome);
    if (cleaned === null) {
      this.redacted = true;
      return { emit: '', redacted: true };
    }
    return { emit: cleaned, redacted: false };
  }
}

export function normalizeWorktreePathForSanitize(p: string): string {
  return normalize(p).split(sep).join('/');
}
