import { createHash, randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readdir, readlink, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gbrainPath } from '../config.ts';
import { DocumentConversionError } from '../converters/types.ts';
import { opError } from '../ops/contract.ts';
import { relativeEscapesRoot } from '../path-confine.ts';

export const DEFAULT_SNAPSHOT_MAX_BYTES = 32 * 1024 * 1024;
export const SNAPSHOT_SHA256_RE = /^[0-9a-f]{64}$/;
export const PENDING_KEY_RE = /^[0-9a-f]{24}$/;

/** Default trusted inbox root under ~/.gbrain/inbox (honors GBRAIN_HOME). */
export function defaultInboxDir(): string {
  return gbrainPath('inbox');
}

/** Default fixed private snapshot directory under ~/.gbrain/inbox/.snapshots. */
export function defaultInboxSnapshotDir(): string {
  return join(defaultInboxDir(), '.snapshots');
}

async function readOptionalSnapshotConfig(
  engine: { getConfig?: (key: string) => Promise<string | null> } | null | undefined,
  setting: 'ingestion.snapshot_dir' | 'ingestion.inbox_dir' | 'ingestion.snapshot_subdir',
): Promise<string | null> {
  if (!engine || typeof engine.getConfig !== 'function') return null;
  try {
    const val = await engine.getConfig(setting);
    return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null;
  // silent-read-ok: optional snapshot store config key absent or unreadable falls back to defaults
  } catch {
    return null;
  }
}

/**
 * Resolves the trusted inbox snapshot directory shared by InboxFolderSource and
 * the production ingest_capture worker. Never reads untrusted event metadata.
 */
export async function resolveConfiguredSnapshotDir(
  engine?: { getConfig?: (key: string) => Promise<string | null> } | null,
  explicitSnapshotDir?: string,
): Promise<string> {
  if (typeof explicitSnapshotDir === 'string' && explicitSnapshotDir.trim().length > 0) {
    return resolve(explicitSnapshotDir.trim());
  }
  const configuredSnapshotDir = await readOptionalSnapshotConfig(engine, 'ingestion.snapshot_dir');
  if (configuredSnapshotDir) {
    return resolve(configuredSnapshotDir);
  }
  const configuredInboxDir = await readOptionalSnapshotConfig(engine, 'ingestion.inbox_dir');
  const inboxBase = resolve(configuredInboxDir ?? defaultInboxDir());
  const configuredSubdir = await readOptionalSnapshotConfig(engine, 'ingestion.snapshot_subdir');
  const subdir = configuredSubdir ?? '.snapshots';
  const candidate = resolve(inboxBase, subdir);
  const rel = relative(inboxBase, candidate);
  if (!rel || rel === '.' || relativeEscapesRoot(rel) || isAbsolute(rel)) {
    throw opError(
      'invalid_params',
      'Configured ingestion.snapshot_subdir escapes the configured inbox directory.',
      'Set ingestion.snapshot_subdir to a single subdirectory name such as ".snapshots".',
    );
  }
  return candidate;
}

function noFollowReadFlags(): number {
  return typeof fsConstants.O_NOFOLLOW === 'number'
    ? fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW
    : fsConstants.O_RDONLY;
}

function exclusiveCreateFlags(): number {
  const base = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL;
  return typeof fsConstants.O_NOFOLLOW === 'number' ? base | fsConstants.O_NOFOLLOW : base;
}

/**
 * Ensures `dirPath` exists as a real (non-symlink) directory with private 0700 mode.
 */
export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  const st = await lstat(dirPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw opError(
      'permission_denied',
      `Expected private directory at "${basename(dirPath)}" but found a symlink or non-directory.`,
      'Remove the symlink or non-directory inside the inbox directory and restart ingestion.',
    );
  }
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw opError(
      'permission_denied',
      `Private directory "${basename(dirPath)}" is owned by uid ${st.uid}, not the current user (${process.getuid()}).`,
      'Remove the foreign directory and let gbrain recreate it under your own user account.',
    );
  }
  await chmod(dirPath, 0o700).catch(() => {
    // Non-fatal on filesystems without POSIX mode bits.
  });
}

/**
 * Verifies `absPath` resolves strictly inside `rootDir` with zero symlinks on
 * any path component at or below `rootDir`, and that the leaf is a regular file.
 */
export async function assertAnchoredRegularFile(
  rootDir: string,
  absPath: string,
): Promise<{ size: number; mtimeMs: number }> {
  const rootAbs = resolve(rootDir);
  const targetAbs = resolve(absPath);
  const rel = relative(rootAbs, targetAbs);
  if (!rel || rel === '.' || relativeEscapesRoot(rel) || isAbsolute(rel)) {
    throw opError(
      'permission_denied',
      `File "${basename(absPath)}" escapes the configured inbox root.`,
      'Drop files directly inside the configured inbox directory without symlinks or traversal.',
    );
  }
  const parts = rel.split(sep).filter((p) => p.length > 0);
  let cur = rootAbs;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]!);
    const st = await lstat(cur);
    if (st.isSymbolicLink()) {
      throw opError(
        'permission_denied',
        `Refusing symlink component "${parts[i]}" while inspecting inbox file.`,
        'Copy regular files directly into the inbox instead of symlinks.',
      );
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw opError(
        'document_unreadable',
        `Expected directory component "${parts[i]}" inside inbox.`,
        'Check the inbox folder contents and retry.',
      );
    }
    if (i === parts.length - 1) {
      if (!st.isFile()) {
        throw opError(
          'document_unreadable',
          `Inbox path "${basename(absPath)}" is not a regular file.`,
          'Provide a regular file in the inbox directory.',
        );
      }
      return { size: st.size, mtimeMs: st.mtimeMs };
    }
  }
  throw opError('document_unreadable', 'Empty inbox file path.', 'Provide a valid file inside the inbox directory.');
}

export interface AnchoredFileRead {
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly dev: number;
  readonly ino: number;
}

/**
 * Verifies `absPath` sits strictly beneath `rootDir` with zero symlinks in
 * any component at or below `rootDir`, opens ONE file descriptor with
 * O_NOFOLLOW, re-verifies post-open fd confinement and ancestor (dev, ino)
 * stability to defeat ancestor-swap TOCTOU, enforces `maxBytes` while reading
 * from that same fd, and returns the raw bytes + SHA-256 digest + (dev, ino).
 */
export async function readAnchoredRegularFile(
  rootDir: string,
  absPath: string,
  maxBytes: number = DEFAULT_SNAPSHOT_MAX_BYTES,
): Promise<AnchoredFileRead> {
  const rootAbs = resolve(rootDir);
  const targetAbs = resolve(absPath);
  const rel = relative(rootAbs, targetAbs);

  if (!rel || rel === '.' || relativeEscapesRoot(rel) || isAbsolute(rel)) {
    throw opError(
      'permission_denied',
      'Refusing to read a file outside the anchored inbox root directory.',
      'Drop the file directly inside the inbox directory without symlinks or traversal.',
    );
  }

  // Verify the inbox root itself is a real directory (not a symlink).
  const rootSt = await lstat(rootAbs);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw opError(
      'permission_denied',
      'Inbox root directory is a symlink or not a directory.',
      'Point InboxFolderSource at a real local directory rather than a symlink.',
    );
  }
  const rootReal = await realpath(rootAbs);

  // Walk every path segment below rootAbs, rejecting any symlink component and
  // recording each ancestor directory's (dev, ino) for post-open verification.
  const segments = rel.split(sep).filter((s) => s.length > 0);
  const ancestorIds: Array<{ path: string; dev: number; ino: number }> = [];
  let cursor = rootAbs;
  for (let i = 0; i < segments.length; i++) {
    cursor = join(cursor, segments[i]!);
    const segSt = await lstat(cursor);
    if (segSt.isSymbolicLink()) {
      throw opError(
        'permission_denied',
        `Refusing symlink component "${segments[i]}" inside inbox path.`,
        'Copy the real file into the inbox directory instead of placing a symlink.',
      );
    }
    if (i < segments.length - 1) {
      if (!segSt.isDirectory()) {
        throw opError(
          'invalid_params',
          `Inbox path component "${segments[i]}" is not a directory.`,
          'Place the file under a valid directory inside the inbox.',
        );
      }
      ancestorIds.push({ path: cursor, dev: segSt.dev, ino: segSt.ino });
    }
  }

  // Single anchored open with O_NOFOLLOW; verify post-open fd confinement and
  // ancestor stability on the SAME fd before reading any bytes.
  const handle = await open(targetAbs, noFollowReadFlags());
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw opError(
        'invalid_params',
        `Inbox target "${basename(targetAbs)}" is not a regular file.`,
        'Drop a regular file into the inbox directory.',
      );
    }

    // Kernel-verified post-open fd path check on Linux (/proc/self/fd/<fd>).
    if (process.platform === 'linux' && typeof handle.fd === 'number') {
      let fdTarget: string | null = null;
      try {
        fdTarget = await readlink(`/proc/self/fd/${handle.fd}`);
      // silent-read-ok: /proc may be unmounted in restricted containers; fall back to realpath + inode verification below
      } catch {
        fdTarget = null;
      }
      if (fdTarget !== null) {
        const cleanFdTarget = fdTarget.endsWith(' (deleted)') ? fdTarget.slice(0, -10) : fdTarget;
        const fdRel = relative(rootReal, cleanFdTarget);
        if (!fdRel || fdRel === '.' || relativeEscapesRoot(fdRel) || isAbsolute(fdRel)) {
          throw opError(
            'permission_denied',
            'Opened inbox file descriptor resolved outside the anchored inbox root.',
            'Copy the real file directly into the inbox directory without symlinks.',
          );
        }
      }
    }

    // Re-verify parent realpath and ancestor (dev, ino) + leaf (dev, ino) while fd is open.
    const parentReal = await realpath(dirname(targetAbs));
    const parentRel = relative(rootReal, parentReal);
    if (relativeEscapesRoot(parentRel) || isAbsolute(parentRel)) {
      throw opError(
        'permission_denied',
        'Inbox ancestor directory escaped the anchored root during open.',
        'Drop regular files directly inside the inbox directory without moving or symlinking parent folders.',
      );
    }
    for (const anc of ancestorIds) {
      const postAnc = await lstat(anc.path);
      if (postAnc.isSymbolicLink() || !postAnc.isDirectory() || postAnc.dev !== anc.dev || postAnc.ino !== anc.ino) {
        throw opError(
          'permission_denied',
          'Inbox ancestor directory changed concurrently during open.',
          'Retry once the inbox directory structure is stable.',
        );
      }
    }
    const postLeaf = await lstat(targetAbs);
    if (postLeaf.isSymbolicLink() || postLeaf.dev !== st.dev || postLeaf.ino !== st.ino) {
      throw opError(
        'permission_denied',
        'Inbox target changed concurrently during open.',
        'Retry once the file write has finished.',
      );
    }
    if (st.size > maxBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Inbox file "${basename(targetAbs)}" (${st.size} bytes) exceeds the ${maxBytes}-byte limit.`,
        'Split or shrink the file so it stays under 32 MiB before dropping it into the inbox.',
        'inbox_input_size_limit',
      );
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `Inbox file "${basename(targetAbs)}" grew past the ${maxBytes}-byte limit during read.`,
          'Split or shrink the file so it stays under 32 MiB before dropping it into the inbox.',
          'inbox_input_size_limit',
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      pos += bytesRead;
    }

    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { bytes, sha256, size: bytes.byteLength, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino };
  } finally {
    await handle.close();
  }
}

/**
 * Writes an immutable content-addressed snapshot under `snapshotDir/<sha256>`
 * using exclusive create (O_CREAT | O_EXCL, mode 0600). If a snapshot with that
 * exact SHA-256 already exists, verifies it is a non-symlink regular file whose
 * bytes hash to `sha256`.
 */
export async function writeImmutableSnapshot(
  snapshotDir: string,
  bytes: Buffer,
  sha256: string,
): Promise<{ snapshotPath: string; sha256: string }> {
  const digest = sha256.toLowerCase();
  if (!SNAPSHOT_SHA256_RE.test(digest)) {
    throw opError(
      'invalid_params',
      'Snapshot digest must be a 64-character lowercase hex SHA-256 string.',
      'Recompute the file SHA-256 before writing an inbox snapshot.',
    );
  }

  await ensurePrivateDir(snapshotDir);
  const snapshotPath = join(snapshotDir, digest);
  const tmpPath = join(snapshotDir, `.tmp-${digest.slice(0, 12)}-${randomUUID()}`);

  const handle = await open(tmpPath, exclusiveCreateFlags(), 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync().catch(() => {});
  } catch (err) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  await handle.close();
  await chmod(tmpPath, 0o600).catch(() => {});

  const publishFromTmp = async (): Promise<void> => {
    try {
      await link(tmpPath, snapshotPath);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'EXDEV' || code === 'EPERM' || code === 'ENOTSUP' || code === 'ENOSYS') {
        await rename(tmpPath, snapshotPath);
        return;
      }
      throw err;
    }
  };

  try {
    await publishFromTmp();
    return { snapshotPath, sha256: digest };
  } catch (err) {
    if ((err as { code?: string })?.code !== 'EEXIST') throw err;
    // Content-addressed file already exists — verify non-symlink regular file + exact SHA-256.
    // If a prior crash left a corrupted partial file, self-heal by replacing it once.
    try {
      const existing = await readConfinedSnapshot(
        snapshotDir,
        digest,
        Math.max(bytes.byteLength, DEFAULT_SNAPSHOT_MAX_BYTES),
      );
      if (existing.byteLength === bytes.byteLength) {
        return { snapshotPath, sha256: digest };
      }
    // silent-read-ok: corrupt or truncated leftover snapshot falls through to atomic self-heal replace
    } catch {
      // atomically replaced below
    }
    const existingSt = await lstat(snapshotPath).catch(() => null);
    if (existingSt && existingSt.isSymbolicLink()) {
      throw opError(
        'permission_denied',
        `Refusing to overwrite symlink at snapshot ${digest.slice(0, 12)}.`,
        'Inspect and remove the symlink under .snapshots/ before retrying.',
      );
    }
    await rename(tmpPath, snapshotPath);
    return { snapshotPath, sha256: digest };
  } finally {
    await unlink(tmpPath).catch(() => {});
  }
}

/**
 * Reads an immutable snapshot strictly confined to the trusted host-configured
 * `snapshotDir`. Validates hex SHA-256 (zero path traversal), rejects symlinks
 * on both directory and file (O_NOFOLLOW), enforces `maxBytes`, and verifies
 * the SHA-256 digest of the read bytes matches `snapshotSha256`.
 */
const MISSING_PATH_ERR_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

export async function readConfinedSnapshot(
  snapshotDir: string,
  snapshotSha256: string,
  maxBytes: number = DEFAULT_SNAPSHOT_MAX_BYTES,
  opts?: { _lstat?: typeof lstat },
): Promise<Buffer> {
  const statFn = opts?._lstat ?? lstat;
  const digest = snapshotSha256.trim().toLowerCase();
  if (!SNAPSHOT_SHA256_RE.test(digest)) {
    throw opError(
      'invalid_params',
      'Invalid inbox snapshot reference; expected a 64-char hex SHA-256 digest.',
      'Re-drop the file into the inbox folder to mint a fresh snapshot reference.',
    );
  }

  const dirAbs = resolve(snapshotDir);
  let dirSt;
  try {
    dirSt = await statFn(dirAbs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (!code || !MISSING_PATH_ERR_CODES.has(code)) throw err;
    throw new DocumentConversionError(
      'document_unreadable',
      `Inbox snapshot directory is unavailable; snapshot ${digest.slice(0, 12)} cannot be read.`,
      'Re-drop the source file into the inbox folder or capture it directly with gbrain capture --file.',
      'snapshot_dir_missing',
    );
  }
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    throw opError(
      'permission_denied',
      'Inbox snapshot directory is a symlink or not a directory; refusing confined snapshot read.',
      'Replace the .snapshots symlink with a private local directory (mode 0700).',
    );
  }

  const targetPath = join(dirAbs, digest);
  let targetSt;
  try {
    targetSt = await statFn(targetPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (!code || !MISSING_PATH_ERR_CODES.has(code)) throw err;
    throw new DocumentConversionError(
      'document_unreadable',
      `Inbox snapshot ${digest.slice(0, 12)} was not found in the private snapshot store.`,
      'Re-drop the source file into the inbox folder or capture it directly with gbrain capture --file.',
      'snapshot_not_found',
    );
  }
  if (targetSt.isSymbolicLink() || !targetSt.isFile()) {
    throw opError(
      'permission_denied',
      `Inbox snapshot ${digest.slice(0, 12)} is a symlink or non-regular file; refusing read.`,
      'Remove the invalid entry from .snapshots/ and re-drop the source file.',
    );
  }

  const handle = await open(targetPath, noFollowReadFlags());
  try {
    const st = await handle.stat();
    if (!st.isFile()) {
      throw opError(
        'permission_denied',
        `Inbox snapshot ${digest.slice(0, 12)} is not a regular file.`,
        'Remove the invalid entry from .snapshots/ and re-drop the source file.',
      );
    }
    if (st.size > maxBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Inbox snapshot ${digest.slice(0, 12)} (${st.size} bytes) exceeds the ${maxBytes}-byte limit.`,
        'Split or shrink the source file so it stays under 32 MiB.',
        'snapshot_size_limit',
      );
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.alloc(64 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new DocumentConversionError(
          'document_limit_exceeded',
          `Inbox snapshot ${digest.slice(0, 12)} exceeded the ${maxBytes}-byte limit during read.`,
          'Split or shrink the source file so it stays under 32 MiB.',
          'snapshot_size_limit',
        );
      }
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      pos += bytesRead;
    }

    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    const actualSha = createHash('sha256').update(bytes).digest('hex');
    if (actualSha !== digest) {
      throw new DocumentConversionError(
        'document_unreadable',
        `Inbox snapshot ${digest.slice(0, 12)} failed SHA-256 integrity verification.`,
        'Remove the corrupted file from .snapshots/ and re-drop the original document.',
        'snapshot_sha256_mismatch',
      );
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export interface PendingDropRecord {
  readonly key: string;
  readonly originalPath: string;
  readonly filename: string;
  readonly contentHash: string;
  readonly contentType?: string;
  readonly sizeBytes?: number;
  readonly snapshotSha256?: string;
  readonly createdAt: string;
}

export function isSafeSingleFilename(name: string): boolean {
  if (typeof name !== 'string' || name.length === 0 || name.length > 255) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\')) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(name)) return false;
  return true;
}

function assertValidPendingKey(key: string): string {
  if (typeof key !== 'string' || !PENDING_KEY_RE.test(key)) {
    throw opError(
      'invalid_params',
      'Pending drop key must be a 24-character lowercase hex identifier.',
      'Inspect and clean up malformed files in the inbox .pending directory.',
    );
  }
  return key;
}

export async function writePendingDropRecord(
  pendingDir: string,
  record: PendingDropRecord,
): Promise<void> {
  const validKey = assertValidPendingKey(record.key);
  const expectedName = basename(resolve(record.originalPath));
  if (!isSafeSingleFilename(record.filename) || record.filename !== expectedName) {
    throw opError(
      'invalid_params',
      'Pending drop filename must be a single path component matching originalPath.',
      'Inspect and clean up malformed files in the inbox .pending directory.',
    );
  }
  await ensurePrivateDir(pendingDir);
  const path = join(pendingDir, `${validKey}.json`);
  await writeFile(path, JSON.stringify({ ...record, key: validKey }) + '\n', { mode: 0o600 });
}

export async function removePendingDropRecord(pendingDir: string, key: string): Promise<void> {
  const validKey = assertValidPendingKey(key);
  const path = join(pendingDir, `${validKey}.json`);
  await unlink(path).catch(() => {});
}

export async function listPendingDropRecords(pendingDir: string): Promise<PendingDropRecord[]> {
  let names: string[];
  try {
    names = await readdir(pendingDir);
  // silent-read-ok: missing .pending directory on fresh inbox means zero pending drops
  } catch {
    return [];
  }
  const out: PendingDropRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const fileKey = name.slice(0, -5);
    if (!PENDING_KEY_RE.test(fileKey)) continue;
    try {
      const fullPath = join(pendingDir, name);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 64 * 1024) continue;
      const handle = await open(fullPath, noFollowReadFlags());
      let raw: string;
      try {
        raw = await handle.readFile({ encoding: 'utf8' });
      } finally {
        await handle.close();
      }
      const parsed = JSON.parse(raw) as Partial<PendingDropRecord>;
      if (
        parsed.key === fileKey &&
        typeof parsed.originalPath === 'string' &&
        typeof parsed.filename === 'string' &&
        isSafeSingleFilename(parsed.filename) &&
        parsed.filename === basename(resolve(parsed.originalPath)) &&
        typeof parsed.contentHash === 'string'
      ) {
        out.push({
          key: fileKey,
          originalPath: parsed.originalPath,
          filename: parsed.filename,
          contentHash: parsed.contentHash,
          ...(typeof parsed.contentType === 'string' ? { contentType: parsed.contentType } : {}),
          ...(typeof parsed.sizeBytes === 'number' && Number.isFinite(parsed.sizeBytes) ? { sizeBytes: parsed.sizeBytes } : {}),
          ...(typeof parsed.snapshotSha256 === 'string' && SNAPSHOT_SHA256_RE.test(parsed.snapshotSha256)
            ? { snapshotSha256: parsed.snapshotSha256 }
            : {}),
          createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date().toISOString(),
        });
      }
    // silent-read-ok: corrupt, mismatched, or vanished pending record skipped during scan; operator can inspect .pending/
    } catch {
      // operator can inspect .pending/
    }
  }
  return out;
}

export async function writeRejectedReasonSidecar(
  rejectedDir: string,
  filename: string,
  code: string,
  message: string,
): Promise<void> {
  await ensurePrivateDir(rejectedDir);
  const safeBase = basename(filename).replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 180) || 'file';
  const sidecarPath = join(rejectedDir, `${safeBase}.reason.txt`);
  const body = `code: ${code}\ntime: ${new Date().toISOString()}\nreason: ${message}\n`;
  await writeFile(sidecarPath, body, { mode: 0o600 });
}
