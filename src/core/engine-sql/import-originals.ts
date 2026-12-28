/**
 * The note texts a source's imports read (`gbrain repair import-originals`, #13398). The write journal keeps each import's
 * intent, the file's text and the hash of its bytes, until receipt compaction. Both reads name the source's incarnation: a
 * source that was removed leaves its requests behind, and another folder can be registered under its id.
 */
import type { RawQuery } from './executor.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/** The file's path inside the source folder; an older import intent has only `sourcePath`. */
const PATH = trustedSql(`COALESCE(intent->>'path', intent->>'sourcePath')`);
/** The hash of the bytes that were read: an import records it as `inputHash`, a sync of a Git checkout as `rawHash`. */
const HASH = trustedSql(`CASE intent->>'kind' WHEN 'managed_file_import' THEN intent->>'inputHash' ELSE intent->>'rawHash' END`);
/** Imports, and what a sync read from an uncommitted file. A committed file's earlier text is in its Git history. */
const READ_A_NOTE = trustedSql(`(intent->>'kind'='managed_file_import' OR intent->>'kind'='managed_sync_import' AND intent->>'working'='true')`);

/** One distinct text an import read from a note, by the hash of the file's bytes; `at` is when it was first read, in UTC. */
export interface ImportedNoteText { id: string; path: string; hash: string; at: string }

/** A source, which registration of its id is meant, and its folders on this host: the one its writer is bound to, and the configured one. */
export interface SourceRef { id: string; incarnation: string; bound_root: string | null; relative_path: string | null; local_path: string | null }

/** Every source, archived ones too, as host `hostId` sees it; null when this machine has no host identity yet. */
export const listSourceRefs = (exec: RawQuery, hostId: string | null): Promise<SourceRef[]> => exec.executeRaw<SourceRef>(
  `SELECT s.id, s.incarnation::text AS incarnation, h.local_path AS bound_root, b.relative_path, s.local_path FROM sources s
    LEFT JOIN persistence_source_bindings b ON b.source_id=s.id AND b.source_incarnation=s.incarnation
    LEFT JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$1::uuid ORDER BY s.id`, [hostId]);

/** Every distinct text `source`'s Markdown imports read and the journal still holds, by path and then oldest first. */
export async function listImportedNoteTexts(exec: RawQuery, source: SourceRef): Promise<ImportedNoteText[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT id, path, hash, at FROM (SELECT DISTINCT ON (${PATH}, ${HASH})
      id::text AS id, sequence, ${PATH} AS path, ${HASH} AS hash, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
      FROM persistence_requests WHERE source_id=${source.id} AND source_incarnation=${source.incarnation}::uuid AND ${READ_A_NOTE} AND jsonb_typeof(intent->'content')='string'
        AND ${PATH} ~* '\\.mdx?$' AND ${HASH} IS NOT NULL
      ORDER BY ${PATH}, ${HASH}, sequence) texts ORDER BY path, sequence`);
  return exec.executeRaw<ImportedNoteText>(text, params);
}

/** The text request `id` read, or null once it was compacted. */
export async function readImportedNoteText(exec: RawQuery, source: SourceRef, id: string): Promise<string | null> {
  const [row] = await exec.executeRaw<{ content: string | null }>(`SELECT intent->>'content' AS content FROM persistence_requests WHERE id=$1::uuid AND source_id=$2 AND source_incarnation=$3::uuid`, [id, source.id, source.incarnation]);
  return row?.content ?? null;
}
