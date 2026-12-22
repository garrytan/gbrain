/**
 * The note texts a source's imports read (`gbrain repair import-originals`, #13398). The write journal keeps each import's
 * intent, the file's text and the hash of its bytes, until receipt compaction. Both reads name the source's incarnation: a
 * source that was removed leaves its requests behind, and another folder can be registered under its id.
 */
import type { RawQuery } from './executor.ts';

/** The file's path inside the source folder; an older intent has only `sourcePath`. */
const PATH = `COALESCE(intent->>'path', intent->>'sourcePath')`;

/** One distinct text an import read from a note, by the hash of the file's bytes; `at` is when it was first read, in UTC. */
export interface ImportedNoteText { id: string; path: string; hash: string; at: string }

/** The source and which registration of its id is meant, read together with the folder it names. */
export interface SourceRef { id: string; incarnation: string; local_path: string | null }

export const listSourceRefs = (exec: RawQuery): Promise<SourceRef[]> => exec.executeRaw<SourceRef>('SELECT id, incarnation::text AS incarnation, local_path FROM sources ORDER BY id');

/** Every distinct text `source`'s Markdown imports read and the journal still holds, by path and then oldest first. */
export async function listImportedNoteTexts(exec: RawQuery, source: SourceRef): Promise<ImportedNoteText[]> {
  return exec.executeRaw<ImportedNoteText>(`SELECT id, path, hash, at FROM (SELECT DISTINCT ON (${PATH}, intent->>'inputHash')
      id::text AS id, sequence, ${PATH} AS path, intent->>'inputHash' AS hash, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
      FROM persistence_requests WHERE source_id=$1 AND source_incarnation=$2::uuid AND intent->>'kind'='managed_file_import' AND jsonb_typeof(intent->'content')='string'
        AND ${PATH} ~* '\\.mdx?$' AND intent->>'inputHash' IS NOT NULL
      ORDER BY ${PATH}, intent->>'inputHash', sequence) texts ORDER BY path, sequence`, [source.id, source.incarnation]);
}

/** The text request `id` read, or null once it was compacted. */
export async function readImportedNoteText(exec: RawQuery, source: SourceRef, id: string): Promise<string | null> {
  const [row] = await exec.executeRaw<{ content: string | null }>(`SELECT intent->>'content' AS content FROM persistence_requests WHERE id=$1::uuid AND source_id=$2 AND source_incarnation=$3::uuid`, [id, source.id, source.incarnation]);
  return row?.content ?? null;
}
