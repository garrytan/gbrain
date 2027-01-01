/**
 * Shared attachment ownership guard for file_upload, gbrain files upload, and
 * gbrain files upload-raw (cloud and git-storage lanes).
 *
 * A page rename keeps stored bytes at <old_slug>/<filename> (or the git
 * sidecar path under <old_slug>) while moving files.page_slug to the new slug.
 * Every upload entrypoint checks key ownership before touching storage or disk
 * and guards its ON CONFLICT (storage_path) upsert with the same predicate, so
 * uploading to a reused or soft-deleted page slug can never overwrite another
 * page's stored bytes or steal its files row.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError, type OperationError } from '../ops/contract.ts';

type RawExec = Pick<BrainEngine, 'executeRaw'>;

export interface FileUploadOwnerRow {
  source_id: string;
  page_id: number | null;
  page_slug: string | null;
  filename: string;
  content_hash: string;
  storage_lane: string | null;
  /** The folders in which `gbrain files sync` found these bytes (name and a hash of the path), the last one first; null when it did not store them. */
  sync_folders?: string[] | null;
  owner_page_slug: string | null;
  owner_page_deleted_at: unknown;
  slug_page_id: number | null;
  slug_page_deleted_at: unknown;
}

export interface FileUploadTarget {
  storagePath: string;
  sourceId: string;
  pageSlug: string | null;
  targetPageId: number | null;
  filename: string;
  /** SHA-256 of the bytes about to be stored: a page may store the same bytes again where a copy still needs them. Without it they count as other bytes. */
  hash?: string;
  /** True for untrusted/remote callers: suppresses other pages' slugs and source names in errors. */
  remote: boolean;
}

export type FileUploadOwnership =
  | { kind: 'free' }
  | { kind: 'owned'; row: FileUploadOwnerRow; remote: boolean }
  | { kind: 'conflict'; row: FileUploadOwnerRow; error: OperationError };

const ACTIVE_PAGE_ID_SQL = 'SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL';

const UNIQUE_ACTIVE_PAGE_BY_SLUG_SQL = 'SELECT p.id, p.source_id FROM pages p JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE WHERE p.slug = $1 AND p.deleted_at IS NULL LIMIT 2';

const FILE_UPLOAD_OWNER_SQL = `SELECT
  f.source_id,
  f.page_id,
  f.page_slug,
  f.filename,
  f.content_hash,
  f.metadata->>'storage' AS storage_lane,
  CASE WHEN f.metadata->>'sync_hash' = regexp_replace(f.content_hash, '^sha256:', '') THEN f.metadata->'sync_folders' END AS sync_folders,
  p.slug AS owner_page_slug,
  p.deleted_at AS owner_page_deleted_at,
  slug_p.id AS slug_page_id,
  slug_p.deleted_at AS slug_page_deleted_at
FROM files f
LEFT JOIN pages p ON p.id = f.page_id
LEFT JOIN pages slug_p
  ON f.page_id IS NULL
 AND f.page_slug IS NOT NULL
 AND slug_p.source_id = f.source_id
 AND slug_p.slug = f.page_slug
WHERE f.storage_path = $1`;

const CLAIM_UNBOUND_FILE_OWNER_SQL = `UPDATE files
SET source_id = $2,
    page_id = $3,
    page_slug = COALESCE((SELECT p.slug FROM pages p WHERE p.id = $3 AND p.deleted_at IS NULL FOR SHARE), page_slug)
WHERE storage_path = $1
  AND page_id IS NULL
  AND page_slug IS NOT DISTINCT FROM $4
  AND filename = $5
  AND (
    files.source_id = $2
    OR ($6::boolean AND files.source_id = 'default' AND COALESCE(files.metadata->>'storage', '') <> 'git')
  )
  AND EXISTS (SELECT 1 FROM pages p WHERE p.id = $3 AND p.deleted_at IS NULL)
  AND NOT EXISTS (
    SELECT 1 FROM pages sp
    WHERE sp.source_id = files.source_id
      AND sp.slug = files.page_slug
      AND (sp.id <> $3 OR sp.deleted_at IS NOT NULL)
  )
RETURNING 1`;

/**
 * Conditional ON CONFLICT (storage_path) DO UPDATE guard shared by all upload
 * entrypoints (each binds $1 = original target pageSlug). Mirrors
 * classifyFileUploadOwnership at write time so concurrent races cannot steal a
 * row bound to another page, another source, or a soft-deleted recoverable page.
 */
export const FILES_OWNERSHIP_UPSERT_WHERE_SQL = `files.filename = EXCLUDED.filename
  AND (
    (
      EXCLUDED.page_id IS NOT NULL
      AND files.page_id = EXCLUDED.page_id
      AND files.source_id = EXCLUDED.source_id
      AND EXISTS (SELECT 1 FROM pages p WHERE p.id = EXCLUDED.page_id AND p.deleted_at IS NULL)
    )
    OR (
      files.page_id IS NULL
      AND files.page_slug IS NOT DISTINCT FROM $1
      AND files.source_id = EXCLUDED.source_id
      AND (
        (
          EXCLUDED.page_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM pages p WHERE p.id = EXCLUDED.page_id AND p.deleted_at IS NULL)
          AND NOT EXISTS (
            SELECT 1 FROM pages sp
            WHERE sp.source_id = files.source_id
              AND sp.slug = files.page_slug
              AND (sp.id <> EXCLUDED.page_id OR sp.deleted_at IS NOT NULL)
          )
        )
        OR (
          EXCLUDED.page_id IS NULL
          AND files.source_id = EXCLUDED.source_id
          AND (
            files.page_slug IS NULL
            OR NOT EXISTS (
              SELECT 1 FROM pages sp
              WHERE sp.source_id = files.source_id
                AND sp.slug = files.page_slug
            )
          )
        )
      )
    )
  )`;

const UPLOAD_CONFLICT_SUGGESTION =
  "Upload under a different filename; an upload never overwrites or steals another page's attachment.";

export function normalizeFileHash(hash: string): string {
  return hash.replace(/^sha256:/, '');
}

/** The row recorded for a storage path, whichever page has it. */
export async function readRecordedFile(engine: Pick<BrainEngine, 'executeRaw'>, storagePath: string): Promise<{ content_hash: string } | null> {
  return (await engine.executeRaw<{ content_hash: string }>('SELECT content_hash FROM files WHERE storage_path = $1', [storagePath]))[0] ?? null;
}

export function storagePathExistsError(storagePath: string, removeCommand?: string): OperationError {
  return opError(
    'invalid_params',
    `${storagePath} already exists in storage and is not owned by this page, so nothing was uploaded.`,
    removeCommand ? `${UPLOAD_CONFLICT_SUGGESTION} If that stored file is no longer needed, delete it first: ${removeCommand}` : UPLOAD_CONFLICT_SUGGESTION,
  );
}

function keptCopyFileError(target: FileUploadTarget): OperationError {
  return target.remote ? storagePathExistsError(target.storagePath) : opError(
    'invalid_params',
    `${target.storagePath} is still needed by the kept copy of a deleted page (gbrain pages kept), so nothing was uploaded.`,
    'Upload under a different filename, or bring that page back first.',
  );
}

export function storagePathConcurrentClaimError(storagePath: string, opts?: { bytesReplaced?: boolean }): OperationError {
  const detail = opts?.bytesReplaced
    ? `${storagePath} was claimed or soft-deleted by another operation while uploading, so the database row was not updated (storage bytes may have been replaced; run \`gbrain files verify\` to inspect).`
    : `${storagePath} was claimed by another page or source meanwhile, so nothing was recorded.`;
  return opError('invalid_params', detail, UPLOAD_CONFLICT_SUGGESTION);
}

function fileUploadOwnerConflictError(row: FileUploadOwnerRow, target: FileUploadTarget): OperationError {
  if (target.remote) {
    return opError(
      'invalid_params',
      `${target.storagePath} is already owned by another page or source, so nothing was uploaded.`,
      UPLOAD_CONFLICT_SUGGESTION,
    );
  }
  const ownerSlug = row.owner_page_slug ?? row.page_slug;
  const isSoftDeleted = row.owner_page_deleted_at != null || (row.page_id === null && row.slug_page_deleted_at != null);
  if (isSoftDeleted) {
    return opError(
      'invalid_params',
      `${target.storagePath} is still held by a soft-deleted (recoverable) page${ownerSlug ? ` ('${ownerSlug}')` : ''}, so nothing was uploaded.`,
      UPLOAD_CONFLICT_SUGGESTION,
    );
  }
  if (row.source_id !== target.sourceId) {
    return opError(
      'invalid_params',
      `${target.storagePath} holds the attachment of a page in source '${row.source_id}', so nothing was uploaded.`,
      UPLOAD_CONFLICT_SUGGESTION,
    );
  }
  return opError(
    'invalid_params',
    `${target.storagePath} already belongs to another page${ownerSlug ? ` ('${ownerSlug}')` : ''}, so nothing was uploaded.`,
    UPLOAD_CONFLICT_SUGGESTION,
  );
}

export async function readActivePageId(exec: RawExec, sourceId: string, pageSlug: string | null): Promise<number | null> {
  if (!pageSlug) return null;
  const [row] = await exec.executeRaw<{ id: number }>(ACTIVE_PAGE_ID_SQL, [pageSlug, sourceId]);
  return row ? Number(row.id) : null;
}

export async function readUniqueActivePageForSlug(
  exec: RawExec,
  pageSlug: string | null,
): Promise<{ sourceId: string; pageId: number } | null> {
  if (!pageSlug) return null;
  const rows = await exec.executeRaw<{ id: number; source_id: string }>(UNIQUE_ACTIVE_PAGE_BY_SLUG_SQL, [pageSlug]);
  if (rows.length !== 1) return null;
  return { sourceId: String(rows[0]!.source_id), pageId: Number(rows[0]!.id) };
}

export async function readFileUploadOwner(exec: RawExec, storagePath: string): Promise<FileUploadOwnerRow | null> {
  const [row] = await exec.executeRaw<FileUploadOwnerRow>(FILE_UPLOAD_OWNER_SQL, [storagePath]);
  if (!row) return null;
  return {
    ...row,
    page_id: row.page_id == null ? null : Number(row.page_id),
    slug_page_id: row.slug_page_id == null ? null : Number(row.slug_page_id),
  };
}

export function classifyFileUploadOwnership(row: FileUploadOwnerRow | null, target: FileUploadTarget): FileUploadOwnership {
  if (!row) return { kind: 'free' };

  if (row.page_id !== null) {
    const sameBoundPage =
      row.source_id === target.sourceId
      && target.targetPageId !== null
      && row.page_id === target.targetPageId
      && row.owner_page_deleted_at == null
      && row.filename === target.filename;
    return sameBoundPage
      ? { kind: 'owned', row, remote: target.remote }
      : { kind: 'conflict', row, error: fileUploadOwnerConflictError(row, target) };
  }

  if (row.slug_page_id !== null) {
    const sameLegacyPage =
      row.source_id === target.sourceId
      && target.targetPageId !== null
      && row.slug_page_id === target.targetPageId
      && row.slug_page_deleted_at == null
      && row.filename === target.filename;
    return sameLegacyPage
      ? { kind: 'owned', row, remote: target.remote }
      : { kind: 'conflict', row, error: fileUploadOwnerConflictError(row, target) };
  }

  const legacyDefaultAdoptable =
    !target.remote
    && row.source_id === 'default'
    && row.storage_lane !== 'git'
    && target.targetPageId !== null;
  const sameUnboundTarget =
    row.page_slug === target.pageSlug
    && row.filename === target.filename
    && (row.source_id === target.sourceId || legacyDefaultAdoptable);
  return sameUnboundTarget
    ? { kind: 'owned', row, remote: target.remote }
    : { kind: 'conflict', row, error: fileUploadOwnerConflictError(row, target) };
}

/** Whether this login can see the kept copies of deleted pages, and change them; null where the database has none. */
export async function keptCopyRights(exec: RawExec): Promise<{ readable: boolean; writable: boolean } | null> {
  return (await exec.executeRaw<{ readable: boolean; writable: boolean }>(`SELECT has_table_privilege(t, 'SELECT') AND NOT row_security_active(t) AS readable,
    has_table_privilege(t, 'SELECT') AND has_table_privilege(t, 'UPDATE') AND NOT row_security_active(t) AS writable FROM to_regclass('kept_page_rows') AS t WHERE t IS NOT NULL`))[0] ?? null;
}

/** A login that can't see the copies gets a no for a page's file: overwriting it could lose the last one. A database from before the copies has none. */
async function keptCopyNeeds(exec: RawExec, row: FileUploadOwnerRow, storagePath: string): Promise<boolean> {
  const table = await keptCopyRights(exec);
  if (!table?.readable) return table !== null && row.page_slug !== null;
  return (await exec.executeRaw(`SELECT 1 FROM kept_page_rows WHERE tbl = 'files' AND data->>'storage_path' = $1 LIMIT 1`, [storagePath])).length > 0;
}

/** A kept copy needs the bytes at this path and they are not the ones about to be stored. A copy that was brought back no longer counts, unless that stopped halfway. */
async function copyNeedsOtherBytes(exec: RawExec, target: FileUploadTarget): Promise<boolean> {
  const table = await keptCopyRights(exec);
  if (!table?.readable) return false;
  return (await exec.executeRaw(`SELECT 1 FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE r.tbl = 'files' AND r.data->>'storage_path' = $1
    AND regexp_replace(COALESCE(r.data->>'content_hash', ''), '^sha256:', '') <> $2 AND (k.restored_at IS NULL
      OR EXISTS (SELECT 1 FROM pages h WHERE h.id = k.page_id AND h.source_id = k.source_id AND h.deleted_at = k.restored_at)) LIMIT 1`,
    [target.storagePath, normalizeFileHash(target.hash ?? '')])).length > 0;
}

export async function inspectFileUploadOwnership(exec: RawExec, target: FileUploadTarget): Promise<FileUploadOwnership> {
  const row = await readFileUploadOwner(exec, target.storagePath);
  const owner = classifyFileUploadOwnership(row, target);
  // Without a write owner the row outlives its erased page, and the owner's copy of that page still needs the stored file.
  if (row && owner.kind === 'owned' && row.page_id === null && await keptCopyNeeds(exec, row, target.storagePath)) {
    return { kind: 'conflict', row, error: storagePathExistsError(target.storagePath) };
  }
  if (row && owner.kind === 'owned' && row.page_id !== null && await copyNeedsOtherBytes(exec, target)) {
    return { kind: 'conflict', row, error: keptCopyFileError(target) };
  }
  return owner;
}

/**
 * #14055: `files sync` stores a file under its path inside the synced folder, so the same path in two folders is one stored
 * object. Other bytes are replaced only by a folder that held the stored ones, or with `replace` (--yes). A row that names no
 * folder (an upload, or a sync by an older gbrain) gets one from the first sync that finds the same bytes.
 */
export async function inspectSyncedFile(exec: RawExec, target: FileUploadTarget & { hash: string }, sync: { syncFolder: string; replace: boolean }): Promise<FileUploadOwnership> {
  const ownership = await inspectFileUploadOwnership(exec, target);
  if (ownership.kind !== 'owned' || sync.replace || normalizeFileHash(ownership.row.content_hash) === target.hash) return ownership;
  const from = ownership.row.sync_folders ?? [];
  if (from.includes(sync.syncFolder)) return ownership;
  return { kind: 'conflict', row: ownership.row, error: opError('invalid_params',
    `the file stored under this name is a different one${from.length ? `, synced from another folder (${from[0]})` : ', and nothing says it came from this folder'}, so it was kept and this one was not uploaded. `
      + 'To keep both, rename this file or put it into a subfolder. To replace the stored one, for example after moving or editing this folder, run the sync again with --yes.',
    'Ask the user which file to keep. A replaced file cannot be brought back from storage.') };
}

/** The folder holds the stored bytes, so a later edit there is an edit of this file. */
export async function recordSyncFolder(exec: RawExec, row: FileUploadOwnerRow, file: { storagePath: string; syncFolder: string; hash: string }): Promise<void> {
  const folders = row.sync_folders ?? [];
  if (folders.includes(file.syncFolder)) return;
  await exec.executeRaw(`UPDATE files SET metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END) || jsonb_build_object('sync_folders', $2::text::jsonb, 'sync_hash', $3::text)
    WHERE storage_path = $1 AND content_hash = $4`, [file.storagePath, JSON.stringify([file.syncFolder, ...folders].slice(0, 20)), file.hash, row.content_hash]);
}

export async function claimUnboundFileOwner(
  exec: RawExec,
  params: {
    storagePath: string;
    sourceId: string;
    targetPageId: number;
    pageSlug: string | null;
    filename: string;
    allowLegacyDefaultAdopt?: boolean;
  },
): Promise<boolean> {
  const rows = await exec.executeRaw(
    CLAIM_UNBOUND_FILE_OWNER_SQL,
    [
      params.storagePath,
      params.sourceId,
      params.targetPageId,
      params.pageSlug,
      params.filename,
      Boolean(params.allowLegacyDefaultAdopt),
    ],
  );
  return rows.length > 0;
}

export interface UnboundClaimRollback {
  storagePath: string;
  prevSourceId: string;
  prevPageSlug: string | null;
  prevContentHash: string;
  claimedSourceId: string;
  claimedPageId: number;
}

const RELEASE_UNBOUND_FILE_OWNER_SQL = `UPDATE files
SET source_id = $2,
    page_id = NULL,
    page_slug = $3
WHERE storage_path = $1
  AND source_id = $4
  AND page_id = $5
  AND content_hash = $6`;

export async function ensureUnboundOwnerClaimed(
  exec: RawExec,
  ownership: FileUploadOwnership,
  params: { storagePath: string; sourceId: string; targetPageId: number | null; pageSlug: string | null; filename: string },
): Promise<UnboundClaimRollback | null> {
  if (ownership.kind !== 'owned' || ownership.row.page_id !== null || params.targetPageId === null) return null;
  const claimed = await claimUnboundFileOwner(exec, {
    storagePath: params.storagePath,
    sourceId: params.sourceId,
    targetPageId: params.targetPageId,
    pageSlug: params.pageSlug,
    filename: params.filename,
    allowLegacyDefaultAdopt: ownership.remote === false,
  });
  if (!claimed) throw storagePathConcurrentClaimError(params.storagePath);
  return {
    storagePath: params.storagePath,
    prevSourceId: ownership.row.source_id,
    prevPageSlug: ownership.row.page_slug,
    prevContentHash: ownership.row.content_hash,
    claimedSourceId: params.sourceId,
    claimedPageId: params.targetPageId,
  };
}

export async function releaseUnboundOwnerClaim(exec: RawExec, rollback: UnboundClaimRollback | null): Promise<void> {
  if (!rollback) return;
  try {
    await exec.executeRaw(RELEASE_UNBOUND_FILE_OWNER_SQL, [
      rollback.storagePath,
      rollback.prevSourceId,
      rollback.prevPageSlug,
      rollback.claimedSourceId,
      rollback.claimedPageId,
      rollback.prevContentHash,
    ]);
  } catch (err) { // silent-read-ok: best-effort rollback of an unbound claim while rethrowing the primary upload or DB error
    rethrowCapabilityRefusal(err);
  }
}

/**
 * Fail-closed check before deleting a newly created object during DB-error rollback.
 * Returns true only when the database confirms no files row exists for storagePath;
 * if a concurrent identical-bytes adopter committed a row (or the DB query fails),
 * returns false so rollback never deletes live bytes.
 */
export async function isStoragePathUnrecorded(exec: RawExec, storagePath: string): Promise<boolean> {
  try {
    const rows = await exec.executeRaw('SELECT 1 FROM files WHERE storage_path = $1 LIMIT 1', [storagePath]);
    return rows.length === 0;
  } catch { // silent-read-ok: fail closed on DB error so rollback never deletes an object a concurrent adopter may have committed
    return false;
  }
}
