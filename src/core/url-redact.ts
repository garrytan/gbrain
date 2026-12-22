/**
 * Postgres URL credential redaction (v0.30.1, finding F3).
 *
 * Strips userinfo from postgresql:// / postgres:// URLs so logging surfaces
 * never write credentials to disk. Used by every new v0.30.1 log site:
 *   - ~/.gbrain/upgrade-errors.jsonl
 *   - ~/.gbrain/audit/connection-events-*.jsonl
 *   - doctor's connection_routing check output
 *   - upgrade-pipeline summary
 *
 * scripts/check-pg-url-redaction.sh is the CI grep guard that fails the
 * build if any new code path emits an unredacted postgresql:// URL.
 */

const PG_URL_RE = /^(postgres(?:ql)?:\/\/)([^/?]*@)?([^?]*)(\?.*)?$/i;

/**
 * Returns the URL with userinfo replaced by `***`. Preserves scheme, host,
 * port, db, and query string. Userinfo runs to the LAST `@` before the path
 * or query, which is where the driver splits it, so a raw `@` inside a
 * password is redacted whole instead of leaking the password's tail.
 *
 * Examples:
 *   redactPgUrl('postgresql://user:pass@host:5432/db')
 *     → 'postgresql://***@host:5432/db'
 *   redactPgUrl('postgresql://host:5432/db')
 *     → 'postgresql://host:5432/db'  (no userinfo, unchanged)
 *   redactPgUrl('not a url')
 *     → '<redacted-url>'
 */
export function redactPgUrl(url: unknown): string {
  if (typeof url !== 'string' || !url) return '<redacted-url>';
  const match = url.match(PG_URL_RE);
  if (!match) return '<redacted-url>';
  const [, scheme, userinfo, hostPart, query] = match;
  const userPart = userinfo ? '***@' : '';
  return `${scheme}${userPart}${hostPart}${query ?? ''}`;
}

/**
 * Redact credential-bearing URLs of ANY scheme embedded in free text (error
 * messages, log lines). Greedy userinfo match — `scheme://<anything>@` up to
 * the last `@` in the same token — so a raw `@` INSIDE a password can't leak
 * its tail (`p@ssw@rd` redacts whole, at the cost of over-redacting a
 * hostname that legitimately follows a second `@`, which is the safe
 * direction for a log line). Text without a `scheme://...@` shape passes
 * through untouched.
 *
 * Examples (scheme genericized so this docstring itself never carries a
 * credential-shaped span — the tests pin the real postgres shapes):
 *   redactUrlsInText('connect failed: demo://user:pw@db:5432/x timeout')
 *     → 'connect failed: demo://***@db:5432/x timeout'
 *   redactUrlsInText('demo://user:p@ssw@rd@db.example.com/x')
 *     → 'demo://***@db.example.com/x'
 */
export function redactUrlsInText(text: string): string {
  return (
    text
      .replace(/(\w+:\/\/)\S+@/g, '$1***@')
      // libpq keyword/value form: `password=hunter2 host=db ...` — postgres.js
      // echoes malformed connection strings verbatim in its error messages.
      // Quoted values may contain spaces (`password='hunter two'`), so match
      // quoted forms before the bare-token form.
      .replace(/\b(password|sslpassword)\s*=\s*('[^']*'|"[^"]*"|\S+)/gi, '$1=***')
  );
}

/**
 * Strip every credential-bearing part (userinfo, query string, fragment) from
 * URLs of any scheme embedded in free text, keeping scheme, host, port and
 * path: `demo://user:pw@host.example/mcp?token=x#y` becomes
 * `demo://host.example/mcp`. For bridge-built diagnostics, where any part of
 * a remote URL past its path can carry a secret; host results never pass here.
 */
export function stripUrlSecrets(text: string): string {
  return text.replace(/(\w[\w+.-]*:\/\/)([^\s/?#]*@)?([^\s/?#@]*)([^\s?#]*)(?:[?#]\S*)?/g, (_m, scheme: string, _user, host: string, path: string) => `${scheme}${host}${path}`);
}

const ANY_URL_SCHEME_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * Redact credentials from a persisted database_path string before displaying it
 * in diagnostic output (mounts list, engine status, path error messages). Safe
 * no-op on normal local filesystem paths, while stripping userinfo (including
 * spaces, slashes, '#', '?', or '@' inside passwords), query strings, fragments,
 * embedded URLs, and libpq password=/sslpassword= tokens (#12625).
 */
const CLEAN_HOST_AND_PATH_RE = /^(?:\[[0-9a-fA-F:]+\]|[a-zA-Z0-9._-]+)(?::\d+)?(?:\/[^\s?#&=]*)?$/;

function authorityHasNonPortColon(hostAndPath: string): boolean {
  const firstSlash = hostAndPath.indexOf('/');
  const authority = firstSlash >= 0 ? hostAndPath.slice(0, firstSlash) : hostAndPath;
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']');
    if (closeIdx < 0) return true;
    const afterBracket = authority.slice(closeIdx + 1);
    return afterBracket !== '' && !/^:\d+$/.test(afterBracket);
  }
  const colonIdx = authority.indexOf(':');
  return colonIdx >= 0 && !/^\d+$/.test(authority.slice(colonIdx + 1));
}

export function redactDisplayDatabasePath(value: string): string {
  if (typeof value !== 'string') return '';
  const m = ANY_URL_SCHEME_RE.exec(value);
  if (m && m.index !== undefined) {
    const prefix = value.slice(0, m.index);
    const scheme = m[0];
    const rawRest = value.slice(m.index + scheme.length);
    const qIdx = rawRest.search(/[?#]/);
    const beforeQ = qIdx >= 0 ? rawRest.slice(0, qIdx) : rawRest;
    const atIdx = rawRest.lastIndexOf('@');
    let hostAndPath: string;
    if (atIdx < 0) {
      const cleanNoAt = (CLEAN_HOST_AND_PATH_RE.test(beforeQ) || (/^\/[A-Za-z0-9._/~-]+$/.test(beforeQ))) && !authorityHasNonPortColon(beforeQ);
      hostAndPath = cleanNoAt ? beforeQ : '<redacted>';
    } else if (qIdx >= 0 && qIdx < atIdx) {
      hostAndPath = '<redacted>';
    } else {
      const afterAtNoQuery = rawRest.slice(atIdx + 1).replace(/[?#].*$/s, '');
      hostAndPath = CLEAN_HOST_AND_PATH_RE.test(afterAtNoQuery) && !authorityHasNonPortColon(afterAtNoQuery)
        ? afterAtNoQuery
        : '<redacted>';
    }
    return `${redactUrlsInText(prefix)}${scheme}${redactUrlsInText(hostAndPath)}`;
  }
  return stripUrlSecrets(redactUrlsInText(value));
}

/** `stripUrlSecrets` over every string inside a value (objects and arrays recursively); other values pass through. */
export function stripUrlSecretsDeep<T>(value: T): T {
  if (typeof value === 'string') return stripUrlSecrets(value) as unknown as T;
  if (Array.isArray(value)) return value.map(stripUrlSecretsDeep) as unknown as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, stripUrlSecretsDeep(v)])) as T;
  }
  return value;
}

/**
 * Recursively redact any postgresql:// or postgres:// URLs found inside an
 * arbitrary value (string, object, array). Useful when the caller is about
 * to JSON.stringify a structured payload and might have a URL nested
 * somewhere.
 */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') {
    if (/postgres(?:ql)?:\/\//i.test(value)) {
      return redactPgUrl(value) as unknown as T;
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(redactDeep) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactDeep(v);
    }
    return out as unknown as T;
  }
  return value;
}
