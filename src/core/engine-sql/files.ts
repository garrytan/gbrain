/**
 * Files (v0.27.1): binary asset metadata, one SQL implementation for both
 * engines (refactor wave 1, W1-extended). Statement text is PostgresEngine's
 * master text (SQL-text golden `sql-text/files.json`); PGLite runs the same
 * statements (docs/designs/refactor-wave-1/w1-inventory.md). Image bytes never
 * touch the DB (storage_path references a path inside the brain repo).
 * Identity is storage_path; re-upsert by the page that holds it overwrites in
 * place, and another page or source is refused (`storage_path_held`). Reads were unscoped on
 * master (EO4 inventory): `LegacyUnscopedRead`.
 */
import type { FileRow, FileSpec, ListFilesOptions } from '../engine.ts';
import { jsonbParam, type SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment } from './fragment.ts';
import { compileRowNormalizer } from './normalize.ts';

/** files.size_bytes is BIGINT, which postgres.js decodes as a BigInt; FileRow says number on every engine. */
const fileRow = compileRowNormalizer<FileRow>({ size_bytes: 'bigint' });

/** `code` of upsertFile's refusal when another page or source holds the storage path. */
export const STORAGE_PATH_HELD = 'storage_path_held';

export async function upsertFile(exec: SqlExecutor, spec: FileSpec): Promise<{ id: number; created: boolean }> {
    const sourceId = spec.source_id ?? 'default';
    const metadata = spec.metadata ?? {};
    const { rows } = await exec.run<{ id: number; created: boolean }>(sqlFragment`
      INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata)
      VALUES (${sourceId}, ${spec.page_slug ?? null}, ${spec.page_id ?? null}, ${spec.filename}, ${spec.storage_path}, ${spec.mime_type ?? null}, ${spec.size_bytes ?? null}, ${spec.content_hash}, ${jsonbParam(metadata)})
      ON CONFLICT (storage_path) DO UPDATE SET
        page_slug = EXCLUDED.page_slug,
        page_id = EXCLUDED.page_id,
        filename = EXCLUDED.filename,
        mime_type = EXCLUDED.mime_type,
        size_bytes = EXCLUDED.size_bytes,
        content_hash = EXCLUDED.content_hash,
        metadata = EXCLUDED.metadata
      WHERE files.source_id = EXCLUDED.source_id
        AND (files.page_id = EXCLUDED.page_id OR (files.page_id IS NULL AND (files.page_slug IS NULL OR files.page_slug IS NOT DISTINCT FROM EXCLUDED.page_slug)))
      RETURNING id, (xmax = 0) AS created
    `);
    // storage_path is unique across sources and pages: a row another page or source holds (an attachment) stays theirs.
    if (rows.length === 0) throw Object.assign(new Error(`storage path ${spec.storage_path} is held by another page or source`), { code: STORAGE_PATH_HELD });
    return { id: rows[0].id, created: !!rows[0].created };
  }

export async function getFile(exec: LegacyUnscopedRead, sourceId: string, storagePath: string): Promise<FileRow | null> {
    const { rows } = await exec.run(sqlFragment`
      SELECT id, source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at
      FROM files
      WHERE source_id = ${sourceId} AND storage_path = ${storagePath}
      LIMIT 1
    `);
    return rows.length > 0 ? fileRow(rows[0]) : null;
  }

/**
 * The files `gbrain files list` prints: one slug's by filename, or every file by page slug (no slug last) then
 * filename. The id tie-break keeps a page of equal names in one fixed order.
 */
export async function listFiles(exec: LegacyUnscopedRead, opts: ListFilesOptions): Promise<FileRow[]> {
    const { rows } = opts.pageSlug != null
      ? await exec.run(sqlFragment`
      SELECT id, source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at
      FROM files
      WHERE page_slug = ${opts.pageSlug}
      ORDER BY filename, id
      LIMIT ${opts.limit}
    `)
      : await exec.run(sqlFragment`
      SELECT id, source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at
      FROM files
      ORDER BY page_slug, filename, id
      LIMIT ${opts.limit}
    `);
    return rows.map(row => fileRow(row));
  }

export async function listFilesForPage(exec: LegacyUnscopedRead, pageId: number): Promise<FileRow[]> {
    const { rows } = await exec.run(sqlFragment`
      SELECT id, source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash, metadata, created_at
      FROM files
      WHERE page_id = ${pageId}
      ORDER BY created_at ASC, id ASC
    `);
    return rows.map(row => fileRow(row));
  }
