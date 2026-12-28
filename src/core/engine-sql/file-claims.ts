/**
 * The recorded-origin census reads (persistence/file-claims.ts `findLiveFileClaimants`): the source's page-id ceiling
 * and one page of the pages that name a file by its file name. One SQL implementation for both engines; the statement
 * text is what file-claims.ts sent through `executeRaw`, unchanged (test/persistence-reconcile.test.ts runs its plan on
 * Postgres). The decision (realpath, containment, an absent target) stays in the caller.
 */
import type { LegacyUnscopedRead } from './brands.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

export interface FileClaimCandidatesWindow {
  sourceId: string; pageId: number; afterId: number; maxId: number;
  /** The target file's name. */
  fileName: string;
  /** Names a `file:` URI may end with. */
  uriNames: string[];
}
/**
 * The paged census statement. The path index normalizes backslashes, so on POSIX the indexed name is the file name
 * after its last backslash and the slash-only basename is rechecked against the file name; on Windows both separators
 * are path separators and the indexed name is the whole check. Fragments number every bind once, including each branch
 * that is false on the current platform (#6659: an unreferenced untyped bind fails with 42P18).
 */
function fileClaimCandidatesFragment(window: FileClaimCandidatesWindow, platform: NodeJS.Platform): SqlFragment {
  const { sourceId, pageId, afterId, maxId, fileName, uriNames } = window;
  const indexedName = trustedSql("regexp_replace(replace(btrim(source_path), chr(92), '/'), '^.*/', '')");
  const pathMatch = platform === 'win32'
    ? sqlFragment`source_path IS NOT NULL AND ${indexedName}=${fileName}`
    : sqlFragment`source_path IS NOT NULL AND ${indexedName}=${fileName.replace(/^.*\\/s, '')} AND regexp_replace(btrim(source_path),'^.*/','')=${fileName}`;
  const uriMatch = sqlFragment`source_uri LIKE 'file:%' AND regexp_replace(source_uri, '^.*/', '')=ANY(${uriNames}::text[])`;
  return sqlFragment`SELECT id,slug,source_path,source_uri FROM pages WHERE source_id=${sourceId} AND id<>${pageId} AND id>${afterId} AND id<=${maxId} AND deleted_at IS NULL AND (
    (${pathMatch}) OR (${uriMatch}))
    ORDER BY id LIMIT 100`;
}

/** The paged census query and its binds, exported so the Postgres plan test renders the exact statement. */
export function fileClaimCandidatesQuery(window: FileClaimCandidatesWindow, platform: NodeJS.Platform = process.platform): { sql: string; params: unknown[] } {
  const { text: sql, params } = renderFragment(fileClaimCandidatesFragment(window, platform));
  return { sql, params };
}

/** A census read: the window, and whether the host reads paths the Windows way (both separators). */
export interface FileClaimCandidatesRead extends FileClaimCandidatesWindow { win32: boolean }
/** One candidate: a live page of the source that names the file by name. */
export interface FileClaimCandidateRow { id: number; slug: string; source_path: string | null; source_uri: string | null }

/** The highest page id the source has ever kept (soft-deleted pages included), or 0 for a source with no page. */
export async function readSourceMaxPageId(exec: LegacyUnscopedRead, sourceId: string): Promise<number> {
  const [ceiling] = await exec.executeRaw<{ id: number | string | null }>('SELECT max(id) AS id FROM pages WHERE source_id=$1', [sourceId]);
  return Number(ceiling?.id ?? 0);
}

/** Up to 100 live pages of the source in the id window, other than the asking page, that name the file by name, in id order. */
export async function listFileClaimCandidates(exec: LegacyUnscopedRead, read: FileClaimCandidatesRead): Promise<FileClaimCandidateRow[]> {
  const { win32, ...window } = read;
  const { rows } = await exec.run<{ id: number | string; slug: string; source_path: string | null; source_uri: string | null }>(fileClaimCandidatesFragment(window, win32 ? 'win32' : 'linux'));
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path, source_uri: row.source_uri }));
}

export interface AbsentAliasClaimCandidatesRead {
  sourceId: string; pageId: number; afterId: number; maxId: number; normalizedFileName: string;
}

/** #11404: paged live-page candidates for absent overlong paths including case and Unicode NFC/NFD aliases (plus file: URI rows). */
export async function listAbsentAliasClaimCandidates(
  exec: Pick<LegacyUnscopedRead, 'executeRaw'>,
  read: AbsentAliasClaimCandidatesRead,
): Promise<FileClaimCandidateRow[]> {
  const { sourceId, pageId, afterId, maxId, normalizedFileName } = read;
  const rows = await exec.executeRaw<{ id: number | string; slug: string; source_path: string | null; source_uri: string | null }>(
    `SELECT id, slug, source_path, source_uri FROM pages
     WHERE source_id = $1 AND id <> $2 AND id > $3 AND id <= $4 AND deleted_at IS NULL
       AND (
         (source_path IS NOT NULL AND lower(normalize(regexp_replace(replace(btrim(source_path), chr(92), '/'), '^.*/', ''), NFC)) = $5)
         OR source_uri LIKE 'file:%'
       )
     ORDER BY id LIMIT 100`,
    [sourceId, pageId, afterId, maxId, normalizedFileName],
  );
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path, source_uri: row.source_uri }));
}
