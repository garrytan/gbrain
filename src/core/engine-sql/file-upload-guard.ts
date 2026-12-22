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
import { executeRawJsonb } from '../sql-query.ts';

type RawExec = Pick<BrainEngine, 'executeRaw'>;

export interface FileUploadOwnerRow {
  source_id: string;
  page_id: number | null;
  page_slug: string | null;
  filename: string;
  content_hash: string;
  storage_lane: string | null;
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
  /** True for untrusted/remote callers: suppresses other pages' slugs and source names in errors. */
  remote: boolean;
}

export type FileUploadOwnership =
  | { kind: 'free' }
  | { kind: 'owned'; row: FileUploadOwnerRow; remote: boolean }
  | { kind: 'conflict'; row: FileUploadOwnerRow; error: OperationError };

const ACTIVE_PAGE_ID_SQL = 'SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL';

const UNIQUE_ACTIVE_PAGE_BY_SLUG_SQL = 'SELECT id, source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL LIMIT 2';

const FILE_UPLOAD_OWNER_SQL = `SELECT
  f.source_id,
  f.page_id,
  f.page_slug,
  f.filename,
  f.content_hash,
  f.metadata->>'storage' AS storage_lane,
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

export function storagePathExistsError(storagePath: string): OperationError {
  return opError(
    'invalid_params',
    `${storagePath} already exists in storage and is not owned by this page, so nothing was uploaded.`,
    UPLOAD_CONFLICT_SUGGESTION,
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

export async function inspectFileUploadOwnership(exec: RawExec, target: FileUploadTarget): Promise<FileUploadOwnership> {
  const row = await readFileUploadOwner(exec, target.storagePath);
  return classifyFileUploadOwnership(row, target);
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

const UPSERT_GUARDED_FILE_ROW_SQL = `INSERT INTO files (page_slug, filename, storage_path, mime_type, size_bytes, content_hash, source_id, page_id, metadata)
VALUES (COALESCE((SELECT p.slug FROM pages p WHERE p.id = $8 AND p.deleted_at IS NULL FOR SHARE), $1), $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
ON CONFLICT (storage_path) DO UPDATE SET
  content_hash = EXCLUDED.content_hash,
  size_bytes = EXCLUDED.size_bytes,
  mime_type = EXCLUDED.mime_type,
  source_id = CASE WHEN EXCLUDED.page_id IS NULL THEN files.source_id ELSE EXCLUDED.source_id END,
  page_id = COALESCE(EXCLUDED.page_id, files.page_id),
  page_slug = CASE WHEN EXCLUDED.page_id IS NULL THEN files.page_slug ELSE EXCLUDED.page_slug END,
  metadata = (CASE WHEN jsonb_typeof(files.metadata) = 'object' THEN files.metadata ELSE '{}'::jsonb END) || EXCLUDED.metadata
WHERE files.filename = EXCLUDED.filename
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
  )
RETURNING 1`;

export async function upsertGuardedFileRow(
  engine: BrainEngine,
  params: {
    pageSlug: string | null;
    filename: string;
    storagePath: string;
    mimeType: string | null;
    sizeBytes: number;
    contentHash: string;
    sourceId: string;
    targetPageId: number | null;
    metadata: Record<string, unknown>;
  },
): Promise<boolean> {
  const written = await executeRawJsonb(
    engine,
    UPSERT_GUARDED_FILE_ROW_SQL,
    [
      params.pageSlug,
      params.filename,
      params.storagePath,
      params.mimeType,
      params.sizeBytes,
      params.contentHash,
      params.sourceId,
      params.targetPageId,
    ],
    [params.metadata],
  );
  return written.length > 0;
}
