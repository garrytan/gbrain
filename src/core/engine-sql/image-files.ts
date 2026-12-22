/**
 * Ownership-guarded SQL helpers for synced/imported image-page rows in `files`.
 *
 * Kept separate from `engine-sql/files.ts` so `BrainEngine.upsertFile` preserves
 * its Rust-parity SQL text golden (`sql-text/files.json`) while multimodal image
 * ingestion and managed image renames enforce ownership boundaries:
 *   - An image import never steals a `files` row owned by another page, another
 *     source, an uploaded backend/git attachment, or non-object legacy metadata.
 *   - A managed image rename removes only the image page's own repo-asset row at
 *     the old path, keeping every user-uploaded attachment intact.
 */
import type { BrainEngine, FileRow, FileSpec } from '../engine.ts';
import { hasCapability } from '../engine-capabilities.ts';
import type { Page } from '../types.ts';
import { executeRawJsonb } from '../sql-query.ts';
import { privatePagesFilterFragment } from '../search/private-visibility.ts';

export const IMAGE_IMPORT_STORAGE_ORIGIN = 'image_import';

const RENAMED_IMAGE_PAGE = Symbol('gbrain.renamedImagePage');

/** Internal side-channel passing a managed-sync rename source page to `importImageFile` without expanding the public `ImportImageOptions` surface. */
export function attachRenamedImagePage<T extends object>(opts: T, page: Page): T {
  Object.defineProperty(opts, RENAMED_IMAGE_PAGE, { value: page, enumerable: false });
  return opts;
}

export function readRenamedImagePage(opts: object | undefined): Page | undefined {
  return opts ? (opts as Record<symbol, Page | undefined>)[RENAMED_IMAGE_PAGE] : undefined;
}

export function normalizeImageStoragePath(relativePath: string): string {
  return relativePath.replace(/[\\/]/g, '/');
}

const IMAGE_PRESERVED_ACCESS_KEYS = [
  'visibility',
  'access',
  'confidentiality',
  'readable_by',
  'pinned_question',
  'derived_from',
] as const;

/**
 * Image binaries carry no YAML frontmatter, so any access or privacy labels on a
 * stored image page (`visibility`, privacy aliases, `readable_by`,
 * `pinned_question`, `derived_from`) live only in the database. Preserve every
 * present key (including explicit `null`, which still satisfies SQL `?` checks
 * such as `frontmatter ? 'readable_by'`) across renames and re-imports so
 * retained attachments and `raw_data` never widen access.
 */
export function preserveImageAccessLabels(
  frontmatter: Record<string, unknown>,
  stored: unknown,
): Record<string, unknown> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return frontmatter;
  const source = stored as Record<string, unknown>;
  let merged: Record<string, unknown> | null = null;
  for (const key of IMAGE_PRESERVED_ACCESS_KEYS) {
    if (!Object.hasOwn(source, key) || source[key] === undefined) continue;
    merged ??= { ...frontmatter };
    merged[key] = structuredClone(source[key]);
  }
  return merged ?? frontmatter;
}

/**
 * True when a `files.metadata` record belongs strictly to a repository-backed
 * file (git `upload-raw` or synced image asset) whose bytes never lived in the
 * object storage backend. Legacy unmarked `{}` rows and explicit backend lanes
 * (`local` / `s3` / `supabase`) return false.
 */
export function isRepoOnlyFileMetadata(metadata: unknown): boolean {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;
  const record = metadata as Record<string, unknown>;
  if (record.storage === 'git') return true;
  return record.storage == null && record.storage_origin === IMAGE_IMPORT_STORAGE_ORIGIN;
}

export interface LegacyImageSourceFileContext {
  isImagePage: boolean;
  pageSlug?: string | null;
  pageSourcePath?: string | null;
  historicalSourcePaths?: readonly string[];
  pageContentHash?: string | null;
  fileContentHash?: string | null;
  fileSourceId?: string | null;
  pageSourceId?: string | null;
}

/**
 * True when a purged page's `files` row is an unmarked legacy image-source row
 * (or belongs to a different source after a pre-upgrade cross-source collision)
 * whose storage key must not be sent to `storage.delete`:
 *   - Any row whose `source_id` belongs to a different source than the purged page.
 *   - Any row on an image page (`page_kind = 'image'` or `type = 'image'`) with
 *     no explicit backend `metadata.storage` lane whose normalized `storage_path`
 *     matches the page's current `source_path`, its `slug` (pre-0.60.182 NULL
 *     `source_path` image pages), any historical `source_path` in `page_versions`
 *     (renamed image pages), or whose `content_hash` matches the image page's
 *     `content_hash` (classic renames without version history).
 * Explicit backend attachments (`metadata.storage` set) on the page's own source
 * continue to return false so backend deletion remains intact.
 */
export function isLegacyUnmarkedImageSourceFile(
  metadata: unknown,
  storagePath: string,
  ctx: LegacyImageSourceFileContext,
): boolean {
  if (metadata && typeof metadata === 'object' && !Array.isArray(metadata)) {
    const record = metadata as Record<string, unknown>;
    if (typeof record.storage === 'string' && record.storage.length > 0) return false;
  }
  if (ctx.fileSourceId && ctx.pageSourceId && ctx.fileSourceId !== ctx.pageSourceId) {
    return true;
  }
  if (!ctx.isImagePage) return false;
  const normStorage = normalizeImageStoragePath(storagePath).toLowerCase();
  const candidates = [
    ctx.pageSourcePath,
    ctx.pageSlug,
    ...(ctx.historicalSourcePaths ?? []),
  ];
  for (const candidate of candidates) {
    if (candidate && normalizeImageStoragePath(candidate).toLowerCase() === normStorage) {
      return true;
    }
  }
  return !!(ctx.fileContentHash && ctx.pageContentHash && ctx.fileContentHash === ctx.pageContentHash);
}

const UPSERT_IMAGE_ASSET_FILE_SQL = `
  INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
  ON CONFLICT (storage_path) DO UPDATE SET
    page_slug = EXCLUDED.page_slug,
    page_id = EXCLUDED.page_id,
    filename = EXCLUDED.filename,
    mime_type = EXCLUDED.mime_type,
    size_bytes = EXCLUDED.size_bytes,
    content_hash = EXCLUDED.content_hash,
    metadata = EXCLUDED.metadata
  WHERE files.source_id = EXCLUDED.source_id
    AND jsonb_typeof(files.metadata) = 'object'
    AND files.metadata->>'storage' IS NULL
    AND (
      (EXCLUDED.page_id IS NOT NULL AND files.page_id = EXCLUDED.page_id)
      OR (
        files.page_id IS NULL
        AND files.page_slug = EXCLUDED.page_slug
        AND lower(files.storage_path) = EXCLUDED.page_slug
      )
    )
  RETURNING id, (xmax = 0) AS created
`;

/**
 * Inserts or updates the repo-asset `files` row for an imported image page.
 * Returns null when `storage_path` is already owned by another page, another
 * source, a storage-backend or git attachment, or non-object metadata, leaving
 * that existing row untouched.
 */
function isOwnedImageAssetRow(
  row: FileRow,
  sourceId: string,
  pageId: number | null,
  pageSlug: string,
  storagePath: string,
): boolean {
  if (row.source_id !== sourceId) return false;
  const meta: unknown = row.metadata;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if ((meta as Record<string, unknown>).storage != null) return false;
  if (pageId != null && row.page_id === pageId) return true;
  return row.page_id == null && row.page_slug === pageSlug && storagePath.toLowerCase() === pageSlug;
}

export async function upsertImageAssetFile(
  exec: BrainEngine,
  spec: FileSpec & { source_id: string; page_slug: string; page_id: number | null },
): Promise<{ id: number; created: boolean } | null> {
  const storagePath = normalizeImageStoragePath(spec.storage_path);
  const metadata = {
    ...(spec.metadata && typeof spec.metadata === 'object' ? spec.metadata : {}),
    storage_origin: IMAGE_IMPORT_STORAGE_ORIGIN,
  };
  if (!exec.capabilities || hasCapability(exec, 'raw_sql')) {
    const rows = await executeRawJsonb<{ id: number; created: boolean }>(
      exec,
      UPSERT_IMAGE_ASSET_FILE_SQL,
      [
        spec.source_id,
        spec.page_slug,
        spec.page_id,
        spec.filename,
        storagePath,
        spec.mime_type ?? null,
        spec.size_bytes ?? null,
        spec.content_hash,
      ],
      [metadata],
    );
    if (rows.length === 0) return null;
    return { id: rows[0]!.id, created: !!rows[0]!.created };
  }
  if (typeof exec.listAllSources !== 'function' || typeof exec.getFile !== 'function') {
    return null;
  }
  const sources = await exec.listAllSources({ includeArchived: true });
  const sourceIds = new Set<string>([spec.source_id]);
  for (const s of sources) {
    if (s?.id) sourceIds.add(s.id);
  }
  let existing: FileRow | null = null;
  for (const sid of sourceIds) {
    const row = await exec.getFile(sid, storagePath);
    if (row) {
      if (sid !== spec.source_id || row.source_id !== spec.source_id) {
        return null;
      }
      existing = row;
      break;
    }
  }
  if (existing && !isOwnedImageAssetRow(existing, spec.source_id, spec.page_id, spec.page_slug, storagePath)) {
    return null;
  }
  return exec.upsertFile({ ...spec, storage_path: storagePath, metadata });
}

const DELETE_RENAMED_IMAGE_ASSET_FILE_SQL = `
  DELETE FROM files
  WHERE source_id = $1
    AND (storage_path = ANY($3::text[]) OR lower(storage_path) = lower($4))
    AND jsonb_typeof(metadata) = 'object'
    AND metadata->>'storage' IS NULL
    AND (
      page_id = $2
      OR (
        page_id IS NULL
        AND page_slug = $4
        AND lower(storage_path) = lower($4)
      )
    )
  RETURNING id
`;

/**
 * Removes only the renamed image page's own repo-asset `files` row(s) at the
 * old path(s). User-uploaded attachments (different `storage_path` and/or a
 * non-null `metadata.storage` lane) and other pages' rows are never matched.
 */
export async function deleteRenamedImageAssetFile(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  pageId: number,
  oldSlug: string,
  oldPaths: readonly (string | null | undefined)[],
): Promise<number> {
  const paths = [...new Set(
    oldPaths
      .filter((p): p is string => typeof p === 'string' && p.length > 0)
      .map(normalizeImageStoragePath),
  )];
  if (paths.length === 0) return 0;
  const rows = await exec.executeRaw<{ id: number }>(
    DELETE_RENAMED_IMAGE_ASSET_FILE_SQL,
    [sourceId, pageId, paths, oldSlug],
  );
  return rows.length;
}

/**
 * Rebinds same-source (or source-less) slug-only (`page_id IS NULL`) attachments
 * left at `oldSlug` onto the moved image page (`newSlug`, `pageId`) so moving a
 * restricted image never drops their page-level access checks under `file_list`
 * and `file_url`. Runs after `deleteRenamedImageAssetFile` removes the image's
 * own repo-asset row.
 */
export async function rebindRenamedImageSlugAttachments(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  pageId: number,
  oldSlug: string,
  newSlug: string,
): Promise<number> {
  if (oldSlug === newSlug) return 0;
  const rows = await exec.executeRaw<{ id: number }>(
    `UPDATE files
        SET page_slug = $3, page_id = $4
      WHERE (source_id = $1 OR source_id IS NULL)
        AND page_id IS NULL
        AND page_slug = $2
      RETURNING id`,
    [sourceId, oldSlug, newSlug, pageId],
  );
  return rows.length;
}

/**
 * True when moving a restricted image page off `oldSlug` would leave a foreign-source
 * slug-only (`page_id IS NULL`) attachment at `oldSlug` without any remaining
 * restricted page guarding that slug under `fileReadableSql`.
 */
export async function hasExposedForeignSlugAttachments(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  oldSlug: string,
): Promise<boolean> {
  const rows = await exec.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n
       FROM files f
       JOIN pages mp ON mp.source_id = $1 AND mp.slug = $2 AND mp.deleted_at IS NULL
      WHERE f.page_id IS NULL
        AND f.page_slug = $2
        AND f.source_id IS NOT NULL
        AND f.source_id <> $1
        AND NOT ${privatePagesFilterFragment('mp')}
        AND NOT EXISTS (SELECT 1 FROM pages fp WHERE fp.slug = $2 AND fp.id <> mp.id AND NOT ${privatePagesFilterFragment('fp')})`,
    [sourceId, oldSlug],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}
