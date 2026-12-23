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
import {
  ANY_OWNER_ONLY_SQL,
  OWNER_ONLY_HELD,
  OWNER_ONLY_LINEAGE_PRESENT_SQL,
  ownerOnlyForm,
  type OwnerOnlyForm,
} from '../access/owner-only.ts';
import { schemaVersionSeen } from '../migrate-pending.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

export const IMAGE_IMPORT_STORAGE_ORIGIN = 'image_import';

/**
 * Closed refusal origins for managed image imports and renames (#13014, #13899).
 * Persisted in `persistence_requests.error_detail.origin` so per-file hold
 * classification never depends on human-facing error message text.
 */
export const IMAGE_HOLD_IMMEDIATE_ORIGINS = [
  'image_empty',
  'image_too_large',
  'image_decode_failed',
  'image_protected_ocr',
  'image_ocr_required',
  'image_symlink',
  'image_rename_foreign_attachment',
  'image_rename_derived_from',
  'image_rename_folder_access',
] as const;
export type ImageHoldImmediateOrigin = typeof IMAGE_HOLD_IMMEDIATE_ORIGINS[number];

export const IMAGE_HOLD_REPEATED_ORIGINS = [
  'image_decode_timeout',
] as const;
export type ImageHoldRepeatedOrigin = typeof IMAGE_HOLD_REPEATED_ORIGINS[number];

export type ImageRefusalOrigin = ImageHoldImmediateOrigin | ImageHoldRepeatedOrigin;

export function isImmediateImageHoldOrigin(origin: unknown): origin is ImageHoldImmediateOrigin {
  return typeof origin === 'string' && (IMAGE_HOLD_IMMEDIATE_ORIGINS as readonly string[]).includes(origin);
}

export function isRepeatedImageHoldOrigin(origin: unknown): origin is ImageHoldRepeatedOrigin {
  return typeof origin === 'string' && (IMAGE_HOLD_REPEATED_ORIGINS as readonly string[]).includes(origin);
}

export function isImageHoldOrigin(origin: unknown): origin is ImageRefusalOrigin {
  return isImmediateImageHoldOrigin(origin) || isRepeatedImageHoldOrigin(origin);
}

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

const PRIVACY_BEARING_PAGE_TYPES = new Set(['atom', 'question', 'concept', 'event']);

const DERIVED_ORIGIN_KEYS = [
  'synthesized_by',
  'source_slug',
  'captured_via',
  'event',
] as const;

/**
 * Retyped image pages (`page_kind = 'image'` with `type` in
 * `atom` / `question` / `concept` / `event`) carry type-based default privacy
 * and derived-origin checks (`derivedPageSql`, `derivedOriginPrivateSql`,
 * `originAllowedSql`). Preserve those types across re-imports and renames so
 * retained attachments and `raw_data` never drop to default-world `image`.
 */
export function preserveImagePageType(storedType: string | null | undefined): string {
  return storedType && PRIVACY_BEARING_PAGE_TYPES.has(storedType) ? storedType : 'image';
}

/**
 * Image binaries carry no YAML frontmatter, so any access or privacy labels on a
 * stored image page (`visibility`, privacy aliases, `readable_by`,
 * `pinned_question`, `derived_from`) live only in the database. Preserve every
 * present key (including explicit `null`, which still satisfies SQL `?` checks
 * such as `frontmatter ? 'readable_by'`) across renames and re-imports so
 * retained attachments and `raw_data` never widen access. For retyped derived
 * image pages, also preserve origin-lineage keys used by read-time privacy SQL.
 */
export function preserveImageAccessLabels(
  frontmatter: Record<string, unknown>,
  stored: unknown,
  storedType?: string | null,
): Record<string, unknown> {
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return frontmatter;
  const source = stored as Record<string, unknown>;
  const keys: readonly string[] = storedType && PRIVACY_BEARING_PAGE_TYPES.has(storedType)
    ? [...IMAGE_PRESERVED_ACCESS_KEYS, ...DERIVED_ORIGIN_KEYS]
    : IMAGE_PRESERVED_ACCESS_KEYS;
  let merged: Record<string, unknown> | null = null;
  for (const key of keys) {
    if (!Object.hasOwn(source, key) || source[key] === undefined) continue;
    merged ??= { ...frontmatter };
    merged[key] = structuredClone(source[key]);
  }
  return merged ?? frontmatter;
}

function parseFileMetadataObject(metadata: unknown): Record<string, unknown> | null {
  let meta = metadata;
  if (typeof meta === 'string') {
    try { meta = JSON.parse(meta); } catch { return null; }
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  return meta as Record<string, unknown>;
}

/**
 * True when a `files.metadata` record belongs strictly to a repository-backed
 * file (git `upload-raw` or synced image asset) whose bytes never lived in the
 * object storage backend. Accepts legacy #2339 double-encoded JSON strings the
 * same way `files verify` and `imageAssetStorageLane` do. Legacy unmarked
 * `{}` rows and explicit backend lanes (`local` / `s3` / `supabase`) return false.
 */
export function isRepoOnlyFileMetadata(metadata: unknown): boolean {
  const record = parseFileMetadataObject(metadata);
  if (!record) return false;
  if (record.storage === 'git') return true;
  return record.storage == null && record.storage_origin === IMAGE_IMPORT_STORAGE_ORIGIN;
}

export interface LegacyImageSourceFileContext {
  isImagePage: boolean;
  fileSourceId?: string | null;
  pageSourceId?: string | null;
}

/**
 * True when a purged page's `files` row lacks an explicit `metadata.storage`
 * lane and must not be sent to `storage.delete`:
 *   - Any unmarked row whose `source_id` differs from the purged page's source
 *     (pre-upgrade cross-source collision).
 *   - Any unmarked row on an image page (`page_kind = 'image'` or image-path
 *     `type = 'image'`), where pre-upgrade image imports wrote `metadata = {}`
 *     and classic renames + edits or capped version history can leave the old
 *     key unmatched by current path or hash.
 * Explicit backend attachments (`metadata.storage` set to a non-git lane,
 * including legacy #2339 double-encoded JSON strings) always return false so
 * backend deletion remains intact.
 */
export function isLegacyUnmarkedImageSourceFile(
  metadata: unknown,
  ctx: LegacyImageSourceFileContext,
): boolean {
  const record = parseFileMetadataObject(metadata);
  if (record && typeof record.storage === 'string' && record.storage.length > 0) return false;
  if (ctx.fileSourceId && ctx.pageSourceId && ctx.fileSourceId !== ctx.pageSourceId) {
    return true;
  }
  return ctx.isImagePage;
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
    AND files.metadata->>'storage_origin' = 'image_import'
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
 * source, a storage-backend or git attachment, an unmarked legacy `{}` row
 * (indistinguishable from a pre-#4910 upload), or non-object metadata, leaving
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
  const record = meta as Record<string, unknown>;
  if (record.storage != null || record.storage_origin !== IMAGE_IMPORT_STORAGE_ORIGIN) return false;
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
    AND metadata->>'storage_origin' = 'image_import'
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

const OWNER_ONLY_PAGE_FRAGMENT = {
  mp: {
    mode: sqlFragment`((SELECT ${trustedSql(OWNER_ONLY_LINEAGE_PRESENT_SQL)}) AND gbrain_owner_only_lineage('pages', mp.id, (SELECT gbrain_owner_only_read_mode())))`,
    fn: sqlFragment`((SELECT ${trustedSql(OWNER_ONLY_LINEAGE_PRESENT_SQL)}) AND gbrain_owner_only_lineage('pages', mp.id))`,
    closed: sqlFragment`(${trustedSql(ANY_OWNER_ONLY_SQL)} OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
      WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND held.objsubid = 0 AND held.description = ${OWNER_ONLY_HELD}))`,
  },
  fp: {
    mode: sqlFragment`((SELECT ${trustedSql(OWNER_ONLY_LINEAGE_PRESENT_SQL)}) AND gbrain_owner_only_lineage('pages', fp.id, (SELECT gbrain_owner_only_read_mode())))`,
    fn: sqlFragment`((SELECT ${trustedSql(OWNER_ONLY_LINEAGE_PRESENT_SQL)}) AND gbrain_owner_only_lineage('pages', fp.id))`,
    closed: sqlFragment`(${trustedSql(ANY_OWNER_ONLY_SQL)} OR EXISTS (SELECT 1 FROM pg_catalog.pg_description held
      WHERE held.objoid = pg_catalog.to_regclass('public.owner_only_marks') AND held.classoid = 'pg_catalog.pg_class'::pg_catalog.regclass
        AND held.objsubid = 0 AND held.description = ${OWNER_ONLY_HELD}))`,
  },
} as const;

const PAGE_RESTRICTION_PREFIX = {
  mp: sqlFragment`mp.page_readers IS NOT NULL
    OR mp.frontmatter ? 'readable_by'
    OR mp.folder_rule_ids IS NOT NULL
    OR gbrain_access_pending_covers(mp.source_id, mp.slug)
    OR gbrain_access_state_unreadable()
    OR mp.frontmatter ? 'pinned_question'
    OR mp.frontmatter ? 'derived_from'
    OR mp.type IN ('atom', 'question', 'concept', 'event')
    OR (mp.frontmatter ? 'visibility' AND COALESCE(lower(btrim(mp.frontmatter->>'visibility')), '') <> 'world')
    OR (mp.frontmatter->>'visibility' IS NULL AND (mp.frontmatter ? 'access' OR mp.frontmatter ? 'confidentiality'))`,
  fp: sqlFragment`fp.page_readers IS NOT NULL
    OR fp.frontmatter ? 'readable_by'
    OR fp.folder_rule_ids IS NOT NULL
    OR gbrain_access_pending_covers(fp.source_id, fp.slug)
    OR gbrain_access_state_unreadable()
    OR fp.frontmatter ? 'pinned_question'
    OR fp.frontmatter ? 'derived_from'
    OR fp.type IN ('atom', 'question', 'concept', 'event')
    OR (fp.frontmatter ? 'visibility' AND COALESCE(lower(btrim(fp.frontmatter->>'visibility')), '') <> 'world')
    OR (fp.frontmatter->>'visibility' IS NULL AND (fp.frontmatter ? 'access' OR fp.frontmatter ? 'confidentiality'))`,
} as const;

function pageHasAnyRestrictionFragment(alias: 'mp' | 'fp', form: OwnerOnlyForm): SqlFragment {
  return sqlFragment`(${PAGE_RESTRICTION_PREFIX[alias]} OR ${OWNER_ONLY_PAGE_FRAGMENT[alias][form]})`;
}

/**
 * True when moving an image page off `oldSlug` could widen access under
 * `fileReadableSql` (which checks EVERY page matching `fp.id = f.page_id OR
 * fp.slug = f.page_slug` across all sources, including soft-deleted rows):
 *   1. Forward direction: the moving page is restricted and another page/source
 *      has any attachment (bound by `page_id` OR unbound `page_id IS NULL`) at
 *      `oldSlug` that relied on this page's slug check.
 *   2. Reverse direction: the moving page carries retained attachments (bound
 *      to it or same-source unbound at `oldSlug`, excluding its own repo-asset
 *      row) that will move off `oldSlug`, while another page at `oldSlug` is
 *      restricted and was guarding those attachments.
 */
export async function hasExposedForeignSlugAttachments(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  oldSlug: string,
): Promise<boolean> {
  const form = ownerOnlyForm(schemaVersionSeen(exec));
  const { text, params } = renderFragment(sqlFragment`SELECT (
      EXISTS (
        SELECT 1
          FROM files f
          JOIN pages mp ON mp.source_id = ${sourceId} AND mp.slug = ${oldSlug} AND mp.deleted_at IS NULL
         WHERE f.page_slug = ${oldSlug}
           AND (
             (f.page_id IS NOT NULL AND f.page_id <> mp.id)
             OR (f.page_id IS NULL AND f.source_id IS NOT NULL AND f.source_id <> ${sourceId})
           )
           AND ${pageHasAnyRestrictionFragment('mp', form)}
      )
      OR EXISTS (
        SELECT 1
          FROM pages mp
          JOIN pages fp ON fp.slug = ${oldSlug} AND fp.id <> mp.id
         WHERE mp.source_id = ${sourceId}
           AND mp.slug = ${oldSlug}
           AND mp.deleted_at IS NULL
           AND ${pageHasAnyRestrictionFragment('fp', form)}
           AND EXISTS (
             SELECT 1
               FROM files f
              WHERE (
                f.page_id = mp.id
                OR (f.page_id IS NULL AND f.page_slug = ${oldSlug} AND (f.source_id = ${sourceId} OR f.source_id IS NULL))
              )
                AND (
                  f.source_id = ${sourceId}
                  AND jsonb_typeof(f.metadata) = 'object'
                  AND f.metadata->>'storage' IS NULL
                  AND COALESCE(f.metadata->>'storage_origin', '') = 'image_import'
                  AND (
                    f.page_id = mp.id
                    OR (f.page_id IS NULL AND f.page_slug = ${oldSlug} AND lower(f.storage_path) = lower(${oldSlug}))
                  )
                  AND (
                    lower(f.storage_path) = lower(${oldSlug})
                    OR (mp.source_path IS NOT NULL AND lower(f.storage_path) = lower(mp.source_path))
                  )
                ) IS NOT TRUE
           )
      )
    ) AS exposed`);
  const rows = await exec.executeRaw<{ exposed: boolean }>(text, params);
  return Boolean(rows[0]?.exposed);
}

/**
 * True when moving a restricted/private image page off `oldSlug` would drop
 * declared `derived_from` privacy on another same-source page, because
 * `declaredLineagePrivateSql` matches `pages.slug` literally without following
 * `slug_aliases`.
 */
export async function hasUnprotectedDerivedFromDependents(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  oldSlug: string,
): Promise<boolean> {
  const form = ownerOnlyForm(schemaVersionSeen(exec));
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS n
       FROM pages mp
       JOIN pages d ON d.source_id = mp.source_id AND d.id <> mp.id
      WHERE mp.source_id = ${sourceId}
        AND mp.slug = ${oldSlug}
        AND mp.deleted_at IS NULL
        AND ${pageHasAnyRestrictionFragment('mp', form)}
        AND COALESCE(d.frontmatter->>'visibility', '') <> 'private'
        AND jsonb_typeof(d.frontmatter->'derived_from') IN ('array', 'string')
        AND ${oldSlug} = ANY(ARRAY(
          SELECT regexp_replace(declared.slug, '\\.md$', '')
            FROM jsonb_array_elements_text(
              CASE WHEN jsonb_typeof(d.frontmatter->'derived_from') = 'array' THEN d.frontmatter->'derived_from'
                   ELSE jsonb_build_array(d.frontmatter->'derived_from') END
            ) AS declared(slug)
        ))`);
  const rows = await exec.executeRaw<{ n: number }>(text, params);
  return Number(rows[0]?.n ?? 0) > 0;
}

export interface ImageFolderAccessState {
  folderRuleIds: string[];
  pendingCovered: boolean;
  stateUnreadable: boolean;
}

/**
 * True when moving an image page drops any applied folder access rule, leaves a
 * pending/invalid folder-policy coverage prefix, or encounters unreadable access state.
 */
export function folderAccessWidened(
  before: ImageFolderAccessState,
  after: ImageFolderAccessState,
): boolean {
  if (before.stateUnreadable || after.stateUnreadable) return true;
  if (before.pendingCovered && !after.pendingCovered) return true;
  if (before.folderRuleIds.length === 0) return false;
  const afterSet = new Set(after.folderRuleIds);
  return before.folderRuleIds.some((id) => !afterSet.has(id));
}

export async function readImageFolderAccessState(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  slug: string,
  opts?: { stampedOnly?: boolean },
): Promise<ImageFolderAccessState | null> {
  const rows = await exec.executeRaw<{
    folder_rule_ids: string[] | null;
    derived_rule_ids: string[] | null;
    pending_covered: boolean;
    state_unreadable: boolean;
  }>(
    `SELECT p.folder_rule_ids,
            gbrain_access_folder_rules(p.source_id, p.slug) AS derived_rule_ids,
            gbrain_access_pending_covers(p.source_id, p.slug) AS pending_covered,
            gbrain_access_state_unreadable() AS state_unreadable
       FROM pages p
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`,
    [sourceId, slug],
  );
  const row = rows[0];
  if (!row) return null;
  const stamped = Array.isArray(row.folder_rule_ids) ? row.folder_rule_ids : [];
  const derived = Array.isArray(row.derived_rule_ids) ? row.derived_rule_ids : [];
  return {
    folderRuleIds: opts?.stampedOnly ? stamped : [...new Set([...stamped, ...derived])],
    pendingCovered: Boolean(row.pending_covered),
    stateUnreadable: Boolean(row.state_unreadable),
  };
}

export async function previewImageRenameWidensFolderAccess(
  exec: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
  oldSlug: string,
  newSlug: string,
): Promise<boolean> {
  if (oldSlug === newSlug) return false;
  const before = await readImageFolderAccessState(exec, sourceId, oldSlug);
  if (!before) return false;
  const [dest] = await exec.executeRaw<{
    derived_rule_ids: string[] | null;
    pending_covered: boolean;
    state_unreadable: boolean;
  }>(
    `SELECT gbrain_access_folder_rules($1, $2) AS derived_rule_ids,
            gbrain_access_pending_covers($1, $2) AS pending_covered,
            gbrain_access_state_unreadable() AS state_unreadable`,
    [sourceId, newSlug],
  );
  return folderAccessWidened(before, {
    folderRuleIds: Array.isArray(dest?.derived_rule_ids) ? dest.derived_rule_ids : [],
    pendingCovered: Boolean(dest?.pending_covered),
    stateUnreadable: Boolean(dest?.state_unreadable),
  });
}
