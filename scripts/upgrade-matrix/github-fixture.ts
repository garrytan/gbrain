/**
 * Upgrade matrix (GBRA-224 W2): the GitHub an old release's updater sees.
 *
 * An installed release reaches GitHub four ways: Bun fetches the package
 * tarball from the API (GITHUB_API_URL, else https://api.github.com), gbrain
 * reads files from raw.githubusercontent.com (VERSION, the target's
 * package.json for the Bun floor, CHANGELOG), git ls-remote lists release
 * tags on https://github.com/garrytan/gbrain, and the binary updater reads
 * release metadata from the API. Every one of them is interposed here, so the
 * updater can only see the refs this fixture names:
 *
 * - git: url.<bare mirror>.insteadOf https://github.com/garrytan/gbrain in
 *   the cell's own global git config; the mirror holds exactly the fixture's
 *   refs (refs/heads/master, refs/tags/<name>).
 * - HTTP(S): an HTTPS_PROXY that tunnels the GitHub hosts to a local TLS
 *   server whose certificate a per-run CA signs (trusted through
 *   NODE_EXTRA_CA_CERTS), tunnels only the allowlisted hosts (the npm
 *   registry) to the internet, and refuses every other host. Bun's tarball
 *   API is also pointed at the plain-HTTP side with GITHUB_API_URL.
 *
 * - External pinned GitHub release dependency tarballs (non-garrytan/gbrain,
 *   e.g. @gskills/core): discovered from active refs' package.json / bun.lock,
 *   fetched once server-side (following redirects strictly across GitHub
 *   release-asset hosts), verified against bun.lock SHA-512 when present,
 *   cached in memory and archiveDir/external-tarballs, and served as 200 over
 *   the local TLS proxy. Every unlisted github.com path and every
 *   garrytan/gbrain path on github.com still returns 404.
 *
 * - Embedding providers: a host in FORWARDABLE_HOSTS that a cell maps in
 *   `forward` is terminated by the same TLS server and relayed to a local
 *   fake provider, so a keyed brain keeps the provider's real URL and nothing
 *   is billed. Unmapped, it is refused like any other host.
 *
 * Every garrytan/gbrain request is logged with the commit it was answered from,
 * and external dependency tarball requests are logged distinctly with
 * `external_dep`, so a cell can assert the upgrade saw no commit other than
 * the candidate.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';

export const REPO = 'garrytan/gbrain';
export const GITHUB_HOSTS = ['api.github.com', 'codeload.github.com', 'raw.githubusercontent.com', 'github.com', 'objects.githubusercontent.com'] as const;
export const EXTERNAL_TARBALL_REDIRECT_HOSTS = [
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com',
  'codeload.github.com',
] as const;
export const DEFAULT_ALLOW_HOSTS = ['registry.npmjs.org'];
export const FORWARDABLE_HOSTS = ['api.voyageai.com'] as const;

const SHA512_INTEGRITY_RE = /^sha512-[A-Za-z0-9+/]+=*$/;
const EXTERNAL_RELEASE_PATH_RE = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/releases\/download\/([^/?#]+)\/([^/?#]+\.(?:tgz|tar\.gz))$/;
const MAX_EXTERNAL_REDIRECTS = 5;
const MAX_EXTERNAL_TARBALL_BYTES = 128 * 1024 * 1024;
const EXTERNAL_FETCH_TIMEOUT_MS = 60_000;
/** Bun.serve max finite idleTimeout (seconds); exceeds 2x 60s upstream fetch attempts so Bun does not drop slow downloads at its 10s default. */
const FIXTURE_IDLE_TIMEOUT_S = 255;
const RETRYABLE_UPSTREAM_STATUS = new Set([429, 500, 502, 503, 504]);

export interface ExternalReleaseTarball {
  url: string;
  integrity?: string;
  integrityConflict?: string;
}

export interface FixtureRequest {
  host: string;
  method: string;
  path: string;
  status: number;
  sha?: string;
  external_dep?: string;
  cached?: boolean;
  integrity?: string;
}
export interface ProxyDecision { host: string; port: number; action: 'fixture' | 'tunnel' | 'denied' }

export interface FixtureHandle {
  /** GITHUB_API_URL for Bun's tarball fetches (plain HTTP, loopback). */
  apiUrl: string;
  /** HTTPS_PROXY for every cell process. */
  proxyUrl: string;
  caFile: string;
  mirror: string;
  requests: FixtureRequest[];
  proxy: ProxyDecision[];
  /** Point the named refs (HEAD/master, latest-stable, stable, v<x>) at commits; every other ref disappears. */
  setRefs(refs: Record<string, string>): void;
  refs(): Record<string, string>;
  stop(): void;
}

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
}

/** A bare repository borrowing source's objects, holding no refs until setRefs. */
export function createMirror(source: string, dir: string): string {
  if (!existsSync(join(dir, 'HEAD'))) {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '--bare', '--quiet', dir]);
    const common = git(source, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    writeFileSync(join(dir, 'objects', 'info', 'alternates'), join(common, 'objects') + '\n');
  }
  return dir;
}

/** Per-run CA and a leaf certificate for the GitHub hosts (openssl, valid 2 days); a cached pair is reused only while both stay valid for another day. */
export function createCertificates(dir: string): { ca: string; cert: string; key: string } {
  mkdirSync(dir, { recursive: true });
  const ca = join(dir, 'ca.pem'), caKey = join(dir, 'ca.key'), key = join(dir, 'leaf.key'), csr = join(dir, 'leaf.csr'), cert = join(dir, 'leaf.pem'), ext = join(dir, 'leaf.ext');
  const ssl = (args: string[]) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const validForADay = (pem: string) => { try { ssl(['x509', '-checkend', '86400', '-noout', '-in', pem]); return true; } catch { return false; } };
  if (existsSync(cert) && existsSync(ca) && validForADay(cert) && validForADay(ca)) return { ca, cert, key };
  ssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', caKey, '-out', ca, '-days', '2', '-subj', '/CN=gbrain upgrade matrix fixture CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign']);
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', '/CN=github fixture']);
  writeFileSync(ext, 'basicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=' + [...GITHUB_HOSTS, ...FORWARDABLE_HOSTS].map(h => 'DNS:' + h).join(',') + '\n');
  ssl(['x509', '-req', '-in', csr, '-CA', ca, '-CAkey', caKey, '-CAcreateserial', '-out', cert, '-days', '2', '-extfile', ext]);
  return { ca, cert, key };
}

function refName(ref: string): string {
  return ref === 'HEAD' || ref === 'master' ? 'refs/heads/master' : 'refs/tags/' + ref;
}

/** The ref and file a fixture-served request names, or null when the fixture does not serve it. */
export function parseFixturePath(host: string, path: string): { kind: 'tarball' | 'raw' | 'api'; ref: string; file?: string } | null {
  const p = decodeURIComponent(path.split('?')[0]!);
  const repo = '/repos/' + REPO + '/';
  if ((host === 'api.github.com' || host === 'loopback') && p.startsWith(repo)) {
    const rest = p.slice(repo.length);
    const tar = /^tarball(?:\/(.*))?$/.exec(rest);
    if (tar) return { kind: 'tarball', ref: tar[1] || 'HEAD' };
    return { kind: 'api', ref: rest };
  }
  if (host === 'codeload.github.com' && p.startsWith('/' + REPO + '/tar.gz/')) return { kind: 'tarball', ref: p.slice(REPO.length + 9) || 'HEAD' };
  if (host === 'raw.githubusercontent.com' && p.startsWith('/' + REPO + '/')) {
    const rest = p.slice(REPO.length + 2).replace(/^refs\/(heads|tags)\//, '');
    const slash = rest.indexOf('/');
    if (slash <= 0) return null;
    return { kind: 'raw', ref: rest.slice(0, slash), file: rest.slice(slash + 1) };
  }
  return null;
}

/**
 * Normalize and validate a pinned external GitHub release tarball URL.
 * Rejects garrytan/gbrain, floating latest URLs, non-tarballs, query/hash
 * parameters, non-HTTPS schemes, and traversal segments.
 */
export function parseExternalReleaseTarballUrl(raw: string): string | null {
  if (typeof raw !== 'string' || raw.includes('\\')) return null;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return null; }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'github.com') return null;
  if (parsed.port || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  const authorityEnd = raw.indexOf('/', 'https://'.length);
  if (authorityEnd < 0) return null;
  const rawPath = raw.slice(authorityEnd);
  if (rawPath.split('/').some(seg => seg === '.' || seg === '..')) return null;
  const m = EXTERNAL_RELEASE_PATH_RE.exec(parsed.pathname);
  if (!m) return null;
  const [, owner, repo, tag, asset] = m;
  if (!owner || !repo || !tag || !asset) return null;
  let decoded: [string, string, string, string];
  try {
    decoded = [decodeURIComponent(owner), decodeURIComponent(repo), decodeURIComponent(tag), decodeURIComponent(asset)];
  } catch { return null; }
  if (decoded.some(s => !s || s === '.' || s === '..' || s.includes('/') || s.includes('\\') || s.includes('\0'))) return null;
  const [dOwner, dRepo, dTag] = decoded;
  const normalizedRepo = (dOwner + '/' + dRepo.replace(/\.git$/i, '')).toLowerCase();
  if (normalizedRepo === REPO.toLowerCase()) return null;
  if (dTag.toLowerCase() === 'latest') return null;
  return 'https://github.com' + parsed.pathname;
}

export function computeSha512Integrity(bytes: Uint8Array): string {
  return 'sha512-' + createHash('sha512').update(bytes).digest('base64');
}

export function verifySha512Integrity(bytes: Uint8Array, integrity: string): boolean {
  if (!SHA512_INTEGRITY_RE.test(integrity)) return false;
  const actual = Buffer.from(computeSha512Integrity(bytes), 'utf8');
  const expected = Buffer.from(integrity, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function collectStringLeaves(value: unknown, out: string[]): void {
  if (typeof value === 'string') { out.push(value); return; }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const v of Object.values(value as Record<string, unknown>)) collectStringLeaves(v, out);
  }
}

function recordExternalDep(
  map: Map<string, ExternalReleaseTarball>,
  url: string,
  integrity?: string,
  conflict?: string,
): void {
  const prev = map.get(url);
  if (!prev) {
    map.set(url, { url, ...(integrity ? { integrity } : {}), ...(conflict ? { integrityConflict: conflict } : {}) });
    return;
  }
  if (conflict && !prev.integrityConflict) prev.integrityConflict = conflict;
  if (integrity) {
    if (prev.integrity && prev.integrity !== integrity) {
      prev.integrityConflict = 'conflicting sha512 integrity hashes for ' + url;
    } else {
      prev.integrity = integrity;
    }
  }
}

/**
 * Discover non-garrytan/gbrain pinned GitHub release tarball URLs and optional
 * SHA-512 integrity hashes from a commit's package.json and bun.lock.
 */
export function extractExternalReleaseTarballs(
  pkgJsonText?: string | null,
  bunLockText?: string | null,
): Map<string, ExternalReleaseTarball> {
  const out = new Map<string, ExternalReleaseTarball>();
  if (pkgJsonText) {
    try {
      const pkg = JSON.parse(pkgJsonText) as Record<string, unknown>;
      if (pkg && typeof pkg === 'object' && !Array.isArray(pkg)) {
        const specs: string[] = [];
        for (const section of ['dependencies', 'optionalDependencies', 'overrides', 'resolutions']) {
          collectStringLeaves(pkg[section], specs);
        }
        for (const spec of specs) {
          const url = parseExternalReleaseTarballUrl(spec);
          if (url) recordExternalDep(out, url);
        }
      }
    } catch { /* unreadable package.json yields no entries */ }
  }
  if (bunLockText) {
    const errors: ParseError[] = [];
    const lock = parseJsonc(bunLockText, errors, { allowTrailingComma: true }) as Record<string, unknown> | undefined;
    if (errors.length > 0 || !lock || typeof lock !== 'object' || Array.isArray(lock)) {
      for (const dep of out.values()) dep.integrityConflict = 'unparseable bun.lock';
      return out;
    }
    const packages = lock.packages;
    if (packages && typeof packages === 'object' && !Array.isArray(packages)) {
      for (const entry of Object.values(packages as Record<string, unknown>)) {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string') continue;
        const at = entry[0].indexOf('@', 1);
        const specUrl = at > 0 ? parseExternalReleaseTarballUrl(entry[0].slice(at + 1)) : null;
        const resolvedUrl = typeof entry[1] === 'string' ? parseExternalReleaseTarballUrl(entry[1]) : null;
        const url = specUrl ?? resolvedUrl;
        if (!url) continue;
        const integrity = entry.slice(1).find((v): v is string => typeof v === 'string' && SHA512_INTEGRITY_RE.test(v));
        recordExternalDep(out, url, integrity);
      }
    }
  }
  return out;
}

class NonRetryableFetchError extends Error {}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const cl = res.headers.get('content-length');
  if (cl !== null && Number(cl) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new NonRetryableFetchError('external tarball exceeds max size (' + cl + ' > ' + maxBytes + ')');
  }
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new NonRetryableFetchError('external tarball exceeds max size (' + bytes.byteLength + ' > ' + maxBytes + ')');
    return bytes;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new NonRetryableFetchError('external tarball exceeds max size (' + total + ' > ' + maxBytes + ')');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

/**
 * Fetch an allowlisted external GitHub release tarball server-side, following
 * redirects strictly across GitHub release-asset hosts over HTTPS and never
 * into garrytan/gbrain.
 */
export type ExternalTarballFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export async function fetchExternalGitHubReleaseTarball(
  url: string,
  opts: { fetchImpl?: ExternalTarballFetchLike; signal?: AbortSignal; retryDelayMs?: number } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const canonical = parseExternalReleaseTarballUrl(url);
  if (!canonical) throw new NonRetryableFetchError('refused non-allowlisted external tarball URL: ' + url);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const retryDelayMs = opts.retryDelayMs ?? 500;
  const maxAttempts = 2;

  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      let current = canonical;
      for (let hop = 0; hop <= MAX_EXTERNAL_REDIRECTS; hop++) {
        const timeoutSignal = AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS);
        const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
        const res = await fetchImpl(current, {
          method: 'GET',
          redirect: 'manual',
          signal,
          headers: { 'user-agent': 'gbrain-upgrade-matrix', accept: 'application/octet-stream, */*' },
        });
        if (res.status === 301 || res.status === 302 || res.status === 303 || res.status === 307 || res.status === 308) {
          await res.body?.cancel().catch(() => {});
          if (hop === MAX_EXTERNAL_REDIRECTS) throw new NonRetryableFetchError('too many redirects fetching ' + canonical);
          const location = res.headers.get('location');
          if (!location) throw new NonRetryableFetchError('redirect without Location header fetching ' + canonical);
          let next: URL;
          try { next = new URL(location, current); } catch {
            throw new NonRetryableFetchError('malformed redirect Location header fetching ' + canonical);
          }
          const nextHost = next.hostname.toLowerCase();
          if (
            next.protocol !== 'https:' ||
            next.port ||
            next.username ||
            next.password ||
            !(EXTERNAL_TARBALL_REDIRECT_HOSTS as readonly string[]).includes(nextHost)
          ) {
            throw new NonRetryableFetchError('refused external tarball redirect target: ' + next.origin);
          }
          if (nextHost === 'github.com' || nextHost === 'codeload.github.com') {
            const segs = next.pathname.split('/').filter(Boolean);
            if (segs.length >= 2) {
              let targetRepo: string;
              try {
                targetRepo = (decodeURIComponent(segs[0]!) + '/' + decodeURIComponent(segs[1]!).replace(/\.git$/i, '')).toLowerCase();
              } catch {
                throw new NonRetryableFetchError('refused malformed external tarball redirect path');
              }
              if (targetRepo === REPO.toLowerCase()) {
                throw new NonRetryableFetchError('refused external tarball redirect into ' + REPO);
              }
            }
          }
          current = next.toString();
          continue;
        }
        if (res.status !== 200) {
          await res.body?.cancel().catch(() => {});
          const msg = 'external tarball upstream returned HTTP ' + res.status + ' for ' + canonical;
          if (RETRYABLE_UPSTREAM_STATUS.has(res.status)) throw new Error(msg);
          throw new NonRetryableFetchError(msg);
        }
        const bytes = await readBoundedBytes(res, MAX_EXTERNAL_TARBALL_BYTES);
        if (bytes.byteLength === 0) throw new NonRetryableFetchError('external tarball upstream returned empty body for ' + canonical);
        return bytes;
      }
      throw new NonRetryableFetchError('too many redirects fetching ' + canonical);
    } catch (err) {
      lastErr = err;
      if (err instanceof NonRetryableFetchError || opts.signal?.aborted || attempt >= maxAttempts) throw err;
      await new Promise<void>(r => { const t = setTimeout(r, retryDelayMs); t.unref?.(); });
      if (opts.signal?.aborted) throw err;
    }
  }
  throw lastErr;
}

export interface FixtureOptions {
  /** Checkout whose objects the mirror borrows. */
  source: string;
  mirrorDir: string;
  /** Shared across cells: git archives by commit. */
  archiveDir: string;
  /** Shared across cells: the run's CA and leaf certificate. */
  certDir: string;
  /** FORWARDABLE_HOSTS entries relayed to a local base URL. */
  forward?: Record<string, string>;
  allowHosts?: string[];
  /** Override upstream fetch for allowlisted external GitHub release tarballs (tests). */
  fetchExternalTarball?: (url: string, signal?: AbortSignal) => Promise<Uint8Array>;
}

export async function startGithubFixture(opts: FixtureOptions): Promise<FixtureHandle> {
  const mirror = createMirror(opts.source, opts.mirrorDir);
  const archives = opts.archiveDir;
  mkdirSync(archives, { recursive: true });
  const externalTarballDir = join(archives, 'external-tarballs');
  const certs = createCertificates(opts.certDir);
  const allow = new Set(opts.allowHosts ?? DEFAULT_ALLOW_HOSTS);
  const forward = new Map(Object.entries(opts.forward ?? {}).filter(([h]) => (FORWARDABLE_HOSTS as readonly string[]).includes(h)));
  const requests: FixtureRequest[] = [];
  const proxyLog: ProxyDecision[] = [];
  let current: Record<string, string> = {};
  const shaExternalDepsCache = new Map<string, Map<string, ExternalReleaseTarball>>();
  let activeExternalDeps = new Map<string, ExternalReleaseTarball>();
  const externalMemoryCache = new Map<string, Uint8Array<ArrayBuffer>>();
  const externalInFlight = new Map<string, Promise<Uint8Array<ArrayBuffer>>>();
  const stopController = new AbortController();

  const resolveRef = (ref: string): string | undefined => current[ref || 'HEAD'] ?? (/^[0-9a-f]{40}$/.test(ref) && Object.values(current).includes(ref) ? ref : undefined);

  const discoverShaExternalDeps = (sha: string): Map<string, ExternalReleaseTarball> => {
    const cached = shaExternalDepsCache.get(sha);
    if (cached) return cached;
    const showFile = (file: string): string | null => {
      const res = spawnSync('git', ['-C', mirror, 'show', sha + ':' + file], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return res.status === 0 ? res.stdout : null;
    };
    const discovered = extractExternalReleaseTarballs(showFile('package.json'), showFile('bun.lock'));
    shaExternalDepsCache.set(sha, discovered);
    return discovered;
  };

  const loadExternalDep = async (dep: ExternalReleaseTarball): Promise<{ bytes: Uint8Array<ArrayBuffer>; cached: boolean }> => {
    if (dep.integrityConflict) throw new Error(dep.integrityConflict);
    const cacheFile = join(externalTarballDir, createHash('sha256').update(dep.url).digest('hex') + '.tgz');

    const mem = externalMemoryCache.get(dep.url);
    if (mem) {
      if (!dep.integrity || verifySha512Integrity(mem, dep.integrity)) return { bytes: mem, cached: true };
      externalMemoryCache.delete(dep.url);
    }

    try {
      const disk = new Uint8Array(readFileSync(cacheFile));
      if (disk.byteLength > 0 && (!dep.integrity || verifySha512Integrity(disk, dep.integrity))) {
        externalMemoryCache.set(dep.url, disk);
        return { bytes: disk, cached: true };
      }
      try { rmSync(cacheFile, { force: true }); } catch { /* concurrent eviction */ }
    } catch { /* missing or concurrently evicted cache entry: fall through to fetch */ }

    const existing = externalInFlight.get(dep.url);
    if (existing) {
      const bytes = await existing;
      if (dep.integrity && !verifySha512Integrity(bytes, dep.integrity)) {
        throw new Error('SHA-512 integrity mismatch for ' + dep.url);
      }
      return { bytes, cached: true };
    }

    const promise = (async () => {
      const fetched = opts.fetchExternalTarball
        ? await opts.fetchExternalTarball(dep.url, stopController.signal)
        : await fetchExternalGitHubReleaseTarball(dep.url, { signal: stopController.signal });
      const bytes = new Uint8Array(fetched);
      if (bytes.byteLength === 0) throw new Error('empty external tarball response for ' + dep.url);
      if (dep.integrity && !verifySha512Integrity(bytes, dep.integrity)) {
        throw new Error('SHA-512 integrity mismatch for ' + dep.url + ': expected ' + dep.integrity + ', got ' + computeSha512Integrity(bytes));
      }
      const tmp = cacheFile + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp';
      try {
        mkdirSync(externalTarballDir, { recursive: true });
        writeFileSync(tmp, bytes);
        renameSync(tmp, cacheFile);
      } catch {
        try { rmSync(tmp, { force: true }); } catch { /* best-effort tmp cleanup */ }
      }
      externalMemoryCache.set(dep.url, bytes);
      return bytes;
    })();

    externalInFlight.set(dep.url, promise);
    try {
      return { bytes: await promise, cached: false };
    } finally {
      externalInFlight.delete(dep.url);
    }
  };

  const tarball = (sha: string): string => {
    const file = join(archives, sha + '.tar.gz');
    if (!existsSync(file)) {
      const tmp = file + '.' + process.pid + '.tmp';
      execFileSync('git', ['-C', mirror, 'archive', '--format=tar.gz', '--prefix=garrytan-gbrain-' + sha.slice(0, 7) + '/', '-o', tmp, sha]);
      renameSync(tmp, file);
    }
    return file;
  };

  const handle = async (host: string, req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const target = forward.get(host);
    if (target) {
      const res = await fetch(target.replace(/\/$/, '') + url.pathname + url.search, {
        method: req.method,
        headers: {
          'content-type': req.headers.get('content-type') ?? 'application/json',
          authorization: req.headers.get('authorization') ?? '',
          connection: 'close',
        },
        body: req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer(),
      });
      requests.push({ host, method: req.method, path: url.pathname, status: res.status });
      return new Response(await res.arrayBuffer(), { status: res.status, headers: { 'content-type': res.headers.get('content-type') ?? 'application/json' } });
    }
    if (host === 'github.com' && (req.method === 'GET' || req.method === 'HEAD') && url.search === '') {
      const rawExternalUrl = req.url.replace(/^https?:\/\/[^/?#]+/i, 'https://' + host);
      const externalUrl = parseExternalReleaseTarballUrl(rawExternalUrl);
      const dep = externalUrl ? activeExternalDeps.get(externalUrl) : undefined;
      if (dep) {
        try {
          const { bytes, cached } = await loadExternalDep(dep);
          requests.push({
            host,
            method: req.method,
            path: url.pathname,
            status: 200,
            external_dep: dep.url,
            cached,
            ...(dep.integrity ? { integrity: dep.integrity } : {}),
          });
          return new Response(req.method === 'HEAD' ? null : bytes, {
            status: 200,
            headers: { 'content-type': 'application/gzip', 'content-length': String(bytes.byteLength) },
          });
        } catch (err) {
          requests.push({ host, method: req.method, path: url.pathname, status: 502, external_dep: dep.url });
          return new Response('502: ' + (err instanceof Error ? err.message : String(err)), { status: 502 });
        }
      }
    }
    const parsed = parseFixturePath(host, url.pathname);
    const record = (status: number, sha?: string) => { requests.push({ host, method: req.method, path: url.pathname, status, ...(sha ? { sha } : {}) }); };
    const sha = parsed ? resolveRef(parsed.ref) : undefined;
    if (!parsed || !sha || parsed.kind === 'api') { record(404, sha); return new Response('404: Not Found', { status: 404 }); }
    if (parsed.kind === 'tarball') {
      record(200, sha);
      return new Response(Bun.file(tarball(sha)), { headers: { 'content-type': 'application/x-gzip' } });
    }
    const show = spawnSync('git', ['-C', mirror, 'show', sha + ':' + parsed.file], { maxBuffer: 64 * 1024 * 1024 });
    if (show.status !== 0) { record(404, sha); return new Response('404: Not Found', { status: 404 }); }
    record(200, sha);
    return new Response(show.stdout);
  };

  const plain = Bun.serve({ port: 0, hostname: '127.0.0.1', idleTimeout: FIXTURE_IDLE_TIMEOUT_S, fetch: req => handle('loopback', req) });
  const tls = Bun.serve({
    port: 0, hostname: '127.0.0.1', idleTimeout: FIXTURE_IDLE_TIMEOUT_S,
    tls: { cert: readFileSync(certs.cert, 'utf8'), key: readFileSync(certs.key, 'utf8') },
    fetch: req => handle((req.headers.get('host') ?? '').split(':')[0]!.toLowerCase(), req),
  });

  const sockets = new Set<Socket>();
  let stopped = false;
  const track = (s: Socket): Socket => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
    return s;
  };

  const proxy: Server = createServer((client: Socket) => {
    if (stopped) { client.destroy(); return; }
    track(client);
    client.on('error', () => client.destroy());
    client.once('data', (head: Buffer) => {
      if (stopped || client.destroyed) { client.destroy(); return; }
      const line = head.toString('latin1').split('\r\n')[0] ?? '';
      const m = /^CONNECT ([^:\s]+):(\d+) HTTP\/1\.[01]$/i.exec(line);
      const deny = (host: string, port: number) => { proxyLog.push({ host, port, action: 'denied' }); client.end('HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n'); };
      if (!m) return deny(/^\w+ https?:\/\/([^/:\s]+)/i.exec(line)?.[1] ?? 'unknown', 80);
      const host = m[1]!.toLowerCase(), port = Number(m[2]);
      const fixture = (GITHUB_HOSTS as readonly string[]).includes(host) || forward.has(host);
      if (!fixture && !allow.has(host)) return deny(host, port);
      proxyLog.push({ host, port, action: fixture ? 'fixture' : 'tunnel' });
      const upstream = track(fixture ? connect(tls.port!, '127.0.0.1') : connect(port, host));
      upstream.on('error', () => { client.destroy(); upstream.destroy(); });
      client.once('close', () => { if (!upstream.destroyed) upstream.destroy(); });
      upstream.once('close', () => { if (!client.destroyed) client.end(); });
      upstream.once('connect', () => {
        if (stopped || client.destroyed || upstream.destroyed) { upstream.destroy(); return; }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = head.subarray(head.indexOf('\r\n\r\n') + 4);
        if (rest.length) upstream.write(rest);
        client.pipe(upstream).pipe(client);
      });
    });
  });
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', () => r()));
  const proxyPort = (proxy.address() as { port: number }).port;

  return {
    apiUrl: 'http://127.0.0.1:' + plain.port,
    proxyUrl: 'http://127.0.0.1:' + proxyPort,
    caFile: certs.ca,
    mirror,
    requests,
    proxy: proxyLog,
    setRefs(refs) {
      const next: Record<string, string> = { ...refs };
      if (next.master && !next.HEAD) next.HEAD = next.master;
      if (next.HEAD && !next.master) next.master = next.HEAD;
      const wanted = new Map(Object.entries(next).filter(([ref]) => ref !== 'HEAD').map(([ref, sha]) => [refName(ref), sha]));
      const lines = git(mirror, ['for-each-ref', '--format=%(refname)']).split('\n').filter(r => r && !wanted.has(r)).map(r => 'delete ' + r);
      for (const [ref, sha] of wanted) lines.push('update ' + ref + ' ' + sha);
      git(mirror, ['update-ref', '--stdin'], lines.join('\n') + '\n');
      current = next;
      const nextExternal = new Map<string, ExternalReleaseTarball>();
      for (const sha of new Set(Object.values(next))) {
        for (const dep of discoverShaExternalDeps(sha).values()) {
          recordExternalDep(nextExternal, dep.url, dep.integrity, dep.integrityConflict);
        }
      }
      activeExternalDeps = nextExternal;
    },
    refs: () => ({ ...current }),
    stop() {
      stopped = true;
      stopController.abort();
      plain.stop(true);
      tls.stop(true);
      for (const s of [...sockets]) s.destroy();
      sockets.clear();
      proxy.close();
      proxy.unref();
    },
  };
}
