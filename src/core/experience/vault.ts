/**
 * Immutable local experience vault storage, independent local HMAC key custody (E4),
 * streaming zstd decompression-bomb guard (64 MiB / <=100:1 ratio), and capture cursors.
 *
 * Stored strictly inside <gbrain_home>/experience-vault/v1 via LocalStorage({ privateMode: true }).
 * Zero writes to pages/chunks/facts/episode_* and zero SQL migrations.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, rmSync, writeSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createZstdDecompress, zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';
import { opError } from '../ops/contract.ts';
import { acquireNativeLock } from '../persistence/native-lock.ts';
import { protectNewBackupPath } from '../backup/private-path.ts';
import { assertValidSourceId as validateSourceId } from '../source-id.ts';
import { StorageNotPrivateError } from '../storage.ts';
import { LocalStorage } from '../storage/local.ts';
import {
  assertNonExecutableEnvelope,
  EXPERIENCE_HARNESSES,
  isValidObservableExperienceEvent,
  parseStrictIsoTimestamp,
  RESERVED_EXPERIENCE_SOURCE_IDS,
  type ExperienceHarness,
  type ObservableExperienceEventV1,
} from './schema.ts';

export const EXPERIENCE_VAULT_SUBDIR = join('experience-vault', 'v1');
export const VAULT_HMAC_KEY_FILENAME = '.vault-hmac.key';
export const ZSTD_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024; // 64 MiB
export const ZSTD_MAX_COMPRESSION_RATIO = 100;
export const ZSTD_MIN_RATIO_CHECK_BYTES = 32 * 1024; // 32 KiB floor prevents false positives on tiny shards

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const SHARD_KEY_RE = /^([a-zA-Z0-9._-]+)\/([a-z-]+)\/(\d{4}-\d{2}-\d{2})\/seg-([0-9a-f]{16})-([0-9a-f]{24})\.ndjson\.zst$/;
const EXPERIENCE_HARNESS_SET: ReadonlySet<string> = new Set(EXPERIENCE_HARNESSES);
const SAFE_LITERAL_STREAMS: ReadonlySet<string> = new Set(['main', 'subagent']);
const SAFE_HASHED_STREAM_RE = /^s_[0-9a-f]{16,32}$/;
const SAFE_ANCHOR_RE = /^(?:seq-\d{1,12}|a_[0-9a-f]{16,32})$/;
const FORBIDDEN_RECORD_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const SESSION_ID_HASH_RE = /^[0-9a-f]{16,64}$/;
const MAX_CURSOR_FILES = 8192;
const MAX_CURSOR_PENDING_TOOL_CALLS = 512;

export function assertExperienceSourceId(sourceId: string): void {
  validateSourceId(sourceId);
  if (RESERVED_EXPERIENCE_SOURCE_IDS.has(sourceId) || sourceId.startsWith('.')) {
    throw opError(
      'invalid_params',
      'Reserved experience vault folder name cannot be used as source_id: ' + sourceId,
      'Choose a source_id other than cursors, pending-purges, _meta, or dot-prefixed names.',
    );
  }
}

export function assertExperienceHarness(harness: string): asserts harness is ExperienceHarness {
  if (typeof harness !== 'string' || !EXPERIENCE_HARNESS_SET.has(harness)) {
    throw opError(
      'invalid_params',
      'Invalid experience harness: ' + String(harness),
      'Pass a supported ExperienceHarness identifier.',
    );
  }
}

function assertExperienceSessionIdHash(sessionIdHash: string): void {
  if (typeof sessionIdHash !== 'string' || !SESSION_ID_HASH_RE.test(sessionIdHash)) {
    throw opError(
      'invalid_params',
      'Invalid experience sessionIdHash format.',
      'Pass a 16-64 character lowercase hex HMAC session hash.',
    );
  }
}

function assertVaultRootNotSymlink(vaultRoot: string): Stats | null {
  const st = tryLstatExperience(vaultRoot);
  if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) {
    throw new StorageNotPrivateError(vaultRoot, 'refusing symlinked or non-directory experience vault root');
  }
  return st;
}

export function experienceVaultRoot(home = configDir()): string {
  return join(home, EXPERIENCE_VAULT_SUBDIR);
}

export function vaultHmacKeyPath(vaultRoot: string): string {
  return join(vaultRoot, VAULT_HMAC_KEY_FILENAME);
}

export function openExperienceVaultStorage(vaultRoot: string): LocalStorage {
  assertVaultRootNotSymlink(vaultRoot);
  return new LocalStorage(vaultRoot, { privateMode: true });
}

export async function openExperienceVaultStorageAsync(vaultRoot: string): Promise<LocalStorage> {
  const rootStat = assertVaultRootNotSymlink(vaultRoot);
  if (process.platform === 'win32' && rootStat === null) {
    const abs = resolve(vaultRoot);
    const missing: string[] = [];
    let cur = abs;
    while (tryLstatExperience(cur) === null) {
      const parent = dirname(cur);
      if (parent === cur) break;
      missing.push(cur);
      cur = parent;
    }
    const ancStat = tryLstatExperience(cur);
    if (ancStat !== null) assertPrivateExperienceDirStats(cur, ancStat);
    missing.reverse();
    for (const target of missing) {
      await ensureSinglePrivateDir(target);
    }
  }
  return new LocalStorage(vaultRoot, { privateMode: true });
}

export function writeAllSync(fd: number, data: Buffer | Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    offset += writeSync(fd, data, offset, data.byteLength - offset);
  }
}

export function tryLstatExperience(target: string): Stats | null {
  try {
    return lstatSync(target);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Read a regular non-symlink file with O_NOFOLLOW + fstatSync + optional byte cap. */
export function readRegularFileNoFollow(filePath: string, maxBytes?: number): Buffer {
  const st = lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StorageNotPrivateError(filePath, 'refusing symlinked or non-regular file');
  }
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw new StorageNotPrivateError(filePath, 'refusing symlinked file');
    }
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new StorageNotPrivateError(filePath, 'refusing non-regular file');
    }
    if (maxBytes !== undefined && fst.size > maxBytes) {
      throw opError(
        'invalid_params',
        'Experience input exceeds size cap (' + fst.size + ' bytes > ' + maxBytes + ' bytes).',
        'Split or bound the input before reading.',
      );
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (maxBytes !== undefined && total > maxBytes) {
        throw opError(
          'invalid_params',
          'Experience input exceeds size cap (' + total + ' bytes > ' + maxBytes + ' bytes).',
          'Split or bound the input before reading.',
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

const inProcessLockChains = new Map<string, Promise<void>>();

/**
 * Serialize both in-process async callers and cross-process OS writers on one
 * stable lockfile using an in-process FIFO queue + async kernel acquireNativeLock.
 */
export async function withExperienceLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  timeoutMs = 15_000,
): Promise<T> {
  const absLockPath = resolve(lockPath);
  const prev = inProcessLockChains.get(absLockPath) ?? Promise.resolve();
  let releaseQueue!: () => void;
  const mine = new Promise<void>((r) => { releaseQueue = r; });
  const tail = prev.then(() => mine, () => mine);
  inProcessLockChains.set(absLockPath, tail);
  await prev;
  try {
    const osLock = await acquireNativeLock(absLockPath, { timeoutMs });
    if (!osLock) {
      throw opError('lock_busy', 'Experience vault lock busy: ' + absLockPath, 'Retry once the active writer finishes.');
    }
    try {
      return await fn();
    } finally {
      await osLock.release();
    }
  } finally {
    releaseQueue();
    if (inProcessLockChains.get(absLockPath) === tail) inProcessLockChains.delete(absLockPath);
  }
}

function assertPrivateExperienceDirStats(target: string, st: Stats): void {
  if (st.isSymbolicLink()) {
    throw new StorageNotPrivateError(target, 'refusing symlinked experience directory');
  }
  if (!st.isDirectory()) {
    throw new StorageNotPrivateError(target, 'experience directory path is not a directory');
  }
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new StorageNotPrivateError(target, 'refusing experience directory owned by another user');
    }
    if ((st.mode & 0o002) !== 0) {
      throw new StorageNotPrivateError(target, 'refusing world-writable experience directory');
    }
    if ((st.mode & 0o020) !== 0) {
      throw new StorageNotPrivateError(target, 'refusing group-writable experience directory');
    }
  }
}

function inferVaultRootAnchor(targetDir: string): string | null {
  const norm = resolve(targetDir);
  const marker = sep + EXPERIENCE_VAULT_SUBDIR;
  const idx = norm.lastIndexOf(marker);
  if (idx === -1) return null;
  const after = idx + marker.length;
  if (after === norm.length || norm[after] === sep) {
    return norm.slice(0, after);
  }
  return null;
}

async function ensureSinglePrivateDir(dir: string): Promise<void> {
  const existing = tryLstatExperience(dir);
  if (existing !== null) {
    assertPrivateExperienceDirStats(dir, existing);
    if (process.platform !== 'win32' && (existing.mode & 0o777) !== 0o700) {
      chmodSync(dir, 0o700);
    }
    return;
  }
  const parent = dirname(dir);
  if (process.platform === 'win32') {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- staging sibling inside validated parent before atomic rename
    const staged = join(parent, '.gbrain-dir.' + randomBytes(8).toString('hex'));
    mkdirSync(staged, { mode: 0o700 });
    try {
      await protectNewBackupPath(staged, 'directory');
      renameSync(staged, dir);
      flushDirectory(parent, { bestEffort: true });
    } catch (err) {
      rmSync(staged, { recursive: true, force: true });
      const raced = tryLstatExperience(dir);
      if (raced === null) throw err;
      assertPrivateExperienceDirStats(dir, raced);
    }
    return;
  }
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    const raced = tryLstatExperience(dir);
    if (raced === null) throw err;
    assertPrivateExperienceDirStats(dir, raced);
    if ((raced.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    return;
  }
  const created = tryLstatExperience(dir);
  if (created === null) {
    throw new StorageNotPrivateError(dir, 'experience directory disappeared after creation');
  }
  assertPrivateExperienceDirStats(dir, created);
  if ((created.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  flushDirectory(parent, { bestEffort: true });
}

/** Ensure a private vault subdirectory exists with owner-only permissions, validating every segment from vaultRoot down (no symlink escapes). */
export async function ensurePrivateExperienceDir(dir: string, vaultRoot?: string): Promise<void> {
  const absDir = resolve(dir);
  const anchor = vaultRoot ? resolve(vaultRoot) : inferVaultRootAnchor(absDir);
  if (anchor) {
    const rel = relative(anchor, absDir);
    if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
      throw new StorageNotPrivateError(absDir, 'experience directory escapes vault root');
    }
    await openExperienceVaultStorageAsync(anchor);
    const canonicalAnchor = realpathSync(anchor);
    let cur = anchor;
    if (rel !== '' && rel !== '.') {
      for (const part of rel.split(sep).filter(Boolean)) {
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walking validated relative segments inside vaultRoot
        cur = join(cur, part);
        await ensureSinglePrivateDir(cur);
        const realCur = realpathSync(cur);
        const realRel = relative(canonicalAnchor, realCur);
        if (realRel === '..' || realRel.startsWith('..' + sep) || isAbsolute(realRel)) {
          throw new StorageNotPrivateError(cur, 'refusing symlinked experience directory escaping vault root');
        }
      }
    }
    return;
  }
  const parent = dirname(absDir);
  if (parent !== absDir) {
    const pStat = tryLstatExperience(parent);
    if (pStat === null) {
      await ensurePrivateExperienceDir(parent);
    } else if (pStat.isSymbolicLink()) {
      throw new StorageNotPrivateError(parent, 'refusing symlinked parent experience directory');
    }
  }
  await ensureSinglePrivateDir(absDir);
}

/** Atomic durable 0600 write + fsync + directory flush inside an already-verified private dir (or external 0600 export when skipParentChmod is set). */
export async function writePrivateDurableFile(targetPath: string, content: Buffer | Uint8Array, opts?: { skipParentChmod?: boolean }): Promise<void> {
  const dir = dirname(targetPath);
  if (opts?.skipParentChmod) {
    const dirStat = tryLstatExperience(dir);
    if (dirStat === null) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new StorageNotPrivateError(dir, 'refusing symlinked or non-directory export target parent');
    }
  } else {
    await ensurePrivateExperienceDir(dir);
  }
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- sibling temp file in verified private directory
  const tmp = join(dir, '.gbrain-exp.' + randomBytes(12).toString('hex') + '.tmp');
  let renamed = false;
  try {
    if (process.platform === 'win32') {
      const emptyFd = openSync(tmp, 'wx', 0o600);
      closeSync(emptyFd);
      await protectNewBackupPath(tmp, 'file');
      const fd = openSync(tmp, 'r+');
      try {
        writeAllSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } else {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeAllSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    renameSync(tmp, targetPath);
    renamed = true;
    flushDirectory(dir);
  } finally {
    if (!renamed) rmSync(tmp, { force: true });
  }
}

/** Atomic, exclusive, fsync-durable 0600 file publish (returns true if created, false if EEXIST on regular file). */
async function writePrivateExclusiveDurableFile(targetPath: string, content: Buffer | Uint8Array): Promise<boolean> {
  const dir = dirname(targetPath);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- sibling temp file in verified private shard directory
  const tmp = join(dir, '.gbrain-shard.' + randomBytes(12).toString('hex') + '.tmp');
  try {
    if (process.platform === 'win32') {
      const emptyFd = openSync(tmp, 'wx', 0o600);
      closeSync(emptyFd);
      await protectNewBackupPath(tmp, 'file');
      const fd = openSync(tmp, 'r+');
      try {
        writeAllSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } else {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        fchmodSync(fd, 0o600);
        writeAllSync(fd, content);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    try {
      linkSync(tmp, targetPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        const existing = tryLstatExperience(targetPath);
        if (existing === null || existing.isSymbolicLink() || !existing.isFile()) {
          throw new StorageNotPrivateError(targetPath, 'refusing symlinked or non-regular existing shard');
        }
        return false;
      }
      throw err;
    }
    flushDirectory(dir);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Load or lazily generate the independent local 256-bit HMAC key at
 * <vaultRoot>/.vault-hmac.key (mode 0600). Validated through
 * LocalStorage({ privateMode: true }) so it never lands in /tmp or shared dirs.
 */
function readValidatedVaultHmacKey(keyPath: string): Buffer {
  const preStat = lstatSync(keyPath);
  if (preStat.isSymbolicLink() || !preStat.isFile()) {
    throw opError('storage_not_private', 'Vault HMAC key path is a symlink or non-regular file.', 'Remove the invalid .vault-hmac.key entry and re-initialize.', { reason: 'symlink' });
  }
  let fd: number;
  try {
    fd = openSync(keyPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'EMLINK') {
      throw opError('storage_not_private', 'Vault HMAC key path is a symlink.', 'Remove the symlinked .vault-hmac.key entry and re-initialize.', { reason: 'symlink' });
    }
    throw err;
  }
  let raw: Buffer;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw opError('storage_not_private', 'Vault HMAC key path is not a regular file.', 'Remove the invalid .vault-hmac.key entry and re-initialize.', { reason: 'symlink' });
    }
    if (process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && fst.uid !== process.getuid()) {
        throw opError('storage_not_private', 'Vault HMAC key is owned by another user.', 'Ensure .vault-hmac.key is owned by the current user with mode 0600.', { reason: 'not_owner' });
      }
      if ((fst.mode & 0o077) !== 0) {
        throw opError('storage_not_private', 'Vault HMAC key permissions must be owner-only (0600).', 'Run chmod 600 on .vault-hmac.key.', { reason: 'world_writable' });
      }
    }
    if (fst.size > 1024) {
      throw opError('experience_shard_corrupt', 'Vault HMAC key file is malformed.', 'Restore .vault-hmac.key from a verified backup or re-initialize the experience vault.', { reason: 'checksum_mismatch' });
    }
    const buf = Buffer.allocUnsafe(1025);
    const bytesRead = readSync(fd, buf, 0, buf.length, 0);
    if (bytesRead > 1024) {
      throw opError('experience_shard_corrupt', 'Vault HMAC key file is malformed.', 'Restore .vault-hmac.key from a verified backup or re-initialize the experience vault.', { reason: 'checksum_mismatch' });
    }
    raw = buf.subarray(0, bytesRead);
  } finally {
    closeSync(fd);
  }
  const hex = raw.toString('utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(hex)) {
    throw opError('experience_shard_corrupt', 'Vault HMAC key file is malformed.', 'Restore .vault-hmac.key from a verified backup or re-initialize the experience vault.', { reason: 'checksum_mismatch' });
  }
  return Buffer.from(hex, 'hex');
}

export async function loadOrCreateVaultHmacKey(vaultRoot: string): Promise<Buffer> {
  // Validate private root permissions/ownership/symlinks (and apply Windows owner-only ACLs) first.
  await openExperienceVaultStorageAsync(vaultRoot);
  const keyPath = vaultHmacKeyPath(vaultRoot);
  if (tryLstatExperience(keyPath) !== null) return readValidatedVaultHmacKey(keyPath);

  return withExperienceLock(keyPath + '.lock', async () => {
    if (tryLstatExperience(keyPath) !== null) return readValidatedVaultHmacKey(keyPath);
    const generated = randomBytes(32);
    const hexPayload = Buffer.from(generated.toString('hex') + '\n', 'utf8');
    // Stage fully populated + fsynced + 0600 file before atomic linkSync so no concurrent reader ever sees 0 bytes.
    const tmp = join(vaultRoot, '.vault-hmac.' + randomBytes(12).toString('hex') + '.tmp');
    try {
      if (process.platform === 'win32') {
        const emptyFd = openSync(tmp, 'wx', 0o600);
        closeSync(emptyFd);
        await protectNewBackupPath(tmp, 'file');
        const fd = openSync(tmp, 'r+');
        try {
          writeAllSync(fd, hexPayload);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      } else {
        const fd = openSync(tmp, 'wx', 0o600);
        try {
          fchmodSync(fd, 0o600);
          writeAllSync(fd, hexPayload);
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      try {
        linkSync(tmp, keyPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
          return readValidatedVaultHmacKey(keyPath);
        }
        throw err;
      }
      flushDirectory(vaultRoot);
      return generated;
    } finally {
      rmSync(tmp, { force: true });
    }
  }, 15_000);
}

export function hashExperienceSessionId(hmacKey: Buffer, harness: ExperienceHarness, rawSessionId: string): string {
  return createHmac('sha256', hmacKey)
    .update('session:' + harness + ':' + rawSessionId)
    .digest('hex')
    .slice(0, 24);
}

export function hashExperienceOpaqueToken(
  hmacKey: Buffer,
  domain: 'anchor' | 'stream',
  sessionIdHash: string,
  raw: string,
): string {
  return createHmac('sha256', hmacKey)
    .update(domain + ':' + sessionIdHash + ':' + raw)
    .digest('hex')
    .slice(0, 20);
}

export function deriveExperienceEventId(
  hmacKey: Buffer,
  opts: { harness: ExperienceHarness; sessionIdHash: string; stream: string; anchor: string; dedupKey: string },
): string {
  const sess16 = opts.sessionIdHash.slice(0, 16);
  const safeStream = SAFE_LITERAL_STREAMS.has(opts.stream) || SAFE_HASHED_STREAM_RE.test(opts.stream)
    ? opts.stream
    : 's_' + createHmac('sha256', hmacKey).update('stream:' + opts.sessionIdHash + ':' + opts.stream).digest('hex').slice(0, 20);
  const safeAnchor = SAFE_ANCHOR_RE.test(opts.anchor)
    ? opts.anchor
    : 'a_' + createHmac('sha256', hmacKey).update('anchor:' + opts.sessionIdHash + ':' + opts.anchor).digest('hex').slice(0, 20);
  const mac16 = createHmac('sha256', hmacKey)
    .update('event:' + opts.dedupKey)
    .digest('hex')
    .slice(0, 16);
  return opts.harness + ':' + sess16 + ':' + safeStream + ':' + safeAnchor + ':' + mac16;
}

export const SHARD_WRITE_MAX_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;

/**
 * Standard RFC 8878 Zstandard Raw_Block frame (compression ratio ~1.00:1).
 * Used ONLY when legitimate local shard content is so repetitive that zstd
 * compresses it past 85:1 (which would otherwise trip our own 100:1 reader bomb
 * guard). Every standard zstd decoder reads it natively without weakening the
 * strict 100:1 decompression bomb guard on untrusted files.
 */
function encodeZstdRawFrame(data: Buffer): Buffer {
  const parts: Buffer[] = [Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x40])];
  const MAX_BLOCK = 128 * 1024;
  let offset = 0;
  do {
    const end = Math.min(offset + MAX_BLOCK, data.byteLength);
    const chunk = data.subarray(offset, end);
    const isLast = end >= data.byteLength ? 1 : 0;
    const hdr = (chunk.byteLength << 3) | isLast;
    parts.push(Buffer.from([hdr & 0xff, (hdr >> 8) & 0xff, (hdr >> 16) & 0xff]));
    if (chunk.byteLength > 0) parts.push(chunk);
    offset = end;
  } while (offset < data.byteLength);
  return Buffer.concat(parts);
}

export function splitEventsForShardCap(
  events: readonly ObservableExperienceEventV1[],
  maxBytes = SHARD_WRITE_MAX_UNCOMPRESSED_BYTES,
): ObservableExperienceEventV1[][] {
  if (events.length === 0) return [];
  const chunks: ObservableExperienceEventV1[][] = [];
  let cur: ObservableExperienceEventV1[] = [];
  let curBytes = 0;
  for (const ev of events) {
    assertNonExecutableEnvelope(ev as unknown as Record<string, unknown>);
    const evBytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 1;
    if (cur.length > 0 && curBytes + evBytes > maxBytes) {
      chunks.push(cur);
      cur = [];
      curBytes = 0;
    }
    cur.push(ev);
    curBytes += evBytes;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

export function compressShardEvents(events: readonly ObservableExperienceEventV1[]): { ndjson: Buffer; compressed: Buffer; sha256: string } {
  const lines: string[] = [];
  for (const event of events) {
    assertNonExecutableEnvelope(event as unknown as Record<string, unknown>);
    lines.push(JSON.stringify(event));
  }
  const ndjson = Buffer.from(lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  if (ndjson.byteLength > ZSTD_MAX_DECOMPRESSED_BYTES) {
    throw opError(
      'experience_shard_corrupt',
      'Experience shard uncompressed payload (' + ndjson.byteLength + ' bytes) exceeds reader limit (' + ZSTD_MAX_DECOMPRESSED_BYTES + ' bytes).',
      'Split large sessions across smaller shards before writing.',
      { reason: 'oversized_shard_write' },
    );
  }
  const sha256 = createHash('sha256').update(ndjson).digest('hex');
  let compressed: Buffer = Buffer.from(zstdCompressSync(ndjson));
  // Guarantee every locally written shard passes our own 100:1 bomb-guard reader.
  const safeMaxRatio = ZSTD_MAX_COMPRESSION_RATIO * 0.85;
  if (ndjson.byteLength >= ZSTD_MIN_RATIO_CHECK_BYTES && ndjson.byteLength / Math.max(1, compressed.byteLength) > safeMaxRatio) {
    compressed = encodeZstdRawFrame(ndjson);
  }
  return { ndjson, compressed, sha256 };
}

export interface DecompressGuardOpts {
  maxDecompressedBytes?: number;
  maxRatio?: number;
  minRatioCheckBytes?: number;
}

/**
 * Streaming zstd decompressor enforcing both maxDecompressedBytes (default 64 MiB)
 * and max compression ratio (default <= 100:1 above 32 KiB) before buffering.
 */
function hasValidZstdMagic(buf: Uint8Array): boolean {
  if (buf.byteLength < 4) return false;
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  const b2 = buf[2]!;
  const b3 = buf[3]!;
  const isStandardFrame = b0 === 0x28 && b1 === 0xb5 && b2 === 0x2f && b3 === 0xfd;
  const isSkippableFrame = (b0 & 0xf0) === 0x50 && b1 === 0x2a && b2 === 0x4d && b3 === 0x18;
  return isStandardFrame || isSkippableFrame;
}

function verifyZstdFrameComplete(compressed: Uint8Array, expectedBytes: number, label: string): void {
  const bunRuntime = (globalThis as { Bun?: { zstdDecompressSync?: (data: Uint8Array) => Uint8Array } }).Bun;
  try {
    const verified = typeof bunRuntime?.zstdDecompressSync === 'function'
      ? bunRuntime.zstdDecompressSync(compressed)
      : zstdDecompressSync(compressed);
    if (verified.byteLength !== expectedBytes) {
      throw new Error('streamed length (' + expectedBytes + ') disagreed with verified frame length (' + verified.byteLength + ')');
    }
  } catch (err) {
    throw opError(
      'experience_shard_corrupt',
      'Experience shard ' + label + ' contains an incomplete or truncated zstd frame: ' + (err instanceof Error ? err.message : String(err)),
      'Restore the corrupted experience shard from a verified backup.',
      { reason: 'invalid_zstd' },
    );
  }
}

export async function decompressZstdBounded(
  compressed: Buffer | Uint8Array,
  label: string,
  opts: DecompressGuardOpts = {},
): Promise<Buffer> {
  if (!hasValidZstdMagic(compressed)) {
    throw opError(
      'experience_shard_corrupt',
      'Experience shard ' + label + ' is empty or missing a valid zstd frame magic header.',
      'Restore the corrupted experience shard from a verified backup.',
      { reason: 'invalid_zstd' },
    );
  }
  const maxBytes = opts.maxDecompressedBytes ?? ZSTD_MAX_DECOMPRESSED_BYTES;
  const maxRatio = opts.maxRatio ?? ZSTD_MAX_COMPRESSION_RATIO;
  const minRatioBytes = opts.minRatioCheckBytes ?? ZSTD_MIN_RATIO_CHECK_BYTES;
  const compressedBytes = Math.max(1, compressed.byteLength);

  const streamed = await new Promise<Buffer>((resolvePromise, rejectPromise) => {
    const decoder = createZstdDecompress();
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const fail = (reason: 'decompression_bomb' | 'invalid_zstd', message: string) => {
      if (settled) return;
      settled = true;
      try { decoder.destroy(); } catch { /* ignore */ }
      rejectPromise(opError('experience_shard_corrupt', message, 'Restore the corrupted experience shard from a verified backup.', { reason }));
    };

    decoder.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.byteLength;
      if (total > maxBytes) {
        fail('decompression_bomb', 'Experience shard ' + label + ' exceeded maxDecompressedBytes (' + maxBytes + ' bytes).');
        return;
      }
      if (total >= minRatioBytes && total / compressedBytes > maxRatio) {
        fail('decompression_bomb', 'Experience shard ' + label + ' exceeded max zstd compression ratio (' + maxRatio + ':1).');
        return;
      }
      chunks.push(Buffer.from(chunk));
    });

    decoder.on('error', (err: Error) => {
      fail('invalid_zstd', 'Experience shard ' + label + ' failed zstd decompression: ' + err.message);
    });

    decoder.on('end', () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks, total));
    });

    decoder.end(Buffer.from(compressed));
  });

  // Streaming guards above already bound output size and compression ratio before buffering;
  // verify strict frame completeness because Bun 1.4.x createZstdDecompress can emit end on truncated frames.
  verifyZstdFrameComplete(compressed, streamed.byteLength, label);
  return streamed;
}

export interface WrittenShardResult {
  key: string;
  sha256: string;
  compressedBytes: number;
  eventCount: number;
  deduplicated: boolean;
}

export async function writeExperienceShard(
  vaultRoot: string,
  opts: { sourceId: string; harness: ExperienceHarness; day: string; sessionIdHash: string; events: readonly ObservableExperienceEventV1[] },
): Promise<WrittenShardResult> {
  assertExperienceSourceId(opts.sourceId);
  assertExperienceHarness(opts.harness);
  assertExperienceSessionIdHash(opts.sessionIdHash);
  if (!DAY_RE.test(opts.day) || parseStrictIsoTimestamp(opts.day) === null) {
    throw opError('invalid_params', 'Invalid experience shard day: ' + opts.day, 'Pass a valid YYYY-MM-DD UTC date (0001..9999).');
  }
  for (const ev of opts.events) {
    if (!isValidObservableExperienceEvent(ev) || ev.source_id !== opts.sourceId || ev.harness !== opts.harness) {
      throw opError(
        'invalid_params',
        'Experience shard contains an invalid event or source_id/harness mismatch.',
        'Ensure every event conforms to ObservableExperienceEventV1 and matches shard sourceId and harness.',
      );
    }
  }
  await openExperienceVaultStorageAsync(vaultRoot);
  const { compressed, sha256 } = compressShardEvents(opts.events);
  const sess16 = opts.sessionIdHash.slice(0, 16);
  const sha24 = sha256.slice(0, 24);
  const key = opts.sourceId + '/' + opts.harness + '/' + opts.day + '/seg-' + sess16 + '-' + sha24 + '.ndjson.zst';
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- sourceId, harness, day, sess16, and sha24 are strictly validated above
  const shardDir = join(resolve(vaultRoot), opts.sourceId, opts.harness, opts.day);
  await ensurePrivateExperienceDir(shardDir, vaultRoot);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- canonical validated filename inside verified private shardDir
  const shardPath = join(shardDir, 'seg-' + sess16 + '-' + sha24 + '.ndjson.zst');
  const created = await writePrivateExclusiveDurableFile(shardPath, compressed);
  return { key, sha256, compressedBytes: compressed.byteLength, eventCount: opts.events.length, deduplicated: !created };
}

export async function readExperienceShard(
  vaultRoot: string,
  key: string,
  opts: DecompressGuardOpts = {},
): Promise<ObservableExperienceEventV1[]> {
  const parsedKey = parseShardKey(key);
  if (!parsedKey) {
    throw opError('experience_shard_corrupt', 'Experience shard key is invalid: ' + key, 'Verify the shard key uses the canonical source, harness, UTC date, and seg-prefixed .ndjson.zst path format.', { reason: 'invalid_schema' });
  }
  const rootStat = assertVaultRootNotSymlink(vaultRoot);
  if (rootStat === null) {
    throw new Error('File not found in storage: ' + key);
  }
  const storage = openExperienceVaultStorage(vaultRoot);
  const maxDecomp = opts.maxDecompressedBytes ?? ZSTD_MAX_DECOMPRESSED_BYTES;
  const maxCompressed = maxDecomp + Math.ceil(maxDecomp / (128 * 1024)) * 3 + 64;
  const compressed = await storage.downloadBounded(key, maxCompressed);
  const raw = await decompressZstdBounded(compressed, key, opts);
  const actualSha24 = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  if (actualSha24 !== parsedKey.sha24) {
    throw opError('experience_shard_corrupt', 'Experience shard ' + key + ' digest does not match filename sha24.', 'Restore the tampered or corrupted shard from a verified backup.', { reason: 'checksum_mismatch' });
  }
  const text = raw.toString('utf8');
  const events: ObservableExperienceEventV1[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw opError('experience_shard_corrupt', 'Experience shard ' + key + ' contains invalid JSON.', 'Restore the corrupted shard from a verified backup.', { reason: 'invalid_json' });
    }
    if (!isValidObservableExperienceEvent(parsed)) {
      throw opError('experience_shard_corrupt', 'Experience shard ' + key + ' contains an invalid event record.', 'Restore the corrupted shard from a verified backup.', { reason: 'invalid_schema' });
    }
    if (parsed.source_id !== parsedKey.sourceId || parsed.harness !== parsedKey.harness) {
      throw opError('experience_shard_corrupt', 'Experience shard ' + key + ' contains an event whose source_id or harness disagrees with the shard key.', 'Restore the shard from a verified backup.', { reason: 'invalid_schema' });
    }
    events.push(parsed);
  }
  return events;
}

export interface ShardInfo {
  key: string;
  sourceId: string;
  harness: ExperienceHarness;
  day: string;
  month: string;
  sess16: string;
  sha24: string;
  size?: number;
}

export function parseShardKey(key: string): Omit<ShardInfo, 'size'> | null {
  const m = SHARD_KEY_RE.exec(key);
  if (!m) return null;
  const sourceId = m[1]!;
  const harness = m[2]!;
  const day = m[3]!;
  if (RESERVED_EXPERIENCE_SOURCE_IDS.has(sourceId) || sourceId.startsWith('.')) return null;
  if (!EXPERIENCE_HARNESS_SET.has(harness)) return null;
  if (parseStrictIsoTimestamp(day) === null) return null;
  return {
    key,
    sourceId,
    harness: harness as ExperienceHarness,
    day,
    month: day.slice(0, 7),
    sess16: m[4]!,
    sha24: m[5]!,
  };
}

export async function listExperienceShards(
  vaultRoot: string,
  opts: { sourceId?: string; harness?: ExperienceHarness } = {},
): Promise<ShardInfo[]> {
  if (opts.sourceId) assertExperienceSourceId(opts.sourceId);
  if (opts.harness !== undefined) assertExperienceHarness(opts.harness);
  if (assertVaultRootNotSymlink(vaultRoot) === null) return [];
  const storage = openExperienceVaultStorage(vaultRoot);
  let prefix = '';
  if (opts.sourceId) {
    prefix = opts.harness ? opts.sourceId + '/' + opts.harness : opts.sourceId;
  }
  const items = await storage.listWithMeta(prefix);
  const out: ShardInfo[] = [];
  for (const item of items) {
    const parsed = parseShardKey(item.key);
    if (!parsed) continue;
    if (opts.sourceId && parsed.sourceId !== opts.sourceId) continue;
    if (opts.harness && parsed.harness !== opts.harness) continue;
    out.push({ ...parsed, size: item.size });
  }
  return out;
}

export interface CursorPendingToolCall {
  is_brain_read?: boolean;
  is_secret_reveal?: boolean;
  target_source_id?: string;
  target_slug?: string;
  updated_at: string;
}

export interface CaptureCursorState {
  schema_version: 'experience-cursor/v1';
  source_id: string;
  harness: ExperienceHarness;
  updated_at: string;
  files: Record<string, { offset_bytes: number; last_seq: number; updated_at: string; stat_fingerprint?: string }>;
  pending_tool_calls?: Record<string, CursorPendingToolCall>;
}

function cursorFilePath(vaultRoot: string, sourceId: string, harness: ExperienceHarness): string {
  assertExperienceSourceId(sourceId);
  assertExperienceHarness(harness);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- sourceId and harness validated above
  return join(vaultRoot, 'cursors', sourceId, harness + '.json');
}

function normalizeCaptureCursorState(
  parsed: unknown,
  sourceId: string,
  harness: ExperienceHarness,
  empty: CaptureCursorState,
): CaptureCursorState {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  const rec = parsed as Record<string, unknown>;
  if (rec.schema_version !== 'experience-cursor/v1') return empty;
  if (rec.source_id !== sourceId || rec.harness !== harness) return empty;
  if (!rec.files || typeof rec.files !== 'object' || Array.isArray(rec.files)) return empty;
  const files: CaptureCursorState['files'] = {};
  for (const [k, v] of Object.entries(rec.files as Record<string, unknown>)) {
    if (!k || FORBIDDEN_RECORD_KEYS.has(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
    const entry = v as Record<string, unknown>;
    if (typeof entry.offset_bytes !== 'number' || !Number.isInteger(entry.offset_bytes) || entry.offset_bytes < 0) continue;
    if (typeof entry.last_seq !== 'number' || !Number.isInteger(entry.last_seq) || entry.last_seq < 0) continue;
    const updatedAt = typeof entry.updated_at === 'string' ? entry.updated_at : empty.updated_at;
    const fp = typeof entry.stat_fingerprint === 'string' && entry.stat_fingerprint ? entry.stat_fingerprint : undefined;
    Object.defineProperty(files, k, {
      value: {
        offset_bytes: entry.offset_bytes,
        last_seq: entry.last_seq,
        updated_at: updatedAt,
        ...(fp ? { stat_fingerprint: fp } : {}),
      },
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  let pendingToolCalls: Record<string, CursorPendingToolCall> | undefined;
  if (rec.pending_tool_calls && typeof rec.pending_tool_calls === 'object' && !Array.isArray(rec.pending_tool_calls)) {
    const ptc: Record<string, CursorPendingToolCall> = {};
    let ptcCount = 0;
    for (const [k, v] of Object.entries(rec.pending_tool_calls as Record<string, unknown>)) {
      if (ptcCount >= MAX_CURSOR_PENDING_TOOL_CALLS) break;
      if (!k || FORBIDDEN_RECORD_KEYS.has(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
      const entry = v as Record<string, unknown>;
      const updatedAt = typeof entry.updated_at === 'string' ? entry.updated_at : empty.updated_at;
      const clean: CursorPendingToolCall = {
        updated_at: updatedAt,
        ...(entry.is_brain_read === true ? { is_brain_read: true } : {}),
        ...(entry.is_secret_reveal === true ? { is_secret_reveal: true } : {}),
        ...(typeof entry.target_source_id === 'string' && entry.target_source_id ? { target_source_id: entry.target_source_id.slice(0, 128) } : {}),
        ...(typeof entry.target_slug === 'string' && entry.target_slug ? { target_slug: entry.target_slug.slice(0, 180) } : {}),
      };
      Object.defineProperty(ptc, k, { value: clean, enumerable: true, writable: true, configurable: true });
      ptcCount++;
    }
    if (ptcCount > 0) pendingToolCalls = ptc;
  }
  return {
    schema_version: 'experience-cursor/v1',
    source_id: sourceId,
    harness,
    updated_at: typeof rec.updated_at === 'string' ? rec.updated_at : empty.updated_at,
    files,
    ...(pendingToolCalls ? { pending_tool_calls: pendingToolCalls } : {}),
  };
}

export function readCaptureCursor(vaultRoot: string, sourceId: string, harness: ExperienceHarness): CaptureCursorState {
  assertExperienceSourceId(sourceId);
  assertExperienceHarness(harness);
  const empty: CaptureCursorState = {
    schema_version: 'experience-cursor/v1',
    source_id: sourceId,
    harness,
    updated_at: new Date(0).toISOString(),
    files: {},
  };
  if (assertVaultRootNotSymlink(vaultRoot) === null) return empty;
  openExperienceVaultStorage(vaultRoot);
  const cursorsDir = join(vaultRoot, 'cursors');
  const cursorsStat = tryLstatExperience(cursorsDir);
  if (cursorsStat === null) return empty;
  assertPrivateExperienceDirStats(cursorsDir, cursorsStat);
  const srcDir = join(cursorsDir, sourceId);
  const srcStat = tryLstatExperience(srcDir);
  if (srcStat === null) return empty;
  assertPrivateExperienceDirStats(srcDir, srcStat);
  const p = cursorFilePath(vaultRoot, sourceId, harness);
  const st = tryLstatExperience(p);
  if (st === null) return empty;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new StorageNotPrivateError(p, 'refusing symlinked or non-regular experience cursor file');
  }
  let raw: string;
  try {
    raw = readRegularFileNoFollow(p, 4 * 1024 * 1024).toString('utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw err;
  }
  try {
    return normalizeCaptureCursorState(JSON.parse(raw), sourceId, harness, empty);
  } catch {
    return empty;
  }
}

export async function advanceCaptureCursor(
  vaultRoot: string,
  sourceId: string,
  harness: ExperienceHarness,
  fileKey: string,
  offsetBytes: number,
  lastSeq: number,
  statFingerprint?: string,
): Promise<CaptureCursorState> {
  assertExperienceSourceId(sourceId);
  assertExperienceHarness(harness);
  if (typeof fileKey !== 'string' || !fileKey.trim() || FORBIDDEN_RECORD_KEYS.has(fileKey)) {
    throw opError('invalid_params', 'Invalid capture cursor fileKey.', 'Pass a non-empty non-reserved file identifier.');
  }
  if (typeof offsetBytes !== 'number' || !Number.isInteger(offsetBytes) || offsetBytes < 0) {
    throw opError('invalid_params', 'Invalid capture cursor offsetBytes.', 'Pass a non-negative integer byte offset.');
  }
  if (typeof lastSeq !== 'number' || !Number.isInteger(lastSeq) || lastSeq < 0) {
    throw opError('invalid_params', 'Invalid capture cursor lastSeq.', 'Pass a non-negative integer sequence number.');
  }
  await openExperienceVaultStorageAsync(vaultRoot);
  const p = cursorFilePath(vaultRoot, sourceId, harness);
  await ensurePrivateExperienceDir(dirname(p), vaultRoot);
  return withExperienceLock(p + '.lock', async () => {
    const cur = readCaptureCursor(vaultRoot, sourceId, harness);
    const now = new Date().toISOString();
    cur.updated_at = now;
    Object.defineProperty(cur.files, fileKey, {
      value: {
        offset_bytes: offsetBytes,
        last_seq: lastSeq,
        updated_at: now,
        ...(statFingerprint ? { stat_fingerprint: statFingerprint } : {}),
      },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    const keys = Object.keys(cur.files);
    if (keys.length > MAX_CURSOR_FILES) {
      keys.sort((a, b) => (cur.files[a]!.updated_at < cur.files[b]!.updated_at ? -1 : cur.files[a]!.updated_at > cur.files[b]!.updated_at ? 1 : 0));
      const excess = keys.length - MAX_CURSOR_FILES;
      for (let i = 0; i < excess; i++) {
        const dropKey = keys[i]!;
        if (dropKey !== fileKey) delete cur.files[dropKey];
      }
    }
    await writePrivateDurableFile(p, Buffer.from(JSON.stringify(cur, null, 2) + '\n', 'utf8'));
    return cur;
  }, 10_000);
}

export interface LocalExperiencePresence {
  count: number;
  sources: string[];
}

export interface LocalExperiencePresenceScope {
  sourceId?: string;
  allowedSources?: readonly string[];
}

/** Cheap non-throwing presence probe for MCP local_experience notices & readiness (scoped to permitted sources). */
export function localExperiencePresence(
  home = configDir(),
  scope?: LocalExperiencePresenceScope,
): LocalExperiencePresence {
  if (scope?.allowedSources && scope.allowedSources.length === 0) return { count: 0, sources: [] };
  if (scope?.sourceId && (RESERVED_EXPERIENCE_SOURCE_IDS.has(scope.sourceId) || scope.sourceId.startsWith('.'))) {
    return { count: 0, sources: [] };
  }
  const allowedSet = scope?.allowedSources ? new Set(scope.allowedSources) : null;
  if (scope?.sourceId && allowedSet && !allowedSet.has(scope.sourceId)) return { count: 0, sources: [] };
  const root = experienceVaultRoot(home);
  const rootStat = tryLstatExperience(root);
  if (rootStat === null || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return { count: 0, sources: [] };
  try {
    let count = 0;
    const sources = new Set<string>();
    const walk = (dir: string, topSource?: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('.') || entry.name === '_meta' || entry.name === 'cursors' || entry.name === 'pending-purges') continue;
        if (!topSource) {
          if (scope?.sourceId && entry.name !== scope.sourceId) continue;
          if (allowedSet && !allowedSet.has(entry.name)) continue;
        }
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walking local vault root only
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, topSource ?? entry.name);
        } else if (entry.isFile() && entry.name.endsWith('.ndjson.zst')) {
          count++;
          if (topSource) sources.add(topSource);
        }
      }
    };
    walk(root);
    return { count, sources: [...sources].sort() };
  } catch {
    return { count: 0, sources: [] };
  }
}
