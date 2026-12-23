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
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { hostIdFor, readMachineId } from '../persistence/identity.ts';
import { hashStoredObject, type StorageBackend } from '../storage.ts';
import { slugifyPath } from '../sync.ts';
import { normalizeSlug } from '../utils.ts';

type RawExec = Pick<BrainEngine, 'executeRaw'>;

export interface FileUploadOwnerRow {
  source_id: string;
  page_id: number | null;
  page_slug: string | null;
  filename: string;
  content_hash: string;
  storage_lane: string | null;
  /**
   * What stored the bytes: the folder a `files sync` run uploaded a page-less file from (fileSyncRoot), or
   * ATTACHMENT_ORIGIN. `upload-raw` and stores with a prefix always recorded something `files sync` never did, which
   * counts too. Null on other rows from before #13280, and once an import has replaced the row's metadata.
   */
  origin: string | null;
  owner_page_source_id: string | null;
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

/** The `origin` of every stored file that `files sync` did not upload as a page-less file, so only an old row has none. */
export const ATTACHMENT_ORIGIN = 'attachment';

const ACTIVE_PAGE_ID_SQL = 'SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL';

const UNIQUE_ACTIVE_PAGE_BY_SLUG_SQL = 'SELECT p.id, p.source_id FROM pages p JOIN sources s ON s.id = p.source_id AND s.archived IS NOT TRUE WHERE p.slug = $1 AND p.deleted_at IS NULL LIMIT 2';

const FILE_UPLOAD_OWNER_SQL = `SELECT
  f.source_id,
  f.page_id,
  f.page_slug,
  f.filename,
  f.content_hash,
  f.metadata->>'storage' AS storage_lane,
  COALESCE(f.metadata->>'origin', f.metadata->>'upload_method', f.metadata->>'prefix') AS origin,
  p.source_id AS owner_page_source_id,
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

/**
 * What keeps `files sync` from continuing a row it recorded: the row's source ($3) is archived, or a page holds the
 * file's folder or is the picture's own slug ($1, the folder in its slug spellings), or held it before a rename. A live
 * page of the run's own source ($2) does not.
 */
const SYNCED_FILE_HELD_SQL = `SELECT 1 FROM sources WHERE id = $3 AND archived IS TRUE
UNION ALL SELECT 1 FROM pages WHERE slug = ANY($1::text[]) AND NOT (source_id = $2 AND deleted_at IS NULL)
UNION ALL SELECT 1 FROM slug_aliases WHERE alias_slug = ANY($1::text[])
UNION ALL SELECT 1 FROM slug_rename_history WHERE old_slug = ANY($1::text[])
LIMIT 1`;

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

/**
 * The target of one file of a `gbrain files sync` run over a file the command has already recorded (#13280). Releases
 * before #13163 recorded every synced file under `default` without a page (on Windows without its folder too), so a
 * difference in source alone does not make the file somebody else's. Two rows keep the owner they were recorded with,
 * unless SYNCED_FILE_HELD_SQL finds another page behind the file's folder or an archived source behind the row:
 *   - a page-less row. Under another source than the run's it must be a `default` row without an `origin`, or come
 *     from this same folder on this same machine (`syncRoot`); a run that names its source (`sourceNamed`) never
 *     takes a row that another source than `default` recorded.
 *   - an image page's own picture, when the run's source is the page's source and recorded the row, or an earlier
 *     release uploaded it under `default`. Importing a picture hands an existing row to the new page and drops its upload
 *     record but keeps its source, whose bytes may be in storage. A page any other source has or had for the same picture
 *     holds it too.
 * Every other row is judged against the run's own target.
 */
export async function resolveSyncedFileTarget(
  exec: RawExec,
  row: FileUploadOwnerRow | null,
  target: FileUploadTarget,
  run: { syncRoot: string; sourceNamed: boolean },
): Promise<FileUploadTarget> {
  if (!row || !syncContinuesRow(row, target, run)) return target;
  const folder = target.pageSlug;
  const slugs = new Set(folder === null ? [] : [folder, normalizeSlug(folder), slugifyPath(folder)]);
  if (row.owner_page_slug !== null) slugs.add(row.owner_page_slug);
  const held = await exec.executeRaw(SYNCED_FILE_HELD_SQL, [[...slugs], target.sourceId, row.source_id]);
  if (held.length > 0) return target;
  return { ...target, sourceId: row.source_id, pageSlug: row.owner_page_slug ?? row.page_slug, targetPageId: row.page_id };
}

/** True when nothing says what stored the row's bytes, as on every row `files sync` recorded before #13163. */
export function isEarlierReleaseRow(row: FileUploadOwnerRow): boolean {
  return row.source_id === 'default' && row.origin === null;
}

/**
 * The folder of a `files sync` run as its rows record it. Machines that share a brain can use one path for different
 * folders, so it names the machine too: gbrain's host id, and the system's machine id for a host id that was copied to
 * another machine. Without a saved host id no later run matches the folder.
 */
export function fileSyncRoot(engine: BrainEngine, dir: string): string {
  let host: string;
  try {
    host = hostIdFor(engine);
  } catch { // silent-read-ok: an id that cannot be saved only means that a run of another source is refused
    host = randomUUID();
  }
  return [host, readMachineId() ?? '', realpathSync(dir)].join(':');
}

function syncContinuesRow(
  row: FileUploadOwnerRow,
  target: FileUploadTarget,
  run: { syncRoot: string; sourceNamed: boolean },
): boolean {
  if (row.page_id !== null) {
    return isOwnImagePageRow(row, target.storagePath)
      && row.owner_page_source_id === target.sourceId
      && (row.source_id === target.sourceId || (isEarlierReleaseRow(row) && row.storage_lane !== null));
  }
  if (row.storage_lane === 'git') return false;
  // Only a Windows run of an earlier release left the folder out. An upload without a page has none either (`unsorted/`).
  const folderUnrecorded = isEarlierReleaseRow(row) && row.page_slug === null && target.pageSlug !== null && target.pageSlug !== 'unsorted';
  if (!folderUnrecorded && (row.page_slug !== target.pageSlug || target.targetPageId !== null)) return false;
  if (row.source_id === target.sourceId) return true;
  if (isEarlierReleaseRow(row)) return true;
  return row.origin === run.syncRoot && (row.source_id === 'default' || !run.sourceNamed);
}

/** True when the row is the picture of its own live image page: the page's slug is the picture's path (importImageFile). */
export function isOwnImagePageRow(row: FileUploadOwnerRow, storagePath: string): boolean {
  return row.page_id !== null
    && row.owner_page_deleted_at == null
    && row.owner_page_slug === normalizeSlug(storagePath);
}

/**
 * What storage holds for an image page's own picture. Importing a changed picture replaces the row's hash and drops
 * its upload record without storing any bytes, so only a row that still names its storage lane vouches for the object.
 * `lost`: the recorded object is gone. `unsent`: never uploaded. `unknown`: other bytes, or storage can't be read.
 */
export async function inspectStoredPicture(
  storage: StorageBackend,
  row: FileUploadOwnerRow,
  storagePath: string,
): Promise<'current' | 'unsent' | 'lost' | 'unknown'> {
  if (row.storage_lane === 'git') return 'current';
  let stored: Awaited<ReturnType<typeof hashStoredObject>>;
  try {
    if (!(await storage.exists(storagePath))) return row.storage_lane === null ? 'unsent' : 'lost';
    if (row.storage_lane !== null) return 'current';
    stored = await hashStoredObject(storage, storagePath);
  } catch { // silent-read-ok: an object that cannot be read is reported as a conflict, never overwritten
    return 'unknown';
  }
  return stored.sha256 === normalizeFileHash(row.content_hash) ? 'current' : 'unknown';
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
