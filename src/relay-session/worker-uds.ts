/**
 * Hardened Unix-domain socket (AF_UNIX) listener, client transport, <= 96B
 * sun_path fallback with O_NOFOLLOW/lstatSync owner verification, and
 * auto-seeded local_uds worker grant + mode-0600 worker-v2.secret for
 * GBrain Agent Relay v2 (Section 5.4).
 *
 * Strictly engine-free; zero imports from src/relay/**.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { hashRelayV2Token, mintRelayV2BearerToken } from './grants.ts';
import type { RelayV2HttpServerRef } from './mcp-server.ts';
import {
  RelayV2StoreSecurityError,
  assertPrivateFile,
  canonicalPathOrParent,
  clearStaleSocket,
  ensurePrivateDir,
  lstatOrNull,
  resolveDefaultRelayV2SecretPath,
  resolveDefaultRelayV2SocketPath,
  writePrivateTokenFile,
} from './paths.ts';
import type { RelayV2Store } from './store.ts';
import { RELAY_V2_TOKEN_PREFIX, type RelayV2GrantRecord } from './types.ts';

/** Conservative POSIX sun_path ceiling (macOS 104B, Linux 108B; keep <= 96B UTF-8). */
export const RELAY_V2_MAX_UDS_PATH_BYTES = 96 as const;
export const RELAY_V2_LOCAL_UDS_TARGET_ID = 'local-uds' as const;

const V2_BEARER_TOKEN_RE = /^gbrain_rs_[0-9a-f]{64}$/;

export interface ResolvedWorkerUdsPath {
  socketPath: string;
  usedFallback: boolean;
  requestedPath: string;
  byteLength: number;
}

function currentUidOrFallback(): number {
  if (typeof process.getuid === 'function') {
    return process.getuid();
  }
  return 0;
}

function assertPosixUidAndMode0700(st: ReturnType<typeof lstatSync> | undefined, dir: string, what: string): void {
  if (process.platform === 'win32' || !st) return;
  const uid = process.getuid?.();
  const stUid = Number(st.uid);
  const stMode = Number(st.mode);
  if (uid !== undefined && stUid !== uid) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} owned by uid ${stUid} (expected ${uid}): ${dir}`);
  }
  if ((stMode & 0o077) !== 0) {
    throw new RelayV2StoreSecurityError(
      `Refusing ${what} with group/other permissions (mode ${(stMode & 0o777).toString(8)}): ${dir}`,
    );
  }
}

/**
 * Create (if missing) and verify a mode-0700 owner-only directory using both
 * lstatSync AND POSIX O_NOFOLLOW + fstatSync to defeat symlink-swap TOCTOU.
 */
export function ensureVerifiedUdsDir(dir: string, what = 'relay v2 UDS directory'): string {
  const abs = resolve(dir);
  const existing = lstatOrNull(abs);
  if (!existing) {
    mkdirSync(abs, { recursive: true, mode: 0o700 });
    chmodSync(abs, 0o700);
  } else {
    if (existing.isSymbolicLink()) {
      throw new RelayV2StoreSecurityError(`Refusing ${what} that is a symlink: ${abs}`);
    }
    if (!existing.isDirectory()) {
      throw new RelayV2StoreSecurityError(`Refusing ${what} that is not a directory: ${abs}`);
    }
  }

  ensurePrivateDir(abs, what);

  if (process.platform !== 'win32') {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_DIRECTORY ?? 0) |
      (fsConstants.O_NOFOLLOW ?? 0);
    let fd: number;
    try {
      fd = openSync(abs, flags);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw new RelayV2StoreSecurityError(`Refusing ${what} symlink/non-dir under O_NOFOLLOW: ${abs}`);
      }
      throw err;
    }
    try {
      const fst = fstatSync(fd);
      if (!fst.isDirectory()) {
        throw new RelayV2StoreSecurityError(`Refusing ${what} that is not a directory: ${abs}`);
      }
      assertPosixUidAndMode0700(fst, abs, what);
    } finally {
      closeSync(fd);
    }
  }
  return abs;
}

/**
 * Verify an existing Unix-domain socket file is a non-symlink socket owned by
 * the current user with strict mode 0600 (zero group/other permission bits).
 */
export function assertPrivateWorkerSocket(socketPath: string, what = 'relay v2 worker socket'): void {
  if (!isAbsolute(socketPath)) {
    throw new RelayV2StoreSecurityError(`Socket path must be absolute: ${socketPath}`);
  }
  const st = lstatOrNull(socketPath);
  if (!st) {
    throw new RelayV2StoreSecurityError(`Missing ${what}: ${socketPath}`);
  }
  if (st.isSymbolicLink()) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} that is a symlink: ${socketPath}`);
  }
  if (!st.isSocket()) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} that is not a Unix socket: ${socketPath}`);
  }
  assertPosixUidAndMode0700(st, socketPath, what);
  ensureVerifiedUdsDir(dirname(socketPath), 'relay v2 worker socket directory');
}

function pickFallbackRuntimeBase(
  env: Record<string, string | undefined>,
  platform: NodeJS.Platform,
): string[] {
  const candidates: string[] = [];
  if (platform === 'darwin') {
    if (env.TMPDIR && env.TMPDIR.trim()) candidates.push(env.TMPDIR.trim());
    candidates.push(tmpdir(), '/tmp');
  } else {
    if (env.XDG_RUNTIME_DIR && env.XDG_RUNTIME_DIR.trim()) candidates.push(env.XDG_RUNTIME_DIR.trim());
    if (env.TMPDIR && env.TMPDIR.trim()) candidates.push(env.TMPDIR.trim());
    candidates.push(tmpdir(), '/tmp');
  }
  return [...new Set(candidates.map((c) => c.replace(/\/+$/, '') || '/'))];
}

/**
 * Resolve the local worker Unix-domain socket path, guaranteeing UTF-8
 * sun_path <= 96 bytes. When the primary path exceeds 96 bytes, deterministically
 * falls back to $TMPDIR/gbrain-<uid>/ (macOS) or $XDG_RUNTIME_DIR/gbrain-<uid>/
 * (Linux), verifying non-symlink owner-only mode-0700 directory ownership.
 */
export function resolveWorkerUdsPath(opts: {
  env?: Record<string, string | undefined>;
  socketPath?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  ensureDir?: boolean;
} = {}): ResolvedWorkerUdsPath {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const uid = opts.uid ?? currentUidOrFallback();
  const requestedPath = resolve(opts.socketPath ?? resolveDefaultRelayV2SocketPath(env));
  const reqBytes = Buffer.byteLength(requestedPath, 'utf8');

  if (reqBytes <= RELAY_V2_MAX_UDS_PATH_BYTES) {
    if (opts.ensureDir) {
      ensureVerifiedUdsDir(dirname(requestedPath), 'relay v2 worker socket directory');
    }
    return {
      socketPath: requestedPath,
      usedFallback: false,
      requestedPath,
      byteLength: reqBytes,
    };
  }

  const tag = createHash('sha256').update(canonicalPathOrParent(requestedPath), 'utf8').digest('hex').slice(0, 12);
  const bases = pickFallbackRuntimeBase(env, platform);
  const candidates: Array<{ dir: string; candidate: string; byteLen: number }> = [];
  for (const base of bases) {
    const dirCandidates = [join(base, `gbrain-${uid}`), join(base, `gbrain-${uid}-${tag.slice(0, 6)}`)];
    for (const dir of dirCandidates) {
      const candidate = join(dir, `w-${tag}.sock`);
      const byteLen = Buffer.byteLength(candidate, 'utf8');
      if (byteLen <= RELAY_V2_MAX_UDS_PATH_BYTES) {
        candidates.push({ dir, candidate, byteLen });
      }
    }
  }
  if (!opts.ensureDir) {
    // Prefer an existing live socket among fallback candidates before defaulting to the first candidate.
    for (const c of candidates) {
      if (existsSync(c.candidate)) {
        return { socketPath: c.candidate, usedFallback: true, requestedPath, byteLength: c.byteLen };
      }
    }
  }
  let lastDirErr: unknown = null;
  for (const c of candidates) {
    if (opts.ensureDir) {
      try {
        ensureVerifiedUdsDir(c.dir, 'relay v2 fallback UDS directory');
      } catch (err) {
        lastDirErr = err;
        continue;
      }
    }
    return {
      socketPath: c.candidate,
      usedFallback: true,
      requestedPath,
      byteLength: c.byteLen,
    };
  }
  if (lastDirErr instanceof Error) throw lastDirErr;

  throw new RelayV2StoreSecurityError(
    `Unable to construct a <= ${RELAY_V2_MAX_UDS_PATH_BYTES}-byte Unix socket path for ${requestedPath}`,
  );
}

export interface LocalUdsWorkerGrantResult {
  grant: RelayV2GrantRecord;
  secretPath: string;
  token: string;
  targetId: string;
  created: boolean;
}

/**
 * Read a mode-0600 Relay v2 worker secret file (refusing symlinks, hardlinks,
 * wrong owner, or loose group/other permissions).
 */
export function readPrivateWorkerSecretFile(secretPath: string): string {
  const abs = resolve(secretPath);
  assertPrivateFile(abs, 'relay v2 worker secret file');
  const raw = readFileSync(abs, 'utf8').trim();
  if (!V2_BEARER_TOKEN_RE.test(raw)) {
    throw new RelayV2StoreSecurityError(
      `Relay v2 worker secret file must contain a valid ${RELAY_V2_TOKEN_PREFIX}* token: ${abs}`,
    );
  }
  return raw;
}

/**
 * Auto-seed (or reuse) the mode-0600 <GBRAIN_HOME>/relay/worker-v2.secret file
 * and its corresponding local_uds worker grant (token_sha256 = sha256(secret))
 * bound to targetId inside relay-v2.sqlite.
 */
export function ensureLocalUdsWorkerSecretAndGrant(
  store: RelayV2Store,
  opts: {
    env?: Record<string, string | undefined>;
    secretPath?: string;
    targetId?: string;
    now?: Date;
  } = {},
): LocalUdsWorkerGrantResult {
  const env = opts.env ?? process.env;
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const targetId = opts.targetId ?? RELAY_V2_LOCAL_UDS_TARGET_ID;
  const secretPath = resolve(opts.secretPath ?? resolveDefaultRelayV2SecretPath(env));

  if (existsSync(secretPath)) {
    assertPrivateFile(secretPath, 'relay v2 worker secret file');
    const raw = readFileSync(secretPath, 'utf8').trim();
    if (!V2_BEARER_TOKEN_RE.test(raw)) {
      throw new RelayV2StoreSecurityError(`Refusing to overwrite unrecognized file at --secret-path: ${secretPath}`);
    }
    const existingGrant = store.getGrantByTokenHash(hashRelayV2Token(raw));
    if (
      existingGrant &&
      existingGrant.role === 'worker' &&
      existingGrant.bound_target_id === targetId &&
      existingGrant.revoked_at === null &&
      Date.parse(existingGrant.expires_at) > nowMs + 60_000
    ) {
      return {
        grant: existingGrant,
        secretPath,
        token: raw,
        targetId,
        created: false,
      };
    }
    if (existingGrant && (existingGrant.role !== 'worker' || existingGrant.bound_target_id !== targetId)) {
      throw new RelayV2StoreSecurityError(
        `Refusing to overwrite active/mismatched Relay v2 grant token file (role=${existingGrant.role}, target=${existingGrant.bound_target_id ?? 'none'}): ${secretPath}`,
      );
    }
    if (!existingGrant) {
      throw new RelayV2StoreSecurityError(
        `Refusing to overwrite Relay v2 token file belonging to another database or unknown grant: ${secretPath}`,
      );
    }
    // Expired or revoked local UDS worker token for this exact targetId in this store: safe to rotate.
    unlinkSync(secretPath);
  }

  const minted = mintRelayV2BearerToken();
  const writtenPath = writePrivateTokenFile(secretPath, `${minted.token}\n`, { overwrite: false });
  try {
    const grant = store.createGrant({
      principal_id: 'system:local-uds-worker',
      label: `local_uds:${targetId}`,
      role: 'worker',
      token_sha256: minted.token_sha256,
      require_route: 'loopback',
      bound_target_id: targetId,
      max_isolation_level: 'same_uid_advisory',
      worker_trust_tier: 'owner_only',
      scopes: ['worker:exec'],
      allowed_targets: [targetId],
      allowed_harnesses: ['*'],
      created_at: now.toISOString(),
      expires_at: new Date(nowMs + 365 * 86_400_000).toISOString(),
    });
    return {
      grant,
      secretPath: writtenPath,
      token: minted.token,
      targetId,
      created: true,
    };
  } catch (err) {
    try {
      unlinkSync(writtenPath);
    } catch { // silent-read-ok: best-effort cleanup of newly written worker secret on DB error
    }
    throw err;
  }
}

export interface WorkerUdsServerOptions {
  socketPath?: string;
  env?: Record<string, string | undefined>;
  maxBodyBytes?: number;
  idleTimeoutSeconds?: number;
  handle(
    req: Request,
    peerIp: string | null,
    peerPort?: number,
    serverRef?: RelayV2HttpServerRef,
  ): Promise<Response>;
}

export interface WorkerUdsServerHandle {
  socketPath: string;
  usedFallback: boolean;
  stop(): Promise<void>;
}

const JSON_ERR_HEADERS = {
  'content-type': 'application/json',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

/**
 * Start a mode-0600 Unix-domain HTTP listener inside a verified mode-0700 dir
 * for local worker <-> Core RPC.
 */
function assertNoLiveSocketOwner(socketPath: string): void {
  const pidFile = socketPath + '.pid';
  const sockSt = lstatOrNull(socketPath);
  if (!sockSt) return;
  const pidSt = lstatOrNull(pidFile);
  if (pidSt && !pidSt.isSymbolicLink() && pidSt.isFile()) {
    try {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        process.kill(pid, 0);
        throw new RelayV2StoreSecurityError(`Refusing to unlink live Relay v2 worker UDS socket owned by pid ${pid}: ${socketPath}`);
      }
    } catch (err) {
      if (err instanceof RelayV2StoreSecurityError) throw err;
      // ESRCH means prior owner exited -> stale socket safe to clear.
    }
  }
}

export function startWorkerUdsServer(opts: WorkerUdsServerOptions): WorkerUdsServerHandle {
  const resolved = resolveWorkerUdsPath({
    env: opts.env,
    socketPath: opts.socketPath,
    ensureDir: true,
  });
  assertNoLiveSocketOwner(resolved.socketPath);
  clearStaleSocket(resolved.socketPath);

  const prevMask = process.platform !== 'win32' && typeof process.umask === 'function' ? process.umask(0o077) : null;
  let server: ReturnType<typeof Bun.serve>;
  try {
    const udsServeOpts = {
      unix: resolved.socketPath,
      // bun-types omits idleTimeout from the unix overload, but Bun 1.4.4 honors it at runtime (default 10s aborts 15s /worker/pull long-polls).
      idleTimeout: opts.idleTimeoutSeconds ?? 35,
      maxRequestBodySize: opts.maxBodyBytes ?? 1024 * 1024,
      fetch: (req: Request, srv: { timeout: (r: Request, s: number) => void }) =>
        opts.handle(req, '127.0.0.1', undefined, {
          timeout: (r, sec) => srv.timeout(r, sec),
        }),
      error: () =>
        new Response(JSON.stringify({ error: 'internal_error', code: 'internal_error' }), {
          status: 500,
          headers: JSON_ERR_HEADERS,
        }),
    };
    server = Bun.serve(udsServeOpts as unknown as Parameters<typeof Bun.serve>[0]);
  } finally {
    if (prevMask !== null) process.umask(prevMask);
  }

  let boundIno: number | bigint | null = null;
  const pidFile = resolved.socketPath + '.pid';
  try {
    chmodSync(resolved.socketPath, 0o600);
    assertPrivateWorkerSocket(resolved.socketPath);
    boundIno = lstatOrNull(resolved.socketPath)?.ino ?? null;
    try {
      writeFileSync(pidFile, String(process.pid) + '\n', { mode: 0o600 });
    } catch { // silent-read-ok: advisory pid file best-effort
    }
  } catch (err) {
    void server.stop(true);
    try {
      clearStaleSocket(resolved.socketPath);
    } catch { // silent-read-ok: cleanup best-effort after socket verification failure
    }
    throw err;
  }

  let stopped = false;
  return {
    socketPath: resolved.socketPath,
    usedFallback: resolved.usedFallback,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      await server.stop(true);
      try {
        const curSt = lstatOrNull(resolved.socketPath);
        if (curSt && (boundIno === null || curSt.ino === boundIno)) {
          clearStaleSocket(resolved.socketPath);
          if (lstatOrNull(pidFile)?.isFile()) unlinkSync(pidFile);
        }
      } catch { // silent-read-ok: socket may already have been unlinked on shutdown
      }
    },
  };
}

export interface UdsHttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Send one HTTP request over a verified mode-0600 local Unix-domain socket.
 * Uses node:http so Host, timeouts, and AbortSignal teardown are deterministic.
 */
export async function sendWorkerUdsRequest(
  socketPath: string,
  opts: {
    method: 'GET' | 'POST';
    path: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxResponseBytes?: number;
  },
): Promise<UdsHttpResponse> {
  assertPrivateWorkerSocket(socketPath);
  const bodyBuf = opts.body !== undefined ? Buffer.from(opts.body, 'utf8') : Buffer.alloc(0);
  const maxRespBytes = opts.maxResponseBytes ?? 2 * 1024 * 1024;
  const reqHeaders: Record<string, string> = {
    host: 'localhost',
    ...(opts.headers ?? {}),
    ...(opts.method === 'POST' ? { 'content-length': String(bodyBuf.byteLength) } : {}),
  };

  return await new Promise<UdsHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false;
    const finish = (err: Error | null, res?: UdsHttpResponse): void => {
      if (settled) return;
      settled = true;
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (err) rejectPromise(err);
      else resolvePromise(res!);
    };

    const req = httpRequest(
      {
        socketPath,
        method: opts.method,
        path: opts.path,
        headers: reqHeaders,
        timeout: opts.timeoutMs ?? 25_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > maxRespBytes) {
            req.destroy();
            finish(new Error(`UDS response exceeded ${maxRespBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === 'string') outHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v)) outHeaders[k.toLowerCase()] = v.join(', ');
          }
          finish(null, {
            status: res.statusCode ?? 0,
            headers: outHeaders,
            body: Buffer.concat(chunks, total).toString('utf8'),
          });
        });
        res.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      },
    );

    const onAbort = (): void => {
      req.destroy(new Error('UDS request aborted'));
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        req.destroy();
        finish(new Error('UDS request aborted'));
        return;
      }
      opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    req.on('timeout', () => {
      req.destroy();
      finish(new Error('UDS request timed out'));
    });
    req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
    if (bodyBuf.byteLength > 0) req.write(bodyBuf);
    req.end();
  });
}
