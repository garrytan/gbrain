import { assertManagedFilesystemWrite } from '../core/persistence/filesystem-guard.ts';
import { atomicCopyFileSync, atomicWriteFileSync } from '../core/atomic-write.ts';
import { readFileSync, readdirSync, realpathSync, statSync, lstatSync, existsSync, unlinkSync, mkdirSync } from 'fs';
import { join, relative, extname, basename, dirname, resolve, sep } from 'path';
import { createHash } from 'crypto';
import type { BrainEngine } from '../core/engine.ts';
import { hashStorageFile, hashStoredObject, isStorageAlreadyExistsError, storedObjectMatchesHash, uploadUnchangedFile, type StorageBackend, type StorageConfig } from '../core/storage.ts';
import { executeRawJsonb, FILES_METADATA_MERGE_SQL, sqlQueryForEngine } from '../core/sql-query.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import {
  ensureUnboundOwnerClaimed,
  FILES_OWNERSHIP_UPSERT_WHERE_SQL,
  inspectFileUploadOwnership,
  isStoragePathUnrecorded,
  normalizeFileHash,
  readActivePageId,
  readUniqueActivePageForSlug,
  releaseUnboundOwnerClaim,
  storagePathConcurrentClaimError,
  storagePathExistsError,
} from '../core/engine-sql/file-upload-guard.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { attachedMark, claimForFolder, removeCommand } from '../core/persistence/stored-files.ts';
import { consentGate } from '../core/consent-cli.ts';
import { humanSize } from '../core/file-resolver.ts';
import { createProgress } from '../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../core/cli-options.ts';
import { firstPositionalArg, hasExplicitDryRunOrPreviewFlag } from './dry-run-args.ts';
import { dropRestoredPointer, existingPointer, isRedirectBreadcrumb, isTheStoredFile, parseRecordedSha256, pointerCheck, readRedirectPointer, removeCheckedPointer, replaceWithPointer, restoreCheck, validateRestoreStoragePath, writeNewFile } from './files-redirect-checks.ts';

/** Size threshold: files >= 100 MB use TUS resumable upload */
const SIZE_THRESHOLD = 100 * 1024 * 1024;

interface FileRecord {
  id: number;
  page_slug: string | null;
  filename: string;
  storage_path: string;
  mime_type: string | null;
  size_bytes: number | bigint | string | null;
  content_hash: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.heic': 'image/heic',
  '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.mpga': 'audio/mpeg',
  '.webm': 'video/webm', '.mpeg': 'video/mpeg',
  '.tiff': 'image/tiff', '.tif': 'image/tiff', '.dng': 'image/x-adobe-dng',
  '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export function getMimeType(filePath: string): string | null {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] || null;
}

function fileHash(filePath: string): string {
  return hashStorageFile(filePath);
}

export function formatFileSizeKb(rawSizeBytes: number | bigint | string | null): string {
  if (rawSizeBytes == null) return '?';
  const sizeBytes = Number(rawSizeBytes);
  return Number.isFinite(sizeBytes) && sizeBytes >= 0
    ? `${Math.round(sizeBytes / 1024)}KB`
    : '?';
}

/**
 * The message every storage-dependent `files` subcommand prints when there is
 * no backend. Exported so tests assert the contract without spawning a CLI.
 */
export function noStorageBackendMessage(op: string): string {
  return (
    `gbrain files ${op}: no storage backend configured — refusing to continue.\n` +
    `  The files table records metadata only (there is no blob column), so without a\n` +
    `  backend the bytes go nowhere while the DB claims they are stored.\n` +
    `  Fix: configure storage (see gbrain init storage settings), or keep the binary\n` +
    `  outside the brain and capture its extracted text instead.`
  );
}

async function refuseForMount(op: string): Promise<void> {
  const refusal = (await import('../core/brain-storage.ts')).mountStorageRefusal(`gbrain files ${op}`);
  if (refusal) throw refusal;
}

/**
 * Single precondition for every storage-dependent `files` subcommand (#4022).
 *
 * Class fix (see `noStorageBackendMessage`): `upload`, `sync`, and `redirect`
 * each tested storage permissively (`if (config?.storage)`) and then carried on
 * when the answer was "no" — inserting rows, printing "uploaded", and in
 * `redirect` unlinking local originals whose bytes had never left the machine.
 * Storage-dependent work must refuse up front rather than half-succeed, so this
 * exits BEFORE any DB write or local mutation.
 */
async function requireStorageBackend(
  op: string,
  opts?: { readOnly?: boolean },
): Promise<{ storage: StorageBackend; storageConfig: StorageConfig }> {
  await refuseForMount(op);
  const { loadConfig } = await import('../core/config.ts');
  const config = loadConfig();
  if (!config?.storage) {
    console.error(noStorageBackendMessage(op));
    process.exit(1);
  }
  const { createStorage } = await import('../core/storage.ts');
  const storageConfig = config.storage as StorageConfig;
  return { storage: await createStorage(storageConfig, opts), storageConfig };
}

export async function runFiles(engine: BrainEngine, args: string[]) {
  const subcommand = args[0];

  switch (subcommand) {
    case 'list':
      await listFiles(engine, args[1]);
      break;
    case 'upload':
      await uploadFile(engine, args.slice(1));
      break;
    case 'sync':
      await syncFiles(engine, args.slice(1));
      break;
    case 'verify':
      await verifyFiles(engine);
      break;
    case 'mirror':
      await mirrorFiles(args.slice(1));
      break;
    case 'unmirror':
      await unmirrorFiles(args.slice(1));
      break;
    case 'redirect':
      await redirectFiles(engine, args.slice(1));
      break;
    case 'restore':
      await restoreFiles(args.slice(1));
      break;
    case 'clean':
      await cleanFiles(args.slice(1));
      break;
    case 'upload-raw':
      await uploadRaw(engine, args.slice(1));
      break;
    case 'remove':
      await removeStoredFiles(engine, args.slice(1));
      break;
    case 'signed-url':
      await signedUrl(args.slice(1));
      break;
    case 'status':
      await filesStatus(args.slice(1));
      break;
    default:
      console.error(`Usage: gbrain files <command> [args]`);
      console.error(`  list [slug]               List files for a page (or all)`);
      console.error(`  upload <file> --page <slug>  Upload file linked to page`);
      console.error(`  upload-raw <file> --page <slug> [--type <type>]  Smart upload with .redirect.yaml pointer`);
      console.error(`  signed-url <path>         Generate signed URL for stored file`);
      console.error(`  sync <dir>                Upload directory to storage`);
      console.error(`  remove <storage-path>... [--yes]  Delete stored files no page has any more (irreversible)`);
      console.error(`  verify                    Verify all uploads match local`);
      console.error(`  mirror <dir> [--dry-run]  Mirror files to cloud storage`);
      console.error(`  unmirror <dir>            Remove mirror marker (files stay in storage)`);
      console.error(`  redirect <dir> [--dry-run]  Replace files with .redirect.yaml pointers`);
      console.error(`  restore <dir>             Download from storage, recreate local files`);
      console.error(`  clean <dir> [--yes]       Delete redirect pointers (irreversible)`);
      console.error(`  status                    Show migration status of directories`);
      process.exit(1);
  }
}

async function listFiles(engine: BrainEngine, slug?: string) {
  const sql = sqlQueryForEngine(engine);
  let rows;
  if (slug) {
    rows = await sql`SELECT * FROM files WHERE page_slug = ${slug} ORDER BY filename, id LIMIT 100`;
  } else {
    rows = await sql`SELECT * FROM files ORDER BY page_slug, filename, id LIMIT 100`;
  }

  if (rows.length === 0) {
    console.log(slug ? `No files for page: ${slug}` : 'No files stored.');
    return;
  }

  console.log(`${rows.length} file(s):`);
  for (const row of rows) {
    const size = formatFileSizeKb(row.size_bytes as FileRecord['size_bytes']);
    console.log(`  ${row.page_slug || '(unlinked)'} / ${row.filename}  [${size}, ${row.mime_type || '?'}]`);
  }
}

function parseSourceFlag(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--source' && i + 1 < args.length) return args[i + 1]!;
  }
  return null;
}

async function uploadAndRecordGuarded(
  engine: BrainEngine,
  storage: StorageBackend,
  p: {
    filePath: string; storagePath: string; pageSlug: string | null; filename: string;
    mimeType: string | null; sizeBytes: number; hash: string; contentHash: string;
    sourceId: string; targetPageId: number | null; exclusive: boolean;
    claimRollback: Awaited<ReturnType<typeof ensureUnboundOwnerClaimed>>;
    metadata: Record<string, unknown>;
    /** The file is attached to the page; without it the file belongs to the notes folder. The row it replaces, if any. */
    attach?: { over: { content_hash: string } | null };
    keepObjectOnDbError?: boolean;
  },
): Promise<OperationError | null> {
  let uploadedNewObject = false;
  try {
    await uploadUnchangedFile(storage, p.storagePath, p.filePath, p.hash, p.mimeType || undefined, { exclusive: p.exclusive });
    uploadedNewObject = p.exclusive;
  } catch (uploadErr) {
    if (p.exclusive && isStorageAlreadyExistsError(uploadErr) && await storedObjectMatchesHash(storage, p.storagePath, p.hash, p.sizeBytes)) {
      // Pre-existing untracked object has identical bytes — adopt it without overwriting.
    } else {
      await releaseUnboundOwnerClaim(engine, p.claimRollback);
      if (isStorageAlreadyExistsError(uploadErr)) return storagePathExistsError(p.storagePath, removeCommand([p.storagePath]));
      throw uploadErr;
    }
  }
  let written: boolean;
  try {
    written = await upsertGuardedFileRow(engine, {
      pageSlug: p.pageSlug, filename: p.filename, storagePath: p.storagePath, mimeType: p.mimeType,
      sizeBytes: p.sizeBytes, contentHash: p.contentHash, sourceId: p.sourceId, targetPageId: p.targetPageId,
      metadata: { ...p.metadata, ...(p.attach ? attachedMark(p.attach.over, p.hash, uploadedNewObject) : {}) },
    });
  } catch (dbErr) {
    await releaseUnboundOwnerClaim(engine, p.claimRollback);
    rethrowCapabilityRefusal(dbErr);
    if (uploadedNewObject && !p.keepObjectOnDbError && await isStoragePathUnrecorded(engine, p.storagePath)) {
      try {
        await storage.delete(p.storagePath);
      } catch { // silent-read-ok: best-effort cleanup of a newly uploaded object after DB error
      }
    }
    throw dbErr;
  }
  if (!written) {
    await releaseUnboundOwnerClaim(engine, p.claimRollback);
    return storagePathConcurrentClaimError(p.storagePath, { bytesReplaced: !p.exclusive });
  }
  return null;
}

async function upsertGuardedFileRow(
  engine: BrainEngine,
  p: { pageSlug: string | null; filename: string; storagePath: string; mimeType: string | null; sizeBytes: number; contentHash: string; sourceId: string; targetPageId: number | null; metadata: Record<string, unknown> },
): Promise<boolean> {
  const written = await executeRawJsonb(
    engine,
    `INSERT INTO files (page_slug, filename, storage_path, mime_type, size_bytes, content_hash, source_id, page_id, metadata)
     VALUES (COALESCE((SELECT p.slug FROM pages p WHERE p.id = $8 AND p.deleted_at IS NULL FOR SHARE), $1), $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     ON CONFLICT (storage_path) DO UPDATE SET
       content_hash = EXCLUDED.content_hash, size_bytes = EXCLUDED.size_bytes, mime_type = EXCLUDED.mime_type,
       source_id = CASE WHEN EXCLUDED.page_id IS NULL THEN files.source_id ELSE EXCLUDED.source_id END,
       page_id = COALESCE(EXCLUDED.page_id, files.page_id),
       page_slug = CASE WHEN EXCLUDED.page_id IS NULL THEN files.page_slug ELSE EXCLUDED.page_slug END,
       ${FILES_METADATA_MERGE_SQL}
     WHERE ${FILES_OWNERSHIP_UPSERT_WHERE_SQL}
     RETURNING 1`,
    [p.pageSlug, p.filename, p.storagePath, p.mimeType, p.sizeBytes, p.contentHash, p.sourceId, p.targetPageId],
    [p.metadata],
  );
  return written.length > 0;
}

function localFileMatchesHash(destPath: string, expectedSha256: string, expectedSize: number): boolean {
  try {
    const st = lstatSync(destPath);
    return st.isFile() && st.size === expectedSize && fileHash(destPath) === expectedSha256;
  } catch { // silent-read-ok: probe failure fails closed so an unverified existing file is never adopted
    return false;
  }
}

async function resolveUploadSourceWithTier(engine: BrainEngine, args: string[]) {
  const sourceArg = parseSourceFlag(args);
  const { ALL_SOURCES, resolveSourceWithTier } = await import('../core/source-resolver.ts');
  const resolved = await resolveSourceWithTier(engine, sourceArg);
  if (resolved.source_id === ALL_SOURCES) {
    throw opError(
      'invalid_params',
      'Cannot upload a file to all sources (__all__).',
      'Pass a single registered source with --source (run `gbrain sources list` to see registered sources).',
    );
  }
  return resolved;
}

async function resolveUploadSourceId(engine: BrainEngine, args: string[]): Promise<string> {
  return (await resolveUploadSourceWithTier(engine, args)).source_id;
}

async function uploadFile(engine: BrainEngine, args: string[]) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const filePath = firstPositionalArg(args, new Set(['--page', '--source']));
  const pageSlug = args.find((a, i) => args[i - 1] === '--page') || null;

  if (!filePath || !existsSync(filePath)) {
    console.error('Usage: gbrain files upload <file> --page <slug>');
    process.exit(1);
  }

  if (dryRun) {
    const stat = statSync(filePath);
    const hash = fileHash(filePath);
    const filename = basename(filePath);
    const storagePath = pageSlug ? `${pageSlug}/${filename}` : `unsorted/${hash.slice(0, 8)}-${filename}`;
    console.log(`Dry run: would upload ${filePath} (${humanSize(stat.size)}) to ${storagePath}. (no side effects)`);
    return;
  }

  // Precondition first: a backend-less upload can only produce a phantom row
  // (metadata for bytes that were never stored), so refuse before touching the
  // DB or reporting anything as uploaded.
  const { storage, storageConfig } = await requireStorageBackend('upload');

  const stat = statSync(filePath);
  const hash = fileHash(filePath);
  const filename = basename(filePath);
  const storagePath = pageSlug ? `${pageSlug}/${filename}` : `unsorted/${hash.slice(0, 8)}-${filename}`;
  const mimeType = getMimeType(filePath);

  const sourceId = await resolveUploadSourceId(engine, args);
  const targetPageId = await readActivePageId(engine, sourceId, pageSlug);
  const ownership = await inspectFileUploadOwnership(engine, {
    storagePath,
    sourceId,
    pageSlug,
    targetPageId,
    filename,
    hash,
    remote: false,
  });
  if (ownership.kind === 'conflict') throw ownership.error;

  // Check for existing file by hash — but only trust the row when it belongs
  // to this target AND the BACKEND really holds the object (#4302); vanished
  // bytes must re-upload.
  if (ownership.kind === 'owned' && normalizeFileHash(ownership.row.content_hash) === hash) {
    let inBackend = false;
    try {
      inBackend = await storage.exists(storagePath);
    } catch { /* probe failure → treat as absent, re-upload below */ }
    if (inBackend) {
      await ensureUnboundOwnerClaimed(engine, ownership, { storagePath, sourceId, targetPageId, pageSlug, filename });
      console.log(`File already uploaded (hash match): ${storagePath}`);
      return;
    }
  }

  const claimRollback = await ensureUnboundOwnerClaimed(engine, ownership, { storagePath, sourceId, targetPageId, pageSlug, filename });
  const method = stat.size >= SIZE_THRESHOLD ? 'TUS resumable' : 'standard';
  console.log(`Uploading ${humanSize(stat.size)} via ${method}...`);
  const conflict = await uploadAndRecordGuarded(engine, storage, {
    filePath, storagePath, pageSlug, filename, mimeType, sizeBytes: stat.size, hash, contentHash: hash,
    sourceId, targetPageId, exclusive: ownership.kind === 'free', claimRollback,
    metadata: { storage: storageConfig.backend },
    attach: { over: ownership.kind === 'owned' ? ownership.row : null },
  });
  if (conflict) throw conflict;

  console.log(`Uploaded: ${storagePath} (${humanSize(stat.size)})`);
}

/**
 * Smart upload with size routing and .redirect.yaml pointer creation.
 *
 * Size routing:
 *   < 100 MB text/PDF  → stays in git (brain repo), no cloud upload
 *   >= 100 MB OR media  → upload to cloud storage, create .redirect.yaml pointer
 *
 * The .redirect.yaml pointer stays in the brain repo so git tracks what was stored.
 * On a managed canonical worktree the pointer write is refused before the upload (#7346).
 */
async function uploadRaw(engine: BrainEngine, args: string[]) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const filePath = firstPositionalArg(args, new Set(['--page', '--type', '--source']));
  const pageSlug = args.find((a, i) => args[i - 1] === '--page') || null;
  const fileType = args.find((a, i) => args[i - 1] === '--type') || null;
  const noPointer = args.includes('--no-pointer');

  if (!filePath || !existsSync(filePath)) {
    console.error('Usage: gbrain files upload-raw <file> --page <slug> [--type <type>] [--no-pointer]');
    process.exit(1);
  }

  const stat = statSync(filePath);
  const filename = basename(filePath);
  // A file argument that IS `.` or `..` makes basename() return that
  // literal string back rather than a real leaf filename (a trailing
  // separator, e.g. `foo/`, is stripped by basename() to `foo` — not
  // affected). The git-storage branch below joins this value onto its
  // sidecar dest dir (`destDir/${filename}`) — a `..` segment there walks
  // the join back up OUT of the intended `.raw/<page>/` dir before the
  // copy. Reject early with a clear error instead of letting it silently
  // resolve to the parent dir and fail deep inside copyFileSync with a
  // confusing OS-level error.
  if (filename === '.' || filename === '..') {
    console.error(`files upload-raw: "${filePath}" does not name a real file (resolves to "${filename}").`);
    process.exit(1);
  }
  const mimeType = getMimeType(filePath);
  const isMedia = mimeType?.startsWith('video/') || mimeType?.startsWith('audio/') || mimeType?.startsWith('image/');
  const needsCloud = stat.size >= SIZE_THRESHOLD || isMedia;

  if (!needsCloud) {
    // #2297: small text/PDF files "stay in git" — which used to mean the
    // command did NOTHING (no repo copy, no files row) while printing
    // success:true. Actually bank the file: copy it into the page's .raw/
    // sidecar dir inside the brain repo and record a files row so
    // `gbrain files list` / `verify` can see it.
    if (!pageSlug) {
      console.error('files upload-raw: --page <slug> is required for git-storage (small text/PDF) files.');
      process.exit(1);
    }
    const { resolvePageWriteTarget } = await import('../core/write-through.ts');
    const sourceId = await resolveUploadSourceId(engine, args);
    const target = await resolvePageWriteTarget(engine, pageSlug, sourceId);
    if (!target.ok) {
      console.error(
        `files upload-raw: cannot resolve a brain-repo destination for page "${pageSlug}" ` +
        `(${target.skipped}). Configure sync.repo_path (or the source's local_path), ` +
        `or use \`gbrain files upload\` with a cloud storage backend.`,
      );
      process.exit(1);
    }
    // <pageDir>/.raw/<page-name>/<basename> — sidecar layout next to the
    // page's canonical markdown artifact.
    const pageDir = dirname(target.filePath);
    const pageName = basename(target.filePath).replace(/\.md$/i, '');
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- pageDir/pageName derive from resolvePageWriteTarget's brain-repo target for the operator's own --page slug; upload-raw is a trusted-local CLI lane (runFiles is wired only from cli.ts, remote:false — the MCP file_upload op is a separate localOnly handler)
    const destDir = join(pageDir, '.raw', pageName);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- filename is basename() of the operator's own CLI file arg (basename yields a single separator-free segment), joined under the brain-repo sidecar dir above
    const dest = join(destDir, filename);
    if (dryRun) {
      const hash = fileHash(filePath);
      const storagePath = relative(target.writeRoot, dest);
      console.log(JSON.stringify({
        dry_run: true,
        storage: 'git',
        path: dest,
        storagePath,
        size: stat.size,
        size_human: humanSize(stat.size),
        hash: `sha256:${hash}`,
      }));
      return;
    }
    const storagePath = relative(target.writeRoot, dest);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- identity comparison only (skip self-copy when source already IS the dest); no fs path is derived from this expression
    const needsCopy = resolve(dest) !== resolve(filePath);
    if (needsCopy) {
      // #5963: refuse on a managed root before mkdir, so a refused upload leaves no empty .raw/ directory.
      const refusal = (await import('../core/raw-file-upload.ts')).managedRawUploadRefusal(dest, filePath, pageSlug);
      if (refusal) throw refusal;
    }
    const hash = fileHash(filePath);
    const targetPageId = await readActivePageId(engine, sourceId, pageSlug);
    const ownership = await inspectFileUploadOwnership(engine, {
      storagePath,
      sourceId,
      pageSlug,
      targetPageId,
      filename,
      hash,
      remote: false,
    });
    if (ownership.kind === 'conflict') throw ownership.error;

    const claimRollback = await ensureUnboundOwnerClaimed(engine, ownership, { storagePath, sourceId, targetPageId, pageSlug, filename });
    const exclusive = ownership.kind === 'free';
    let copiedExclusively = false;
    if (needsCopy) {
      mkdirSync(destDir, { recursive: true });
      try {
        atomicCopyFileSync(filePath, dest, { exclusive });
        copiedExclusively = exclusive;
      } catch (copyErr) {
        if (exclusive && isStorageAlreadyExistsError(copyErr) && localFileMatchesHash(dest, hash, stat.size)) {
          // Pre-existing untracked git sidecar file has identical bytes — adopt it without overwriting.
        } else {
          await releaseUnboundOwnerClaim(engine, claimRollback);
          if (isStorageAlreadyExistsError(copyErr)) throw storagePathExistsError(storagePath);
          throw copyErr;
        }
      }
    }
    let written: boolean;
    try {
      written = await upsertGuardedFileRow(engine, {
        pageSlug, filename, storagePath, mimeType, sizeBytes: stat.size, contentHash: 'sha256:' + hash, sourceId, targetPageId,
        metadata: { storage: 'git', ...(fileType ? { type: fileType } : {}) },
      });
    } catch (dbErr) {
      await releaseUnboundOwnerClaim(engine, claimRollback);
      rethrowCapabilityRefusal(dbErr);
      if (copiedExclusively && await isStoragePathUnrecorded(engine, storagePath)) {
        try {
          unlinkSync(dest);
        } catch { /* best effort cleanup */ }
      }
      throw dbErr;
    }
    if (!written) {
      await releaseUnboundOwnerClaim(engine, claimRollback);
      throw storagePathConcurrentClaimError(storagePath, { bytesReplaced: !exclusive && needsCopy });
    }
    console.log(JSON.stringify({
      success: true,
      storage: 'git',
      path: dest,
      storagePath,
      size: stat.size,
      size_human: humanSize(stat.size),
      hash: `sha256:${hash}`,
    }));
    return;
  }

  if (dryRun) {
    const hash = fileHash(filePath);
    const storagePath = pageSlug ? `${pageSlug}/${filename}` : `unsorted/${hash.slice(0, 8)}-${filename}`;
    console.log(JSON.stringify({
      dry_run: true,
      storage: 'cloud',
      storagePath,
      pointerPath: !noPointer && pageSlug ? filePath + '.redirect.yaml' : null,
      size: stat.size,
      size_human: humanSize(stat.size),
      hash: `sha256:${hash}`,
    }));
    return;
  }

  // Upload to cloud storage
  await refuseForMount('upload-raw');
  const { loadConfig } = await import('../core/config.ts');
  const config = loadConfig();
  if (!config?.storage) {
    console.error('No storage backend configured. Run gbrain init with storage settings.');
    console.error('Or use gbrain files upload for manual uploads.');
    process.exit(1);
  }

  if (!noPointer && pageSlug) {
    const refusal = (await import('../core/raw-file-upload.ts')).managedPointerRefusal(filePath, pageSlug, fileType);
    if (refusal) throw refusal;
  }

  const { createStorage } = await import('../core/storage.ts');
  const storage = await createStorage(config.storage as any);
  const hash = fileHash(filePath);
  const storagePath = pageSlug ? `${pageSlug}/${filename}` : `unsorted/${hash.slice(0, 8)}-${filename}`;
  const bucket = (config.storage as any).bucket || 'brain-files';
  const backend = (config.storage as StorageConfig).backend;
  const reference = `${backend}://${bucket}/${storagePath}`;

  const sourceId = await resolveUploadSourceId(engine, args);
  const targetPageId = await readActivePageId(engine, sourceId, pageSlug);
  const ownership = await inspectFileUploadOwnership(engine, {
    storagePath,
    sourceId,
    pageSlug,
    targetPageId,
    filename,
    hash,
    remote: false,
  });
  if (ownership.kind === 'conflict') throw ownership.error;

  const claimRollback = await ensureUnboundOwnerClaimed(engine, ownership, { storagePath, sourceId, targetPageId, pageSlug, filename });
  await claimForFolder(engine, storagePath);
  const method = stat.size >= SIZE_THRESHOLD ? 'TUS resumable' : 'standard';
  console.error(`Uploading ${humanSize(stat.size)} via ${method}...`);
  const conflict = await uploadAndRecordGuarded(engine, storage, {
    filePath, storagePath, pageSlug, filename, mimeType, sizeBytes: stat.size, hash, contentHash: 'sha256:' + hash,
    sourceId, targetPageId, exclusive: ownership.kind === 'free', claimRollback,
    metadata: { storage: backend, ...(fileType ? { type: fileType } : {}), upload_method: method },
  });
  if (conflict) throw conflict;

  // Create .redirect.yaml pointer in the brain repo
  let pointerPath: string | null = null;
  if (!noPointer && pageSlug) {
    const { stringify } = await import('../core/yaml-lite.ts');
    const pointer = stringify({
      target: reference,
      bucket,
      storage_path: storagePath,
      size: stat.size,
      size_human: humanSize(stat.size),
      hash: `sha256:${hash}`,
      mime: mimeType || 'application/octet-stream',
      uploaded: new Date().toISOString(),
      ...(fileType ? { type: fileType } : {}),
    });
    // Write pointer next to the original file
    pointerPath = filePath + '.redirect.yaml';
    atomicWriteFileSync(pointerPath, pointer);
    console.error(`Pointer written: ${pointerPath}`);
  }

  // Output JSON for scripting
  console.log(JSON.stringify({
    success: true,
    storage: backend,
    storagePath,
    bucket,
    reference,
    pointerPath,
    size: stat.size,
    size_human: humanSize(stat.size),
    hash: `sha256:${hash}`,
    upload_method: method,
  }));
}

/** Deletes stored files that no page and no kept copy has any more: what a purge kept because it may be the only copy. */
async function removeStoredFiles(engine: BrainEngine, args: string[]) {
  const json = args.includes('--json'), paths = [...new Set(args.filter(a => !a.startsWith('--')))];
  if (!paths.length) throw opError('invalid_params', 'Name the stored files to delete.', 'Usage: gbrain files remove <storage-path>... [--yes] [--json]');
  const { storage } = await requireStorageBackend('remove');
  const refuseUsed = async () => {
    const [row] = await engine.executeRaw<{ path: string; page: string | null }>('SELECT storage_path AS path, page_slug AS page FROM files WHERE storage_path = ANY($1::text[]) ORDER BY 1 LIMIT 1', [paths]);
    if (row) throw opError('invalid_params', `${row.path} is still listed${row.page ? ` for the page ${row.page}` : ''}, so nothing was deleted.`, 'Only files that no page has any more can be removed this way.');
    const free = await blobsNoCopyNeeds(engine, paths), kept = paths.find(path => !free.includes(path));
    if (kept) throw opError('invalid_params', `${kept} is still needed by the kept copy of a deleted page, so nothing was deleted.`, 'List the copies with gbrain pages kept. Erase that copy first if the file should go.');
  };
  const { blobsNoCopyNeeds } = await import('../core/persistence/kept-pages.ts');
  await refuseUsed();
  const there = await Promise.all(paths.map(path => storage.exists(path))), missing = paths.filter((_, i) => !there[i]), stored = paths.filter((_, i) => there[i]);
  if (hasExplicitDryRunOrPreviewFlag(args)) {
    console.log(`Dry run: ${stored.length ? `would delete ${stored.join(', ')} from the file storage` : 'none of these is in the file storage'}. (no side effects)`);
    return;
  }
  if (stored.length) {
    const names = stored.join(', '), argv = ['gbrain', 'files', 'remove', ...stored, ...(json ? ['--json'] : [])];
    const authorized = await consentGate({ command: 'files remove', effects: ['destructive'], actor: 'agent', what: `Delete from the file storage: ${names}`,
      why: 'A stored file that no page has any more may be the only copy of a file from the notes folder.', risk: 'GBrain cannot bring a deleted file back. A .redirect.yaml file in the notes folder that points to it then leads nowhere.',
      user_message: `Delete ${names} from the file storage for good? It may be the only copy.`, argv: [...argv, '--yes'], preview_argv: ['gbrain', 'files', 'signed-url', stored[0]!], args }, { json });
    if (!authorized) return;
    await refuseUsed();
    for (const path of stored) await storage.delete(path);
  }
  if (missing.length) setCliExitVerdict(1);
  console.log(json ? JSON.stringify({ deleted: stored, ...(missing.length ? { not_in_storage: missing } : {}) }, null, 2)
    : [...(stored.length ? [`Deleted from the file storage: ${stored.join(', ')}`] : []), ...(missing.length ? [`Not in the file storage: ${missing.join(', ')}`] : [])].join('\n'));
}

/** Generate a signed URL for a stored file */
async function signedUrl(args: string[]) {
  const storagePath = args.find(a => !a.startsWith('--'));
  if (!storagePath) {
    console.error('Usage: gbrain files signed-url <storage-path>');
    process.exit(1);
  }

  await refuseForMount('signed-url');
  const { loadConfig } = await import('../core/config.ts');
  const config = loadConfig();
  if (!config?.storage) {
    console.error('No storage backend configured.');
    process.exit(1);
  }

  const { createStorage } = await import('../core/storage.ts');
  const storage = await createStorage(config.storage as any);
  const url = await storage.getUrl(storagePath);
  console.log(url);
}

async function syncFiles(engine: BrainEngine, args: string[]) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const dir = firstPositionalArg(args, new Set(['--source']));
  if (!dir || !existsSync(dir)) {
    console.error('Usage: gbrain files sync <directory>');
    process.exit(1);
  }

  const files = collectFiles(dir);
  if (dryRun) {
    for (const f of files) { console.log(`  Would sync: ${relative(dir, f)}`); }
    console.log(`Dry run: ${files.length} file(s) would be synced from ${dir}. (no side effects)`);
    return;
  }

  // Pre-fix this command inserted a `files` row per file and reported them as
  // "uploaded" without ever calling the storage backend — every row it produced
  // was a phantom, even on a brain WITH storage configured.
  const { storage, storageConfig } = await requireStorageBackend('sync');
  const resolvedSource = await resolveUploadSourceWithTier(engine, args);
  const defaultSourceId = resolvedSource.source_id;
  const sourcePinned = resolvedSource.tier !== 'seed_default';

  console.log(`Found ${files.length} files to sync`);

  let uploaded = 0;
  let skipped = 0;
  let conflicts = 0;

  const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
  progress.start('files.sync', files.length);

  for (let i = 0; i < files.length; i++) {
    const filePath = files[i];
    const relativePath = relative(dir, filePath);

    progress.tick(1);

    const stat = statSync(filePath);
    const hash = fileHash(filePath);
    const filename = basename(filePath);
    const storagePath = relativePath.replace(/\\/g, '/');
    const mimeType = getMimeType(filePath);

    // Infer page slug from normalized directory structure
    const pathParts = storagePath.split('/');
    const pageSlug = pathParts.length > 1 ? pathParts.slice(0, -1).join('/') : null;

    let sourceId = defaultSourceId;
    let targetPageId = await readActivePageId(engine, sourceId, pageSlug);
    if (!sourcePinned && targetPageId === null && pageSlug) {
      const unique = await readUniqueActivePageForSlug(engine, pageSlug);
      if (unique) {
        sourceId = unique.sourceId;
        targetPageId = unique.pageId;
      }
    }

    const ownership = await inspectFileUploadOwnership(engine, {
      storagePath,
      sourceId,
      pageSlug,
      targetPageId,
      filename,
      hash,
      remote: false,
    });
    if (ownership.kind === 'conflict') {
      console.error(`  CONFLICT ${storagePath}: ${ownership.error.message}`);
      conflicts++;
      continue;
    }

    await claimForFolder(engine, storagePath);
    if (ownership.kind === 'owned' && normalizeFileHash(ownership.row.content_hash) === hash) {
      let inBackend = false;
      try {
        inBackend = await storage.exists(storagePath);
      } catch { // silent-read-ok: probe failure treats object as absent so sync re-uploads
      }
      if (inBackend) {
        try {
          await ensureUnboundOwnerClaimed(engine, ownership, { storagePath, sourceId, targetPageId, pageSlug, filename });
        } catch (claimErr) {
          if (claimErr instanceof OperationError) {
            console.error(`  CONFLICT ${storagePath}: ${claimErr.message}`);
            conflicts++;
            continue;
          }
          throw claimErr;
        }
        skipped++;
        continue;
      }
    }

    let claimRollback;
    try {
      claimRollback = await ensureUnboundOwnerClaimed(engine, ownership, { storagePath, sourceId, targetPageId, pageSlug, filename });
    } catch (claimErr) {
      if (claimErr instanceof OperationError) {
        console.error(`  CONFLICT ${storagePath}: ${claimErr.message}`);
        conflicts++;
        continue;
      }
      throw claimErr;
    }

    const conflict = await uploadAndRecordGuarded(engine, storage, {
      filePath, storagePath, pageSlug, filename, mimeType, sizeBytes: stat.size, hash, contentHash: hash,
      sourceId, targetPageId, exclusive: ownership.kind === 'free', claimRollback,
      metadata: { storage: storageConfig.backend },
      keepObjectOnDbError: true,
    });
    if (conflict) {
      console.error(`  CONFLICT ${storagePath}: ${conflict.message} ${conflict.suggestion ?? ''}`.trimEnd());
      conflicts++;
      continue;
    }

    uploaded++;
  }

  progress.finish();
  if (conflicts > 0) {
    setCliExitVerdict(1);
    console.log(`Files sync complete: ${uploaded} uploaded, ${skipped} skipped (unchanged), ${conflicts} conflict(s)`);
    return;
  }
  // Stdout summary preserved for scripts/tests that grep for it.
  console.log(`Files sync complete: ${uploaded} uploaded, ${skipped} skipped (unchanged)`);
}

async function verifyFiles(engine: BrainEngine) {
  const sql = sqlQueryForEngine(engine);
  const rows = await sql`SELECT * FROM files ORDER BY storage_path LIMIT 1000`;

  if (rows.length === 0) {
    console.log('No files to verify.');
    return;
  }

  // Pre-fix this loop asked only "does the ROW carry a hash and a path" — true
  // for any row an INSERT produced — and then printed a hardcoded
  // "0 mismatches, 0 missing". `missing` was declared and never incremented.
  // So the one command whose job is catching un-stored files reported phantom
  // rows as "verified". The check that matters is byte existence at
  // storage_path, which requires the backend (#4022) — except git-lane rows
  // (#4302), which verify against the brain repo on disk.
  let verified = 0;
  let mismatches = 0;
  let missing = 0;
  // #4022: cloud rows with no configured (or constructible) backend are
  // UNVERIFIABLE, never "verified" — almost certainly phantoms left by a
  // backend-less upload/sync. Counted per row so a git-lane-only brain
  // still passes without a backend.
  let unverifiable = 0;

  // #4302: verify against the actual bytes, not just DB row shape. Cloud rows
  // are probed via storage.exists (+ hash-checked via download for small
  // objects); git-storage rows (metadata.storage === 'git', the upload-raw
  // small-file lane) are checked against the brain repo on disk.
  const { loadConfig } = await import('../core/config.ts');
  const config = loadConfig();
  const storage = config?.storage && !(await import('../core/brain-storage.ts')).mountStorageRefusal('gbrain files verify')
    ? await (await import('../core/storage.ts')).createStorage(config.storage as any).catch(() => null)
    : null;
  const repoPath = await engine.getConfig('sync.repo_path').catch(() => null);
  // Git-lane root resolution mirrors upload-raw's resolvePageWriteTarget:
  // storage_path was banked relative to the row's OWNING source's local_path
  // when that source has its own working tree, with sync.repo_path only as
  // the fallback. Joining every row against sync.repo_path falsely reported
  // MISSING (or hash-checked the wrong file) for separate-tree sources.
  const sourceLocalPathCache = new Map<string, string | null>();
  const gitRootFor = async (sourceId: unknown): Promise<string | null> => {
    const sid = typeof sourceId === 'string' && sourceId ? sourceId : null;
    if (!sid) return repoPath ? String(repoPath) : null;
    if (!sourceLocalPathCache.has(sid)) {
      let localPath: string | null = null;
      try {
        const srcRows = await sql`SELECT local_path FROM sources WHERE id = ${sid}`;
        localPath = srcRows[0]?.local_path ? String(srcRows[0].local_path) : null;
      } catch { /* sources table unavailable — fall back to sync.repo_path */ }
      sourceLocalPathCache.set(sid, localPath);
    }
    return sourceLocalPathCache.get(sid) ?? (repoPath ? String(repoPath) : null);
  };
  const HASH_CHECK_MAX_BYTES = 10 * 1024 * 1024;
  const normalizeHash = (h: string) => h.replace(/^sha256:/, '');

  for (const row of rows) {
    if (!row.content_hash || !row.storage_path) {
      mismatches++;
      console.error(`  MISMATCH: ${row.storage_path} (missing hash or path)`);
      continue;
    }
    const storagePath = String(row.storage_path);
    const meta = (typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata) as Record<string, unknown> | null;
    if (meta?.storage === 'git') {
      const gitRoot = await gitRootFor(row.source_id);
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- gitRoot is the operator-written sources.local_path / sync.repo_path config; storage_path rows are banked exclusively by trusted-local writers (upload-raw's relative(writeRoot, dest) on the CLI, plus the localOnly file_upload op) — files verify is itself a CLI-only read that hash-compares and reports, never serves content
      const local = gitRoot ? join(gitRoot, storagePath) : null;
      if (!local || !existsSync(local)) {
        missing++;
        console.error(`  MISSING: ${row.storage_path} (git-storage file not in brain repo)`);
      } else if (normalizeHash(fileHash(local)) !== normalizeHash(String(row.content_hash))) {
        mismatches++;
        console.error(`  MISMATCH: ${row.storage_path} (repo file hash differs from DB record)`);
      } else {
        verified++;
      }
      continue;
    }
    if (storage) {
      const present = await storage.exists(storagePath).catch(() => false);
      if (!present) {
        missing++;
        console.error(`  MISSING: ${row.storage_path} (not in storage backend)`);
        continue;
      }
      const size = row.size_bytes == null ? null : Number(row.size_bytes);
      if (size !== null && size <= HASH_CHECK_MAX_BYTES) {
        try {
          const bytes = await storage.download(storagePath);
          const actual = createHash('sha256').update(bytes).digest('hex');
          if (actual !== normalizeHash(String(row.content_hash))) {
            mismatches++;
            console.error(`  MISMATCH: ${row.storage_path} (backend hash differs from DB record)`);
            continue;
          }
        } catch { /* download hiccup — exists() already vouched; count verified */ }
      }
      verified++;
    } else {
      // #4022: no backend — byte existence cannot be checked; report, never vouch.
      unverifiable++;
      console.error(`  UNVERIFIABLE: ${row.storage_path} (no storage backend configured)`);
    }
  }
  if (unverifiable > 0) {
    console.error(
      `gbrain files verify: ${unverifiable} cloud file row(s) recorded, but no storage backend is configured.\n` +
      `  Byte existence cannot be checked and these rows cannot be retrieved, so they are\n` +
      `  reported as UNVERIFIABLE rather than "verified" — almost certainly phantoms left by\n` +
      `  a backend-less upload/sync. Configure storage, or delete the rows.`,
    );
  }

  // Always report the real counts — never a hardcoded pair.
  console.log(`${verified} files verified, ${mismatches} mismatches, ${missing} missing, ${unverifiable} unverifiable`);
  if (mismatches > 0 || missing > 0 || unverifiable > 0) {
    console.error(`VERIFY FAILED: ${mismatches} mismatches, ${missing} missing, ${unverifiable} unverifiable.`);
    console.error(`Run: gbrain files sync --retry-failed`);
    process.exit(1);
  }
}

// ─────────────────────────────────────────────────────────────────
// File Migration Commands (mirror → redirect → clean lifecycle)
// ─────────────────────────────────────────────────────────────────

function toStorageRelPath(dir: string, filePath: string): string {
  const rel = relative(dir, filePath).split(sep).join('/');
  if (
    !rel
    || rel !== rel.trim()
    || /[\x00-\x1f\x7f\\]/.test(rel)
    || rel.startsWith('/')
    || rel.endsWith('/')
    || rel.split('/').some(s => s === '' || s === '.' || s === '..')
  ) {
    throw new Error(`Invalid relative storage path for ${filePath}`);
  }
  return rel;
}

function sanitizeMirrorPrefix(raw: string | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  if (/[\x00-\x1f\x7f\\]/.test(trimmed) || trimmed.startsWith('/')) {
    throw new Error(`Blocked: .supabase marker prefix is invalid: ${raw}`);
  }
  const stripped = trimmed.replace(/\/+$/, '');
  if (!stripped) return '';
  if (stripped.split('/').some(s => s === '' || s === '.' || s === '..')) {
    throw new Error(`Blocked: .supabase marker prefix contains unsafe segment: ${raw}`);
  }
  return `${stripped}/`;
}

// #12984: unversioned mirrors recorded '.', './', or './sub/' for current-directory / relative paths.
function readMirrorPrefix(marker: { prefix?: string; key_version?: string }): string {
  if (marker.key_version === undefined && typeof marker.prefix === 'string') {
    const trimmed = marker.prefix.trim();
    if (/^\.(?:\/\.)*\/?$/.test(trimmed)) return '';
    if (trimmed.startsWith('./')) {
      const rest = trimmed.replace(/^(?:\.\/)+/, '');
      if (!rest || /^\.(?:\/\.)*\/?$/.test(rest)) return '';
      return sanitizeMirrorPrefix(rest);
    }
  }
  return sanitizeMirrorPrefix(marker.prefix);
}

function computeMirrorPrefix(dir: string): string {
  const canonicalDir = realpathSync(dir);
  const rawBase = basename(canonicalDir).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+|\.+$/g, '');
  const safeBase = rawBase || 'dir';
  const dirHash = createHash('sha256').update(canonicalDir).digest('hex').slice(0, 12);
  return `${safeBase}-${dirHash}/`;
}

async function mirrorFiles(args: string[]) {
  const dir = firstPositionalArg(args, new Set(['--source']));
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  if (!dir || !existsSync(dir)) { console.error('Usage: gbrain files mirror <dir> [--dry-run]'); process.exit(1); }

  const { parse: parseYaml, stringify } = await import('../core/yaml-lite.ts');
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is the local operator's CLI directory argument and '.supabase' is a constant marker filename
  const markerPath = join(dir, '.supabase');
  let prefix: string;
  if (existsSync(markerPath)) {
    const existing = parseYaml(readFileSync(markerPath, 'utf-8'));
    const existingPrefix = readMirrorPrefix(existing);
    const isLegacyBasenameMarker = existing.key_version !== '2' && existingPrefix === sanitizeMirrorPrefix(`${basename(realpathSync(dir))}/`);
    prefix = isLegacyBasenameMarker ? computeMirrorPrefix(dir) : (existingPrefix || computeMirrorPrefix(dir));
  } else {
    prefix = computeMirrorPrefix(dir);
  }

  const files = collectFiles(dir).filter(f => !isRedirectBreadcrumb(f));
  console.log(`Found ${files.length} files to mirror`);

  if (dryRun) {
    for (const f of files) { console.log(`  Would upload: ${prefix}${toStorageRelPath(dir, f)}`); }
    console.log(`\nDry run: ${files.length} files would be uploaded.`);
    return;
  }

  const { storage, storageConfig } = await requireStorageBackend('mirror');
  assertManagedFilesystemWrite(markerPath);

  const plan: Array<{
    filePath: string;
    storagePath: string;
    localHash: string;
    mime: string | null;
    action: 'upload' | 'unchanged';
  }> = [];
  let unchanged = 0;
  let conflicts = 0;
  for (const filePath of files) {
    const relPath = toStorageRelPath(dir, filePath);
    const storagePath = `${prefix}${relPath}`;
    const localHash = fileHash(filePath);
    const remoteExists = await storage.exists(storagePath);
    if (remoteExists) {
      const remote = await hashStoredObject(storage, storagePath);
      if (remote.sha256 === localHash) {
        unchanged++;
        plan.push({ filePath, storagePath, localHash, mime: null, action: 'unchanged' });
        continue;
      }
      console.error(
        `  CONFLICT ${storagePath}: remote storage already holds different content ` +
        `(local sha256:${localHash.slice(0, 12)}, remote sha256:${remote.sha256.slice(0, 12)}) — refusing to overwrite`,
      );
      conflicts++;
      continue;
    }
    plan.push({ filePath, storagePath, localHash, mime: getMimeType(filePath), action: 'upload' });
  }

  if (conflicts > 0) {
    console.error(
      `Mirror aborted: ${conflicts} file(s) would overwrite different content already in remote storage. ` +
      `No files were overwritten.`,
    );
    process.exit(1);
  }

  let uploaded = 0;
  for (const item of plan) {
    if (item.action === 'upload') {
      try {
        await uploadUnchangedFile(storage, item.storagePath, item.filePath, item.localHash, item.mime || undefined, { exclusive: true });
        uploaded++;
      } catch (err) {
        if (isStorageAlreadyExistsError(err)) {
          const remote = await hashStoredObject(storage, item.storagePath);
          if (remote.sha256 === item.localHash) {
            unchanged++;
            continue;
          }
          console.error(
            `  CONFLICT ${item.storagePath}: remote storage already holds different content ` +
            `(local sha256:${item.localHash.slice(0, 12)}, remote sha256:${remote.sha256.slice(0, 12)}) — refusing to overwrite`,
          );
          process.exit(1);
        }
        throw err;
      }
    }
  }

  const marker = stringify({
    synced_at: new Date().toISOString(),
    bucket: storageConfig?.bucket || 'brain-files',
    prefix,
    key_version: 2,
    file_count: uploaded + unchanged,
  });
  atomicWriteFileSync(markerPath, marker);

  console.log(`Mirrored ${uploaded} files. Marker written to ${dir}/.supabase`);
}

async function unmirrorFiles(args: string[]) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const dir = firstPositionalArg(args, new Set(['--source']));
  if (!dir) { console.error('Usage: gbrain files unmirror <dir>'); process.exit(1); }

  const markerPath = join(dir, '.supabase');
  if (existsSync(markerPath)) {
    if (dryRun) {
      console.log(`Dry run: would remove mirror marker from ${dir}. Files remain in storage. (no side effects)`);
      return;
    }
    assertManagedFilesystemWrite(markerPath);
    unlinkSync(markerPath);
    console.log(`Removed mirror marker from ${dir}. Files remain in storage.`);
  } else {
    console.log(`No mirror marker found in ${dir}. Nothing to do.${dryRun ? ' (dry-run; no side effects)' : ''}`);
  }
}

async function redirectFiles(engine: BrainEngine, args: string[]) {
  const dir = firstPositionalArg(args, new Set(['--source']));
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  if (!dir || !existsSync(dir)) { console.error('Usage: gbrain files redirect <dir> [--dry-run]'); process.exit(1); }

  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is the local operator's CLI directory argument and '.supabase' is a constant marker filename
  const markerPath = join(dir, '.supabase');
  if (!existsSync(markerPath)) {
    console.error('Directory must be mirrored first. Run: gbrain files mirror <dir>');
    process.exit(1);
  }

  const { parse: parseYaml, stringify } = await import('../core/yaml-lite.ts');
  const marker = parseYaml(readFileSync(markerPath, 'utf-8'));
  const prefix = readMirrorPrefix(marker);
  const isLegacyMarker = marker.key_version !== '2';
  const files = collectFiles(dir).filter(f => !isRedirectBreadcrumb(f));

  // Verify remote files exist AND match SHA-256 before deleting locals (and under --dry-run).
  const { storage, storageConfig } = await requireStorageBackend('redirect');
  const backend = storageConfig.backend;

  let redirected = 0;
  let skippedMissing = 0;
  let skippedMismatch = 0;
  let skippedOnlyCopy = 0;
  for (const filePath of files) {
    const relPath = toStorageRelPath(dir, filePath);
    const statBefore = lstatSync(filePath);
    if (!statBefore.isFile()) continue;
    const localHash = fileHash(filePath);
    const scopedPath = `${prefix}${relPath}`;

    let resolvedStoragePath: string | null = null;
    if (await storage.exists(scopedPath)) {
      const remote = await hashStoredObject(storage, scopedPath);
      if (remote.sha256 !== localHash) {
        console.error(
          `  Skipping ${relPath}: remote storage object ${scopedPath} SHA-256 mismatch ` +
          `(local sha256:${localHash.slice(0, 12)}, remote sha256:${remote.sha256.slice(0, 12)}) — keeping local original`,
        );
        skippedMismatch++;
        continue;
      }
      resolvedStoragePath = scopedPath;
    } else if (isLegacyMarker && prefix !== '' && (await storage.exists(relPath))) {
      const remote = await hashStoredObject(storage, relPath);
      if (remote.sha256 !== localHash) {
        console.error(
          `  Skipping ${relPath}: remote storage object ${relPath} SHA-256 mismatch ` +
          `(local sha256:${localHash.slice(0, 12)}, remote sha256:${remote.sha256.slice(0, 12)}) — keeping local original`,
        );
        skippedMismatch++;
        continue;
      }
      resolvedStoragePath = relPath;
    } else {
      console.error(`  Skipping ${relPath}: not found in remote storage (would lose data)`);
      skippedMissing++;
      continue;
    }

    if (await isTheStoredFile(storage, backend, resolvedStoragePath, filePath)) {
      console.error(`  Skipping ${relPath}: your storage folder holds this same file, not a second copy, so removing it would lose it`);
      skippedOnlyCopy++;
      continue;
    }
    const pointerPath = filePath + '.redirect.yaml';
    const bucket = marker.bucket || storageConfig.bucket || 'brain-files';
    const target = `${backend}://${bucket}/${resolvedStoragePath}`;
    const existing = existingPointer(pointerPath, { target, storage_path: resolvedStoragePath, hash: `sha256:${localHash}` });
    if (existing === 'other') {
      console.error(`  Skipping ${relPath}: ${relPath}.redirect.yaml already exists and does not point to this stored file, so writing the pointer would overwrite it`);
      skippedOnlyCopy++;
      continue;
    }

    if (dryRun) {
      console.log(`  Would redirect: ${relPath} -> ${resolvedStoragePath}`);
      redirected++;
      continue;
    }

    let statAfter;
    try {
      statAfter = lstatSync(filePath);
    } catch {
      console.error(`  Skipping ${relPath}: local file disappeared during verification`);
      skippedMismatch++;
      continue;
    }
    if (!statAfter.isFile()) {
      console.error(`  Skipping ${relPath}: local file is no longer a regular file — keeping local path untouched`);
      skippedMismatch++;
      continue;
    }
    if (
      statAfter.size !== statBefore.size ||
      statAfter.mtimeMs !== statBefore.mtimeMs ||
      statAfter.ctimeMs !== statBefore.ctimeMs ||
      statAfter.ino !== statBefore.ino ||
      statAfter.dev !== statBefore.dev
    ) {
      if (fileHash(filePath) !== localHash) {
        console.error(`  Skipping ${relPath}: local file changed during verification — keeping local original`);
        skippedMismatch++;
        continue;
      }
    }

    assertManagedFilesystemWrite(pointerPath);
    assertManagedFilesystemWrite(filePath);

    const mimeType = getMimeType(filePath);
    const pointer = stringify({
      target,
      bucket,
      storage_path: resolvedStoragePath,
      size: statAfter.size,
      size_human: humanSize(statAfter.size),
      hash: `sha256:${localHash}`,
      mime: mimeType || 'application/octet-stream',
      uploaded: new Date().toISOString(),
    });
    await claimForFolder(engine, resolvedStoragePath);
    const reason = replaceWithPointer(filePath, movedTo => fileHash(movedTo) === localHash, pointerPath, existing === 'none' ? pointer : null);
    if (reason) {
      console.error(`  Skipping ${relPath}: ${reason}`);
      skippedOnlyCopy++;
      continue;
    }
    redirected++;
  }

  if (dryRun) {
    console.log(`\nDry run: ${redirected} files would be redirected.`);
  } else {
    console.log(`Redirected ${redirected} files.${redirected > 0 ? ' Originals removed, breadcrumbs created.' : ''}`);
  }
  if (skippedMismatch > 0) {
    console.error(`Skipped ${skippedMismatch} file(s) due to remote SHA-256 mismatch (local originals preserved).`);
  }
  if (skippedMissing > 0) {
    console.error(`Skipped ${skippedMissing} files (not found in remote storage — run 'gbrain files mirror' first).`);
  }
  if (skippedOnlyCopy > 0) {
    console.error(`Skipped ${skippedOnlyCopy} file(s) that this would have lost for good (nothing about them changed).`);
  }
  if (skippedMismatch > 0 || skippedMissing > 0 || skippedOnlyCopy > 0) {
    process.exit(1);
  }
  if (!dryRun) {
    console.log('To undo: gbrain files restore <dir>');
  }
}

async function restoreFiles(args: string[]) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const dir = firstPositionalArg(args, new Set(['--source']));
  if (!dir || !existsSync(dir)) { console.error('Usage: gbrain files restore <dir>'); process.exit(1); }

  const redirectFiles: string[] = [];

  function findRedirects(d: string) {
    for (const entry of readdirSync(d)) {
      if (entry.startsWith('.')) continue;
      const full = join(d, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue; // Broken symlink or permission error
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) findRedirects(full);
      else if (entry.endsWith('.redirect.yaml') || entry.endsWith('.redirect')) redirectFiles.push(full);
    }
  }
  findRedirects(dir);
  redirectFiles.sort();

  if (dryRun) {
    for (const r of redirectFiles) { console.log(`  Would restore: ${relative(dir, r)}`); }
    console.log(`Dry run: ${redirectFiles.length} file(s) would be restored in ${dir}. (no side effects)`);
    return;
  }

  const { parse: parseYaml } = await import('../core/yaml-lite.ts');
  const open = await requireStorageBackend('restore');
  const { storage } = open;
  const checkPointer = restoreCheck(open);

  let restored = 0;
  let failed = 0;
  for (const redirectPath of redirectFiles) {
    const pointerText = readFileSync(redirectPath, 'utf-8');
    const info = parseYaml(pointerText);
    const originalPath = redirectPath.replace(/\.redirect(\.yaml)?$/, '');
    const rawStoragePath = info.storage_path || info.path; // v0.9 or legacy format
    if (!rawStoragePath) {
      console.error(`  Failed to restore ${originalPath}: redirect pointer ${redirectPath} has no storage_path`);
      failed++;
      continue;
    }
    let storagePath: string;
    try {
      storagePath = validateRestoreStoragePath(rawStoragePath);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`  Failed to restore ${rawStoragePath}: ${msg}`);
      failed++;
      continue;
    }
    const recordedHash = parseRecordedSha256(info.hash || info.original_hash);
    if (recordedHash.state === 'invalid') {
      console.error(`  Failed to restore ${storagePath}: invalid recorded hash "${recordedHash.raw}" in ${redirectPath} — keeping breadcrumb intact`);
      failed++;
      continue;
    }
    assertManagedFilesystemWrite(originalPath);
    assertManagedFilesystemWrite(redirectPath);
    try {
      const checked = await checkPointer(redirectPath, pointerText, storagePath, recordedHash.state === 'valid');
      if ('refuse' in checked) throw new Error(`${redirectPath} stays: ${checked.refuse}`);
      const data = await storage.download(storagePath);
      const actualHash = createHash('sha256').update(data).digest('hex');
      if (recordedHash.state === 'valid' && actualHash !== recordedHash.hex) {
        console.error(
          `  Failed to restore ${storagePath}: SHA-256 mismatch ` +
          `(expected sha256:${recordedHash.hex.slice(0, 12)}, got sha256:${actualHash.slice(0, 12)}) — keeping ${redirectPath} intact`,
        );
        failed++;
        continue;
      }
      let existingOriginal = null;
      let statFailed = false;
      try {
        existingOriginal = lstatSync(originalPath);
      } catch (statErr: unknown) {
        if ((statErr as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          const msg = statErr instanceof Error ? statErr.message : String(statErr);
          console.error(`  Failed to restore ${storagePath || originalPath}: ${msg}`);
          failed++;
          statFailed = true;
        }
      }
      if (statFailed) continue;
      if (existingOriginal) {
        if (!existingOriginal.isFile() || fileHash(originalPath) !== actualHash) {
          console.error(
            `  CONFLICT ${originalPath}: local path already exists with different content — refusing to overwrite (keeping ${redirectPath} intact)`,
          );
          failed++;
          continue;
        }
      } else {
        if (!writeNewFile(originalPath, data)) throw new Error(`another program just wrote ${originalPath}, and restoring would overwrite it`);
        if (fileHash(originalPath) !== actualHash) throw new Error(`another program changed ${originalPath} while it was restored (keeping ${redirectPath} intact)`);
      }
      if (checked.keep) console.error(`  Restored ${originalPath}, keeping ${redirectPath}: ${checked.keep}`);
      else dropRestoredPointer(redirectPath, pointerText);
      restored++;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error(`  Failed to restore ${storagePath || originalPath}: ${msg}`);
      failed++;
    }
  }

  console.log(`Restored ${restored} files.${failed > 0 ? ` ${failed} failed.` : ''}`);
  if (failed > 0) {
    process.exit(1);
  }
}

async function cleanFiles(args: string[]) {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args, '--dry-run');
  const dir = firstPositionalArg(args, new Set(['--source']));
  const confirmed = args.includes('--yes');
  if (!dir || !existsSync(dir)) { console.error('Usage: gbrain files clean <dir> [--yes]'); process.exit(1); }

  if (!dryRun && !confirmed) {
    console.error('WARNING: This permanently removes redirect pointers.');
    console.error('After this, files are only accessible from cloud storage.');
    console.error('Git history still has the originals if you need them.');
    console.error('Run with --yes to confirm.');
    process.exit(1);
  }

  const candidates: string[] = [];
  function findCandidates(d: string) {
    for (const entry of readdirSync(d)) {
      if (entry.startsWith('.')) continue;
      const full = join(d, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue; // Broken symlink or permission error
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) findCandidates(full);
      else if (stat.isFile() && isRedirectBreadcrumb(entry)) candidates.push(full);
    }
  }
  findCandidates(dir);

  const pointers: { filePath: string; content: string; fields: Record<string, string> }[] = [];
  for (const filePath of candidates.sort()) {
    const pointer = readRedirectPointer(filePath);
    if (pointer) pointers.push({ filePath, ...pointer });
    else console.error(`  Keeping ${relative(dir, filePath)}: it isn't a gbrain pointer, or holds more than one pointer's own fields`);
  }

  let cleaned = 0;
  let unchecked = 0;
  if (pointers.length > 0) {
    const config = (await import('../core/config.ts')).loadConfig()?.storage as StorageConfig | undefined;
    const canOpen = config && (config.backend !== 'local' || existsSync(config.localPath || '/tmp/gbrain-storage'));
    const whyStays = pointerCheck(canOpen ? await requireStorageBackend('clean', { readOnly: true }) : null);
    for (const { filePath, content, fields } of pointers) {
      const reason = await whyStays(filePath, fields)
        ?? (dryRun ? null : removeCheckedPointer(filePath, content));
      if (reason) {
        console.error(`  Keeping ${relative(dir, filePath)}: ${reason}`);
        unchecked++;
        continue;
      }
      cleaned++;
    }
  }

  const kept = candidates.length > cleaned ? ` ${candidates.length - cleaned} other file(s) kept.` : '';
  if (dryRun) {
    console.log(`Dry run: ${cleaned} redirect breadcrumb(s) would be cleaned in ${dir}.${kept} (no side effects)`);
    return;
  }
  console.log(`Cleaned ${cleaned} redirect breadcrumbs.${cleaned > 0 ? ' Cloud storage is now their only source.' : ''}${kept}`);
  if (unchecked > 0) process.exit(1);
}

async function filesStatus(args: string[]) {
  const dir = args[0] || '.';

  let mirrored = 0, redirected = 0, local = 0;

  function scan(d: string) {
    for (const entry of readdirSync(d)) {
      if (entry.startsWith('.') && entry !== '.supabase') continue;
      const full = join(d, entry);
      if (entry === '.supabase') { mirrored++; continue; }
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue; // Broken symlink or permission error
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) scan(full);
      else if (entry.endsWith('.redirect.yaml') || entry.endsWith('.redirect')) redirected++;
      else if (!MARKDOWN_NOTE_RE.test(entry)) local++;
    }
  }
  scan(dir);

  console.log('File migration status:');
  console.log(`  Mirrored directories: ${mirrored}`);
  console.log(`  Redirected files: ${redirected}`);
  console.log(`  Local binary files: ${local}`);

  if (mirrored === 0 && redirected === 0 && local > 0) {
    console.log(`\n${local} local files. Run: gbrain files mirror <dir> to start migration.`);
  } else if (redirected > 0) {
    console.log(`\n${redirected} files redirected to storage. Run: gbrain files clean <dir> --yes to remove breadcrumbs.`);
  }
}

/** A Markdown note, never an attachment: `files redirect` deletes the local copy of what `collectFiles` returns. */
const MARKDOWN_NOTE_RE = /\.mdx?$/i;

export function collectFiles(dir: string): string[] {
  const files: string[] = [];

  function walk(d: string) {
    for (const entry of readdirSync(d)) {
      if (entry.startsWith('.')) continue;
      if (entry === 'node_modules') continue;

      const full = join(d, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue; // Broken symlink or permission error
      }
      if (stat.isSymbolicLink()) continue;

      if (stat.isDirectory()) {
        walk(full);
      } else if (!MARKDOWN_NOTE_RE.test(entry)) {
        // Non-markdown files are candidates for storage
        files.push(full);
      }
    }
  }

  walk(dir);
  return files.sort();
}
