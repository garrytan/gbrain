/**
 * Filesystem path resolution and hardened mode-0600/0700 file utilities for
 * GBrain Agent Relay v2.
 *
 * Strictly self-contained inside src/relay-session/ (zero imports from
 * src/relay/). All paths honor GBRAIN_HOME, keep worktrees strictly outside
 * <GBRAIN_HOME>/relay/, and enforce owner-only permissions without silent
 * chmod on pre-existing loose files.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { flushDirectory, publishExclusive } from '../core/fs-durable.ts';

export class RelayV2StoreSecurityError extends Error {
  readonly code = 'relay_store_security_error' as const;
  constructor(message: string) {
    super(message);
    this.name = 'RelayV2StoreSecurityError';
  }
}

export function resolveGbrainHomeForRelayV2(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_HOME || join(homedir(), '.gbrain');
}

export function resolveDefaultRelayV2Dir(env: Record<string, string | undefined> = process.env): string {
  return join(resolveGbrainHomeForRelayV2(env), 'relay');
}

export function resolveDefaultRelayV2DbPath(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_RELAY_V2_DB_PATH || join(resolveDefaultRelayV2Dir(env), 'relay-v2.sqlite');
}

export function resolveDefaultRelayV2SocketPath(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_RELAY_V2_SOCKET_PATH || join(resolveDefaultRelayV2Dir(env), 'worker-v2.sock');
}

export function resolveDefaultRelayV2SecretPath(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_RELAY_V2_SECRET_PATH || join(resolveDefaultRelayV2Dir(env), 'worker-v2.secret');
}

export function resolveDefaultRelayV2OperatorTokenPath(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_RELAY_V2_OPERATOR_TOKEN_PATH || join(resolveDefaultRelayV2Dir(env), 'operator-v2.token');
}

export function resolveDefaultRelayV2ConfigPath(env: Record<string, string | undefined> = process.env): string {
  return env.GBRAIN_RELAY_V2_CONFIG_PATH || join(resolveDefaultRelayV2Dir(env), 'worker-v2.config.json');
}

/**
 * Isolated handoff worktrees MUST live in a sibling directory
 * (<GBRAIN_HOME>/relay-worktrees/<session_id>/), NEVER inside <GBRAIN_HOME>/relay/.
 */
function isSameOrDescendantPath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export function assertWorktreeRootOutsideRelayDir(worktreeRoot: string, relayDir: string): void {
  const canonRoot = canonicalPathOrParent(worktreeRoot);
  const canonRelay = canonicalPathOrParent(relayDir);
  if (isSameOrDescendantPath(canonRelay, canonRoot) || isSameOrDescendantPath(canonRoot, canonRelay)) {
    throw new RelayV2StoreSecurityError(
      `Refusing Relay v2 worktree root inside or overlapping relay directory: worktree=${canonRoot}, relay=${canonRelay}`,
    );
  }
}

export function resolveDefaultRelayV2WorktreeRoot(env: Record<string, string | undefined> = process.env): string {
  const relayDir = resolveDefaultRelayV2Dir(env);
  const root = env.GBRAIN_RELAY_V2_WORKTREE_ROOT || join(resolveGbrainHomeForRelayV2(env), 'relay-worktrees');
  assertWorktreeRootOutsideRelayDir(root, relayDir);
  return root;
}

export function resolveRelayV2CoreUrl(env: Record<string, string | undefined> = process.env): string | undefined {
  const val = env.GBRAIN_RELAY_V2_CORE_URL?.trim();
  return val ? val : undefined;
}

export function resolveRelayV2TokenFile(env: Record<string, string | undefined> = process.env): string | undefined {
  const val = env.GBRAIN_RELAY_V2_TOKEN_FILE?.trim();
  return val ? val : undefined;
}

export function resolveV1CandidateDbPaths(
  targetDbPath: string,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const out = new Set<string>();
  const resolvedTarget = resolve(targetDbPath);
  if (env.GBRAIN_RELAY_DB_PATH) out.add(resolve(env.GBRAIN_RELAY_DB_PATH));
  out.add(resolve(join(resolveDefaultRelayV2Dir(env), 'relay.sqlite')));
  out.add(resolve(join(dirname(resolvedTarget), 'relay.sqlite')));
  return [...out];
}

export function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Resolve the deepest existing ancestor via realpathSync so symlinked parent
 * directories cannot bypass path-alias guards even before the leaf exists.
 */
export function canonicalPathOrParent(inputPath: string): string {
  const abs = resolve(inputPath);
  try {
    return realpathSync(abs);
  } catch {
    // Walk upward until an existing ancestor can be canonicalized.
    const parts: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      parts.unshift(relative(parent, cur));
      cur = parent;
      try {
        const realCur = realpathSync(cur);
        return join(realCur, ...parts);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function assertOwnerOnly(st: Stats, what: string, path: string): void {
  if (process.platform === 'win32') return;
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} owned by another user: ${path}`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new RelayV2StoreSecurityError(
      `Refusing ${what} readable or writable by group/other (mode ${(st.mode & 0o777).toString(8)}): ${path}`,
    );
  }
}

/** Refuse unless path is a regular, non-symlink file owned by this user at mode 0600 or stricter. */
export function assertPrivateFile(path: string, what: string): void {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} that is a symlink: ${path}`);
  }
  if (!st.isFile()) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} that is not a regular file: ${path}`);
  }
  if (st.nlink > 1) {
    throw new RelayV2StoreSecurityError(
      `Refusing ${what} with multiple hard links (nlink=${st.nlink}): ${path}`,
    );
  }
  assertOwnerOnly(st, what, path);
}

/** Create dir at mode 0700, or verify an existing dir is a non-symlink directory private to this user. */
export function ensurePrivateDir(dir: string, what = 'relay v2 directory'): void {
  if (!lstatOrNull(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} that is a symlink: ${dir}`);
  }
  if (!st.isDirectory()) {
    throw new RelayV2StoreSecurityError(`Refusing ${what} that is not a directory: ${dir}`);
  }
  assertOwnerOnly(st, what, dir);
}

/** Create path exclusively at mode 0600 (regardless of umask). Returns false if already present. */
export function createPrivateFile(path: string, content = ''): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    fchmodSync(fd, 0o600);
    if (content !== '') {
      writeSync(fd, content);
      fsyncSync(fd);
    }
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Write a sensitive token file at mode 0600 (never touching disk with loose
 * permissions, refusing symlinks).
 */
export function writePrivateTokenFile(
  filePath: string,
  content: string,
  opts: { overwrite?: boolean } = {},
): string {
  const abs = resolve(filePath);
  const parent = dirname(abs);
  if (!lstatOrNull(parent)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
  } else {
    const parentSt = lstatSync(parent);
    if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
      throw new RelayV2StoreSecurityError(`Refusing token file inside non-directory or symlink parent: ${parent}`);
    }
    if (process.platform !== 'win32') {
      const groupOrOtherWritable = (parentSt.mode & 0o022) !== 0;
      const isSticky = (parentSt.mode & 0o1000) !== 0;
      if (groupOrOtherWritable && !isSticky) {
        throw new RelayV2StoreSecurityError(
          `Refusing token file inside non-sticky shared-writable directory (mode ${(parentSt.mode & 0o7777).toString(8)}): ${parent}`,
        );
      }
    }
  }
  const existing = lstatOrNull(abs);
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new RelayV2StoreSecurityError(`Refusing token file target that is a symlink or non-file: ${abs}`);
    }
    if (!opts.overwrite) {
      throw new RelayV2StoreSecurityError(`Refusing to overwrite existing token file: ${abs}`);
    }
    assertOwnerOnly(existing, 'token file', abs);
  }

  const tmpPath = join(parent, `.relay-v2-tok-${randomBytes(8).toString('hex')}.tmp`);
  const fd = openSync(tmpPath, 'wx', 0o600);
  try {
    fchmodSync(fd, 0o600);
    writeSync(fd, content);
    fsyncSync(fd);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore close error on cleanup
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  closeSync(fd);
  try {
    // A disk without file permissions can't keep the token private; say so before it has its name.
    assertPrivateFile(tmpPath, 'relay v2 token file');
    if (opts.overwrite) {
      renameSync(tmpPath, abs);
    } else {
      // No-clobber publication: fails with EEXIST if another writer raced us.
      publishExclusive(tmpPath, abs);
      rmSync(tmpPath, { force: true });
    }
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new RelayV2StoreSecurityError(`Refusing to overwrite existing token file: ${abs}`);
    }
    throw err;
  }
  flushDirectory(dirname(abs), { bestEffort: true });
  assertPrivateFile(abs, 'relay v2 token file');
  return abs;
}

/** Verify any existing SQLite WAL sidecars beside dbPath are also mode-0600 owner-only. */
export function assertPrivateSidecars(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    if (lstatOrNull(dbPath + suffix)) {
      assertPrivateFile(dbPath + suffix, `relay v2 database ${suffix.slice(1)} file`);
    }
  }
}

/** Remove a stale Unix-domain socket only if it is an owner-only socket file. */
export function clearStaleSocket(socketPath: string): boolean {
  if (!isAbsolute(socketPath)) {
    throw new RelayV2StoreSecurityError(`Socket path must be absolute: ${socketPath}`);
  }
  const st = lstatOrNull(socketPath);
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new RelayV2StoreSecurityError(`Refusing to clear non-socket path: ${socketPath}`);
  }
  assertOwnerOnly(st, 'relay v2 socket', socketPath);
  unlinkSync(socketPath);
  return true;
}
