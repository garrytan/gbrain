import { assertManagedFilesystemWrite } from '../../persistence/filesystem-guard.ts';
/**
 * InboxFolderSource — drop-in capture target for Shortcuts / AirDrop / Drafts.
 *
 * Watches `~/.gbrain/inbox/` by default. Incoming regular files are acquired
 * via root-anchored component checks (zero symlinks anywhere below inboxDir)
 * and a single O_NOFOLLOW file descriptor:
 *
 *   - Text files (.md, .txt, .html, .json) emit inline UTF-8 content.
 *   - Convertible documents (.docx, .xlsx, .pptx, .csv, .tsv, .svg) write a
 *     private (0600), exclusive (O_CREAT | O_EXCL), immutable content-addressed
 *     snapshot under `<inboxDir>/.snapshots/<sha256>` and emit an opaque
 *     snapshot reference (`metadata.snapshot_sha256`) — NEVER raw paths.
 *   - Unrecognized extensions are refused in place (leaving the file untouched;
 *     optional `.rejected/<filename>.reason.txt` sidecar when configured).
 *   - A recoverable `.pending/` record is written before dispatch and the file
 *     is archived to `.archived/YYYY-MM-DD/<filename>` ONLY AFTER durable
 *     dispatch acknowledgment (preserving `archiveAfterEmit: false`).
 */

import { watch, type FSWatcher, type ChokidarOptions } from 'chokidar';
import { createHash, randomBytes } from 'node:crypto';
import { link, lstat, mkdir, rename, unlink } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { resolve, basename, isAbsolute, join, relative, extname } from 'node:path';
import {
  MIME_CSV,
  MIME_DOCX,
  MIME_PPTX,
  MIME_SVG,
  MIME_TSV,
  MIME_XLSX,
} from '../../converters/types.ts';
import { relativeEscapesRoot } from '../../path-confine.ts';
import {
  assertAnchoredRegularFile,
  DEFAULT_SNAPSHOT_MAX_BYTES,
  ensurePrivateDir,
  isSafeSingleFilename,
  listPendingDropRecords,
  readAnchoredRegularFile,
  readConfinedSnapshot,
  removePendingDropRecord,
  SNAPSHOT_SHA256_RE,
  writeImmutableSnapshot,
  writePendingDropRecord,
  writeRejectedReasonSidecar,
  type PendingDropRecord,
} from '../snapshot-store.ts';
import {
  computeContentHash,
  type IngestionContentType,
  type IngestionEvent,
  type IngestionSource,
  type IngestionSourceContext,
} from '../types.ts';

const DEFAULT_DEBOUNCE_MS = 500;
const DEFAULT_STABILITY_MS = 1000;

const CONVERTIBLE_SNAPSHOT_MIMES: ReadonlySet<IngestionContentType> = new Set([
  MIME_DOCX,
  MIME_XLSX,
  MIME_PPTX,
  MIME_CSV,
  MIME_TSV,
  MIME_SVG,
]);

export interface InboxFolderSourceOpts {
  /** Source instance id. Defaults to 'inbox-folder'. */
  id?: string;
  /** Inbox directory to watch. Required. Typical: ~/.gbrain/inbox/. */
  inboxDir: string;
  /** Archive subdir name (relative to inbox). Default '.archived'. */
  archiveSubdir?: string;
  /** Explicit snapshot directory override (e.g. from resolveConfiguredSnapshotDir). */
  snapshotDir?: string;
  /** Private content-addressed snapshot subdir (relative to inbox). Default '.snapshots'. */
  snapshotSubdir?: string;
  /** Private recoverable pending-drop subdir (relative to inbox). Default '.pending'. */
  pendingSubdir?: string;
  /** Optional rejected-reason sidecar subdir (relative to inbox). Default '.rejected'. */
  rejectedSubdir?: string;
  /** When true, writes `.rejected/<filename>.reason.txt` sidecars for refused drops. */
  writeRejectedReason?: boolean;
  /** Maximum readable bytes per drop. Default 32 MiB. */
  maxInputBytes?: number;
  /** Set to false to skip the post-emit archive move (debugging only). */
  archiveAfterEmit?: boolean;
  /** chokidar awaitWriteFinish stability threshold. Default 1000. */
  awaitStabilityMs?: number;
  /** Debounce between identical-path events. Default 500. */
  debounceMs?: number;
  /** Test seam: custom watcher factory. */
  _watchFactory?: (paths: string, opts: ChokidarOptions) => FSWatcher;
  /** Test seam: override snapshot reads during startup replay. */
  _readSnapshotOverride?: (snapshotDir: string, sha256: string, maxBytes: number) => Promise<Buffer>;
  /** Test seam: hook invoked right after renaming a drop to its staging path before hash verification. */
  _afterStageForArchiveHook?: (stagedPath: string, origPath: string) => Promise<void>;
}

/** Map extension -> content_type. Unknown extensions become 'unknown' and
 *  are refused in place by handleAdd so raw filesystem paths never land as notes. */
function detectContentType(filename: string): IngestionContentType {
  const ext = extname(filename).toLowerCase();
  switch (ext) {
    case '.md':
    case '.markdown':
      return 'text/markdown';
    case '.txt':
      return 'text/plain';
    case '.html':
    case '.htm':
      return 'text/html';
    case '.json':
      return 'application/json';
    case '.docx':
      return MIME_DOCX;
    case '.xlsx':
      return MIME_XLSX;
    case '.pptx':
      return MIME_PPTX;
    case '.csv':
      return MIME_CSV;
    case '.tsv':
      return MIME_TSV;
    case '.svg':
      return MIME_SVG;
    case '.pdf':
      return 'application/pdf';
    case '.png':
    case '.jpg':
    case '.jpeg':
    case '.webp':
    case '.gif':
    case '.bmp':
    case '.tiff':
      return 'image/*';
    case '.mp3':
    case '.m4a':
    case '.wav':
    case '.ogg':
    case '.flac':
      return 'audio/*';
    case '.mp4':
    case '.mov':
    case '.webm':
    case '.mkv':
      return 'video/*';
    default:
      return 'unknown';
  }
}

/** Format a UTC date as YYYY-MM-DD for the archive subdir. */
function archiveDateFolder(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Try to acquire a unique destination path in the archive dir. If the
 * filename already exists (two captures of the same name on the same
 * day), suffix with `-1`, `-2`, ... before the extension.
 */
const TRANSIENT_SNAPSHOT_ERR_CODES: ReadonlySet<string> = new Set([
  'EMFILE',
  'ENFILE',
  'EAGAIN',
  'EBUSY',
  'EIO',
  'EINTR',
  'ENOMEM',
]);

const STARTUP_REPLAY_CONCURRENCY = 4;

function isTransientSnapshotReadError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && TRANSIENT_SNAPSHOT_ERR_CODES.has(code);
}

function truncateUtf8ToBytes(str: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    out += ch;
    bytes += b;
  }
  return out;
}

function buildBoundedSuffixedName(filename: string, suffix: string, maxBytes = 255): string {
  const ext = extname(filename);
  const rawStem = filename.slice(0, filename.length - ext.length);
  const suffixAndExtBytes = Buffer.byteLength(suffix, 'utf8') + Buffer.byteLength(ext, 'utf8');
  if (suffixAndExtBytes >= maxBytes) {
    return truncateUtf8ToBytes(`file${suffix}`, maxBytes);
  }
  const stem = truncateUtf8ToBytes(rawStem, maxBytes - suffixAndExtBytes) || 'f';
  return `${stem}${suffix}${ext}`;
}

function uniqueArchivePath(dir: string, filename: string): string {
  if (!isSafeSingleFilename(filename)) {
    throw new Error(`inbox-folder: unsafe archive filename "${filename}"`);
  }
  const dirAbs = resolve(dir);
  const assertConfined = (target: string): string => {
    const rel = relative(dirAbs, resolve(target));
    if (!rel || rel === '.' || relativeEscapesRoot(rel) || isAbsolute(rel)) {
      throw new Error(`inbox-folder: archive path escapes destination root: "${filename}"`);
    }
    return target;
  };
  const candidate = assertConfined(join(dirAbs, filename));
  if (!existsSync(candidate)) return candidate;
  for (let i = 1; i < 1000; i++) {
    const next = assertConfined(join(dirAbs, buildBoundedSuffixedName(filename, `-${i}`)));
    if (!existsSync(next)) return next;
  }
  return assertConfined(join(dirAbs, buildBoundedSuffixedName(filename, `-${Date.now()}`)));
}

async function publishStagedToArchiveAtomically(
  stagedPath: string,
  todayDir: string,
  filename: string,
): Promise<string> {
  if (!isSafeSingleFilename(filename)) {
    throw new Error(`inbox-folder: unsafe archive filename "${filename}"`);
  }
  const dirAbs = resolve(todayDir);
  const tryLink = async (candidateName: string): Promise<string | null> => {
    const dest = join(dirAbs, candidateName);
    const rel = relative(dirAbs, resolve(dest));
    if (!rel || rel === '.' || relativeEscapesRoot(rel) || isAbsolute(rel)) {
      throw new Error(`inbox-folder: archive path escapes destination root: "${filename}"`);
    }
    try {
      await link(stagedPath, dest);
      await unlink(stagedPath).catch(() => {});
      return dest;
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code === 'EEXIST') return null;
      throw err;
    }
  };
  const first = await tryLink(filename);
  if (first) return first;
  for (let i = 1; i < 1000; i++) {
    const linked = await tryLink(buildBoundedSuffixedName(filename, `-${i}`));
    if (linked) return linked;
  }
  const fallback = await tryLink(buildBoundedSuffixedName(filename, `-${Date.now()}-${randomBytes(3).toString('hex')}`));
  if (fallback) return fallback;
  throw new Error(`inbox-folder: unable to acquire unique archive destination for "${filename}"`);
}

interface InboxDropContext {
  readonly id: string;
  readonly kind: string;
  readonly inboxDirAbs: string;
  readonly archiveDirAbs: string;
  readonly snapshotDirAbs: string;
  readonly pendingDirAbs: string;
  readonly rejectedDirAbs: string;
  readonly archiveAfterEmit: boolean;
  readonly writeRejectedReason: boolean;
  readonly maxInputBytes: number;
  readonly isUnderInternalDir: (absPath: string) => boolean;
  readonly scheduleRescan: (absPath: string, ctx: IngestionSourceContext) => void;
  readonly readSnapshot: (snapshotDir: string, sha256: string, maxBytes: number) => Promise<Buffer>;
  readonly afterStageForArchiveHook?: (stagedPath: string, origPath: string) => Promise<void>;
}

interface CapturedFileIdentity {
  readonly dev?: number;
  readonly ino?: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256?: string;
}

async function archiveOriginalIfUnchanged(
  cfg: InboxDropContext,
  absPath: string,
  filename: string,
  pendingKey: string,
  identity: CapturedFileIdentity,
  ctx: IngestionSourceContext,
): Promise<{ replaced: boolean; stageStranded?: boolean }> {
  let cur;
  try {
    cur = await lstat(absPath);
  // silent-read-ok: original already moved or removed before post-ack archive
  } catch {
    return { replaced: false };
  }
  if (cur.isSymbolicLink() || !cur.isFile()) {
    return { replaced: true };
  }
  if (
    (identity.dev !== undefined && cur.dev !== identity.dev) ||
    (identity.ino !== undefined && cur.ino !== identity.ino) ||
    cur.size !== identity.size ||
    cur.mtimeMs !== identity.mtimeMs
  ) {
    return { replaced: true };
  }
  if (identity.sha256) {
    try {
      const checkRead = await readAnchoredRegularFile(cfg.inboxDirAbs, absPath, cfg.maxInputBytes);
      if (checkRead.sha256 !== identity.sha256) {
        return { replaced: true };
      }
    } catch {
      return { replaced: true };
    }
  }

  const stageNonce = randomBytes(6).toString('hex');
  const stagedPath = join(cfg.pendingDirAbs, `.archiving-${pendingKey}-${stageNonce}`);
  try {
    await rename(absPath, stagedPath);
  } catch (err) {
    ctx.logger.warn(
      `inbox-folder: failed to stage ${absPath} for archive: ${err instanceof Error ? err.message : String(err)}`,
    );
    return { replaced: false };
  }

  if (cfg.afterStageForArchiveHook) {
    await cfg.afterStageForArchiveHook(stagedPath, absPath);
  }

  const restoreStagedSafely = async (): Promise<boolean> => {
    let stagedStat;
    try {
      stagedStat = await lstat(stagedPath);
    // silent-read-ok: staged file already vanished before restore
    } catch {
      return true;
    }
    if (stagedStat.isSymbolicLink() || !stagedStat.isFile()) {
      await unlink(stagedPath).catch(() => {});
      return true;
    }
    try {
      await link(stagedPath, absPath);
      await unlink(stagedPath).catch(() => {});
      return true;
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') return true;
    }
    // Original path is already occupied: move staged file to a UTF-8 byte-bounded (<=255)
    // non-colliding recovery name inside inboxDirAbs so neither version is lost or stranded.
    const safeBase = isSafeSingleFilename(filename) ? filename : basename(absPath);
    for (let i = 1; i <= 100; i++) {
      const recoveredName = buildBoundedSuffixedName(safeBase, `-recovered-${stageNonce.slice(0, 6)}-${i}`);
      const recovered = join(cfg.inboxDirAbs, recoveredName);
      try {
        await link(stagedPath, recovered);
        await unlink(stagedPath).catch(() => {});
        cfg.scheduleRescan(recovered, ctx);
        return true;
      } catch (recErr) {
        const recCode = (recErr as NodeJS.ErrnoException | null)?.code;
        if (recCode === 'EEXIST') continue;
        break;
      }
    }
    ctx.logger.warn(`inbox-folder: unable to restore staged file ${stagedPath}; preserving in place`);
    return false;
  };

  // Final bounded no-follow byte verification after move to defeat microsecond overwrite races.
  if (identity.sha256) {
    try {
      const stagedRead = await readAnchoredRegularFile(cfg.pendingDirAbs, stagedPath, cfg.maxInputBytes);
      if (stagedRead.sha256 !== identity.sha256) {
        const restored = await restoreStagedSafely();
        return { replaced: true, ...(!restored ? { stageStranded: true } : {}) };
      }
    } catch {
      const restored = await restoreStagedSafely();
      return { replaced: true, ...(!restored ? { stageStranded: true } : {}) };
    }
  }

  try {
    const todayDir = join(cfg.archiveDirAbs, archiveDateFolder(new Date()));
    await mkdir(todayDir, { recursive: true });
    await publishStagedToArchiveAtomically(stagedPath, todayDir, filename);
  } catch (err) {
    const restored = await restoreStagedSafely();
    ctx.logger.warn(
      `inbox-folder: failed to archive ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (!restored) return { replaced: false, stageStranded: true };
  }
  return { replaced: false };
}

async function replayPendingSnapshotRecord(
  cfg: InboxDropContext,
  rec: PendingDropRecord,
  ctx: IngestionSourceContext,
): Promise<void> {
  const snapSha = rec.snapshotSha256;
  if (!snapSha || !SNAPSHOT_SHA256_RE.test(snapSha)) return;

  const resolvedOrig = resolve(rec.originalPath);
  const safeFilename = basename(resolvedOrig);
  if (!isSafeSingleFilename(rec.filename) || rec.filename !== safeFilename) {
    ctx.logger.warn(
      `inbox-folder: dropping pending record ${rec.key} with mismatched or unsafe filename`,
    );
    await removePendingDropRecord(cfg.pendingDirAbs, rec.key);
    return;
  }

  let snapBytes: Buffer;
  try {
    snapBytes = await cfg.readSnapshot(cfg.snapshotDirAbs, snapSha, cfg.maxInputBytes);
  } catch (err) {
    if (isTransientSnapshotReadError(err)) {
      ctx.logger.warn(
        `inbox-folder: transient error reading pending snapshot ${snapSha.slice(0, 12)} for ${safeFilename}; retaining pending record: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    ctx.logger.warn(
      `inbox-folder: pending snapshot ${snapSha.slice(0, 12)} for ${safeFilename} is permanently unreadable; dropping pending record: ${err instanceof Error ? err.message : String(err)}`,
    );
    await removePendingDropRecord(cfg.pendingDirAbs, rec.key);
    return;
  }

  const contentType = (rec.contentType as IngestionContentType | undefined) ?? detectContentType(safeFilename);
  const ev: IngestionEvent = {
    source_id: cfg.id,
    source_kind: cfg.kind,
    source_uri: rec.originalPath,
    received_at: rec.createdAt,
    content_type: contentType,
    content: `snapshot:sha256:${snapSha}`,
    content_hash: rec.contentHash,
    untrusted_payload: false,
    metadata: {
      original_filename: rec.filename,
      size_bytes: snapBytes.byteLength,
      is_text: false,
      mime_hint: contentType,
      snapshot_sha256: snapSha,
    },
  };

  let accepted = true;
  if (typeof ctx.emitWithAck === 'function') {
    try {
      const ack = await ctx.emitWithAck(ev);
      accepted = ack?.accepted === true;
    } catch (err) {
      ctx.logger.error(
        `inbox-folder: replay dispatch failed for pending snapshot ${rec.filename}; retaining pending record: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  } else {
    ctx.emit(ev);
  }

  if (!accepted) {
    ctx.logger.warn(
      `inbox-folder: replay dispatch not acknowledged for ${rec.filename}; retaining pending record`,
    );
    return;
  }

  if (cfg.archiveAfterEmit && existsSync(resolvedOrig)) {
    try {
      const curRead = await readAnchoredRegularFile(cfg.inboxDirAbs, resolvedOrig, cfg.maxInputBytes);
      if (curRead.sha256 === snapSha) {
        assertManagedFilesystemWrite(resolvedOrig);
        const res = await archiveOriginalIfUnchanged(
          cfg,
          resolvedOrig,
          safeFilename,
          rec.key,
          { dev: curRead.dev, ino: curRead.ino, size: curRead.size, mtimeMs: curRead.mtimeMs, sha256: snapSha },
          ctx,
        );
        if (res.replaced) cfg.scheduleRescan(resolvedOrig, ctx);
        if (res.stageStranded) return;
      } else {
        // Original path now holds a newer version — leave it alone and ingest it cleanly.
        cfg.scheduleRescan(resolvedOrig, ctx);
      }
    // silent-read-ok: original vanished or became unreadable after immutable snapshot replay already succeeded
    } catch {
      // already replayed
    }
  }

  await removePendingDropRecord(cfg.pendingDirAbs, rec.key);
}

async function recordInboxRejection(
  cfg: InboxDropContext,
  ctx: IngestionSourceContext,
  filename: string,
  code: string,
  reason: string,
): Promise<void> {
  if (cfg.writeRejectedReason) {
    await writeRejectedReasonSidecar(cfg.rejectedDirAbs, filename, code, reason).catch(() => {});
  }
  ctx.logger.warn(`inbox-folder: ${reason}`);
}

async function handleInboxFileAdd(
  cfg: InboxDropContext,
  absPath: string,
  ctx: IngestionSourceContext,
): Promise<void> {
  if (cfg.isUnderInternalDir(absPath)) return;

  let info;
  try {
    info = await lstat(absPath);
  } catch {
    return;
  }
  if (info.isSymbolicLink()) {
    ctx.logger.warn(`inbox-folder: rejected symlink ${absPath}`);
    return;
  }
  if (!info.isFile()) {
    return;
  }

  const filename = basename(absPath);
  const contentType = detectContentType(filename);

  if (contentType === 'unknown') {
    await recordInboxRejection(
      cfg,
      ctx,
      filename,
      'document_unsupported',
      `refused unsupported file ${filename} (unrecognized extension); leaving file in place`,
    );
    return;
  }

  const isText =
    contentType === 'text/markdown' ||
    contentType === 'text/plain' ||
    contentType === 'text/html' ||
    contentType === 'application/json';
  const isConvertibleSnapshot = CONVERTIBLE_SNAPSHOT_MIMES.has(contentType);

  let content: string;
  let contentHash: string;
  let sizeBytes = info.size;
  let snapshotSha256: string | undefined;
  let capturedIdentity: CapturedFileIdentity;

  if (isText) {
    try {
      const read = await readAnchoredRegularFile(cfg.inboxDirAbs, absPath, cfg.maxInputBytes);
      sizeBytes = read.size;
      content = read.bytes.toString('utf8');
      contentHash = computeContentHash(content);
      capturedIdentity = { dev: read.dev, ino: read.ino, size: read.size, mtimeMs: read.mtimeMs, sha256: read.sha256 };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await recordInboxRejection(cfg, ctx, filename, 'document_unreadable', `failed to read ${absPath}: ${msg}`);
      return;
    }
  } else if (isConvertibleSnapshot) {
    try {
      const read = await readAnchoredRegularFile(cfg.inboxDirAbs, absPath, cfg.maxInputBytes);
      sizeBytes = read.size;
      const snap = await writeImmutableSnapshot(cfg.snapshotDirAbs, read.bytes, read.sha256);
      snapshotSha256 = snap.sha256;
      content = `snapshot:sha256:${snap.sha256}`;
      contentHash = computeContentHash(`${absPath}|${snap.sha256}`);
      capturedIdentity = { dev: read.dev, ino: read.ino, size: read.size, mtimeMs: read.mtimeMs, sha256: read.sha256 };
    } catch (err) {
      const code =
        err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : 'document_unreadable';
      const msg = err instanceof Error ? err.message : String(err);
      await recordInboxRejection(cfg, ctx, filename, code, `refused document ${filename}: ${msg}`);
      return;
    }
  } else {
    let anchoredMeta: { size: number; mtimeMs: number };
    try {
      anchoredMeta = await assertAnchoredRegularFile(cfg.inboxDirAbs, absPath);
    } catch {
      return;
    }
    sizeBytes = anchoredMeta.size;
    const statDigest = computeContentHash(`${absPath}|${anchoredMeta.size}|${anchoredMeta.mtimeMs}`);
    content = `unsupported:${contentType}:${statDigest.slice(0, 16)}`;
    contentHash = statDigest;
    capturedIdentity = { size: anchoredMeta.size, mtimeMs: anchoredMeta.mtimeMs };
  }

  const ev: IngestionEvent = {
    source_id: cfg.id,
    source_kind: cfg.kind,
    source_uri: absPath,
    received_at: new Date().toISOString(),
    content_type: contentType,
    content,
    content_hash: contentHash,
    untrusted_payload: false,
    metadata: {
      original_filename: filename,
      size_bytes: sizeBytes,
      is_text: isText,
      mime_hint: contentType,
      ...(snapshotSha256 ? { snapshot_sha256: snapshotSha256 } : {}),
    },
  };

  if (cfg.archiveAfterEmit) assertManagedFilesystemWrite(absPath);

  const pendingKey = computeContentHash(`${absPath}|${contentHash}`).slice(0, 24);
  await writePendingDropRecord(cfg.pendingDirAbs, {
    key: pendingKey,
    originalPath: absPath,
    filename,
    contentHash,
    contentType,
    sizeBytes,
    ...(snapshotSha256 ? { snapshotSha256 } : {}),
    createdAt: ev.received_at,
  }).catch((err) => {
    ctx.logger.warn(
      `inbox-folder: failed to record pending drop for ${filename}: ${err instanceof Error ? err.message : String(err)}`,
    );
  });

  let accepted = true;
  if (typeof ctx.emitWithAck === 'function') {
    try {
      const ack = await ctx.emitWithAck(ev);
      accepted = ack?.accepted === true;
    } catch (err) {
      ctx.logger.error(
        `inbox-folder: dispatch failed for ${filename}; leaving file in inbox for recovery: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
  } else {
    ctx.emit(ev);
  }

  if (!accepted) {
    ctx.logger.warn(
      `inbox-folder: dispatch not acknowledged for ${filename}; leaving file in inbox for recovery`,
    );
    return;
  }

  let replacedDuringDispatch = false;
  let stageStranded = false;
  if (cfg.archiveAfterEmit) {
    const archiveOutcome = await archiveOriginalIfUnchanged(
      cfg,
      absPath,
      filename,
      pendingKey,
      capturedIdentity,
      ctx,
    );
    replacedDuringDispatch = archiveOutcome.replaced;
    stageStranded = archiveOutcome.stageStranded === true;
  }

  if (!stageStranded) {
    await removePendingDropRecord(cfg.pendingDirAbs, pendingKey);
  }

  if (replacedDuringDispatch) {
    ctx.logger.info(
      `inbox-folder: ${filename} was replaced while awaiting dispatch ack; skipping archive of newer version and scheduling re-ingest`,
    );
    cfg.scheduleRescan(absPath, ctx);
  }
}

export function createInboxFolderSource(opts: InboxFolderSourceOpts): IngestionSource {
  if (!opts.inboxDir || typeof opts.inboxDir !== 'string') {
    throw new Error('InboxFolderSource: inboxDir is required (typical: ~/.gbrain/inbox)');
  }
  const id = opts.id ?? 'inbox-folder';
  const kind = 'inbox-folder';
  const inboxDirAbs = resolve(opts.inboxDir);
  const archiveSubdir = opts.archiveSubdir ?? '.archived';
  const snapshotSubdir = opts.snapshotSubdir ?? '.snapshots';
  const pendingSubdir = opts.pendingSubdir ?? '.pending';
  const rejectedSubdir = opts.rejectedSubdir ?? '.rejected';
  const archiveDirAbs = join(inboxDirAbs, archiveSubdir);
  const snapshotDirAbs = opts.snapshotDir ? resolve(opts.snapshotDir) : join(inboxDirAbs, snapshotSubdir);
  const pendingDirAbs = join(inboxDirAbs, pendingSubdir);
  const rejectedDirAbs = join(inboxDirAbs, rejectedSubdir);
  const archiveAfterEmit = opts.archiveAfterEmit ?? true;
  const writeRejectedReason = opts.writeRejectedReason ?? false;
  const maxInputBytes = opts.maxInputBytes ?? DEFAULT_SNAPSHOT_MAX_BYTES;
  const awaitStabilityMs = opts.awaitStabilityMs ?? DEFAULT_STABILITY_MS;
  const debounceMs = opts.debounceMs ?? DEFAULT_DEBOUNCE_MS;

  let watcher: FSWatcher | null = null;
  const pending: Map<string, NodeJS.Timeout> = new Map();

  const internalDirs = [archiveDirAbs, snapshotDirAbs, pendingDirAbs, rejectedDirAbs];

  function isUnderInternalDir(absPath: string): boolean {
    const resolved = resolve(absPath);
    for (const d of internalDirs) {
      if (resolved === d || resolved.startsWith(d + '/')) return true;
    }
    return false;
  }

  const dropCtx: InboxDropContext = {
    id,
    kind,
    inboxDirAbs,
    archiveDirAbs,
    snapshotDirAbs,
    pendingDirAbs,
    rejectedDirAbs,
    archiveAfterEmit,
    writeRejectedReason,
    maxInputBytes,
    isUnderInternalDir,
    scheduleRescan: (p, ctx) => scheduleHandle(p, ctx),
    readSnapshot: opts._readSnapshotOverride ?? readConfinedSnapshot,
    ...(opts._afterStageForArchiveHook ? { afterStageForArchiveHook: opts._afterStageForArchiveHook } : {}),
  };

  async function handleAdd(absPath: string, ctx: IngestionSourceContext): Promise<void> {
    return handleInboxFileAdd(dropCtx, absPath, ctx);
  }

  function scheduleHandle(absPath: string, ctx: IngestionSourceContext): void {
    const existing = pending.get(absPath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      pending.delete(absPath);
      void handleAdd(absPath, ctx).catch((err) => {
        ctx.logger.error(
          `inbox-folder: unexpected error handling ${absPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, debounceMs);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref?: () => void }).unref!();
    }
    pending.set(absPath, timer);
  }

  return {
    id,
    kind,
    async start(ctx: IngestionSourceContext): Promise<void> {
      await mkdir(inboxDirAbs, { recursive: true });
      await mkdir(archiveDirAbs, { recursive: true });
      await ensurePrivateDir(snapshotDirAbs);
      await ensurePrivateDir(pendingDirAbs);

      // Reconcile any unacknowledged pending drops left over from a prior crash.
      const unacked = await listPendingDropRecords(pendingDirAbs);
      const pendingSnapshotReplays: PendingDropRecord[] = [];
      for (const rec of unacked) {
        const resolvedRec = resolve(rec.originalPath);
        const relRec = relative(inboxDirAbs, resolvedRec);
        if (
          !relRec ||
          relRec === '.' ||
          relativeEscapesRoot(relRec) ||
          isAbsolute(relRec) ||
          isUnderInternalDir(resolvedRec)
        ) {
          ctx.logger.warn(
            `inbox-folder: dropping pending record ${rec.key} whose path escapes inbox root`,
          );
          await removePendingDropRecord(pendingDirAbs, rec.key);
          continue;
        }
        if (rec.snapshotSha256 && SNAPSHOT_SHA256_RE.test(rec.snapshotSha256)) {
          pendingSnapshotReplays.push(rec);
        } else if (!existsSync(resolvedRec)) {
          await removePendingDropRecord(pendingDirAbs, rec.key);
        } else {
          scheduleHandle(resolvedRec, ctx);
        }
      }
      if (pendingSnapshotReplays.length > 0) {
        let nextIdx = 0;
        const workerCount = Math.min(STARTUP_REPLAY_CONCURRENCY, pendingSnapshotReplays.length);
        const runReplayWorker = async (): Promise<void> => {
          while (nextIdx < pendingSnapshotReplays.length) {
            const rec = pendingSnapshotReplays[nextIdx++]!;
            try {
              await replayPendingSnapshotRecord(dropCtx, rec, ctx);
            } catch (err) {
              ctx.logger.error(
                `inbox-folder: unexpected error replaying pending snapshot ${rec.key}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        };
        void Promise.all(Array.from({ length: workerCount }, () => runReplayWorker()));
      }

      // World-writable warning. mode & 0o002 = world-write bit set.
      try {
        const info = statSync(inboxDirAbs);
        if ((info.mode & 0o002) !== 0) {
          ctx.logger.warn(
            `inbox-folder: ${inboxDirAbs} is world-writable. Any unprivileged ` +
              `process on this host can plant content. Tighten with: ` +
              `chmod 700 ${inboxDirAbs}`,
          );
        }
      } catch (_err) {
        // Defensive.
      }

      const factory = opts._watchFactory ?? watch;
      const chokidarOpts: ChokidarOptions = {
        persistent: true,
        ignoreInitial: false,
        followSymlinks: false,
        ignored: (p: string) => isUnderInternalDir(p),
        awaitWriteFinish: {
          stabilityThreshold: awaitStabilityMs,
          pollInterval: 100,
        },
      };

      const w = factory(inboxDirAbs, chokidarOpts);
      watcher = w;

      w.on('error', (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(`inbox-folder: chokidar error: ${msg}`);
      });

      w.on('add', (path: string) => {
        if (isUnderInternalDir(path)) return;
        scheduleHandle(path, ctx);
      });

      ctx.abortSignal.addEventListener('abort', () => {
        for (const timer of pending.values()) clearTimeout(timer);
        pending.clear();
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        let settled = false;
        w.once('ready', () => {
          if (settled) return;
          settled = true;
          ctx.logger.info(`inbox-folder: ready, watching ${inboxDirAbs}`);
          resolveReady();
        });
        w.once('error', (err: unknown) => {
          if (settled) return;
          settled = true;
          rejectReady(err instanceof Error ? err : new Error(String(err)));
        });
        const safetyTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          rejectReady(new Error(`inbox-folder: chokidar did not emit 'ready' within 30s for ${inboxDirAbs}`));
        }, 30_000);
        if (typeof (safetyTimer as { unref?: () => void }).unref === 'function') {
          (safetyTimer as { unref?: () => void }).unref!();
        }
      });
    },

    async stop(): Promise<void> {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      if (watcher) {
        await watcher.close();
        watcher = null;
      }
    },

    async healthCheck() {
      if (!watcher) return { status: 'fail', message: 'watcher not initialized' };
      return { status: 'ok' };
    },
  };
}

/** For tests. */
export const __testing = {
  detectContentType,
  archiveDateFolder,
  uniqueArchivePath,
};
