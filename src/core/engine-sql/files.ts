/**
 * Files (v0.27.1): binary asset metadata, one SQL implementation for both
 * engines (refactor wave 1, W1-extended). Statement text is PostgresEngine's
 * master text (SQL-text golden `sql-text/files.json`); PGLite runs the same
 * statements (docs/designs/refactor-wave-1/w1-inventory.md). Image bytes never
 * touch the DB (storage_path references a path inside the brain repo).
 * Identity is (source_id, storage_path); re-upsert with same content_hash is
 * a no-op, different content_hash overwrites in place. Reads were unscoped on
 * master (EO4 inventory): `LegacyUnscopedRead`.
 */
import type { FileRow, FileSpec, ListFilesOptions } from '../engine.ts';
import { jsonbParam, type RawQuery, type SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment } from './fragment.ts';
import { compileRowNormalizer } from './normalize.ts';

/** files.size_bytes is BIGINT, which postgres.js decodes as a BigInt; FileRow says number on every engine. */
const fileRow = compileRowNormalizer<FileRow>({ size_bytes: 'bigint' });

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
      RETURNING id, (xmax = 0) AS created
    `);
    if (rows.length === 0) throw new Error(`upsertFile returned no rows for ${spec.storage_path}`);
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

/**
 * The storage paths of a source's backend-lane rows: read before a source delete, whose cascade takes the rows. A
 * backend-lane row's metadata names a storage backend (stamped since #4910). A git-lane row (`upload-raw`'s small-file
 * lane), an image import and an unstamped legacy row name a file in a checkout, and the backend object under that key
 * can be the file's copy from `gbrain files mirror`, so it is not theirs.
 */
export async function readSourceBackendObjects(exec: RawQuery, sourceId: string): Promise<string[]> {
  const rows = await exec.executeRaw<{ storage_path: string }>(
    `SELECT storage_path FROM files WHERE source_id = $1
       AND jsonb_typeof(metadata) = 'object' AND COALESCE(metadata->>'storage', 'git') <> 'git'
     ORDER BY storage_path`, [sourceId]);
  return rows.map(row => row.storage_path);
}

/** The paths of `paths` that a files row of any source still names. */
export async function readNamedStoragePaths(exec: RawQuery, paths: readonly string[]): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const rows = await exec.executeRaw<{ storage_path: string }>(
    'SELECT storage_path FROM files WHERE storage_path = ANY($1::text[])', [[...paths]]);
  return new Set(rows.map(row => row.storage_path));
}
