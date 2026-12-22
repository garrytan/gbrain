/**
 * The note texts a source's imports read (`gbrain repair import-originals`, #13398). The write journal keeps each import's
 * intent, the file's text and the hash of its bytes, until receipt compaction. Reads persistence_requests only.
 */
import type { SqlExecutor } from './executor.ts';

/** One distinct text an import read from a note, by the hash of the file's bytes; `at` is when it was first read, in UTC. */
export interface ImportedNoteText { id: string; path: string; hash: string; at: string }

/** Every distinct text `sourceId`'s Markdown imports read and the journal still holds, by path and then oldest first. */
export async function listImportedNoteTexts(exec: SqlExecutor, sourceId: string): Promise<ImportedNoteText[]> {
  return exec.executeRaw<ImportedNoteText>(`SELECT id, path, hash, at FROM (SELECT DISTINCT ON (intent->>'sourcePath', intent->>'inputHash')
      id::text AS id, sequence, intent->>'sourcePath' AS path, intent->>'inputHash' AS hash, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
      FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='managed_file_import' AND jsonb_typeof(intent->'content')='string'
        AND intent->>'sourcePath' ~* '\\.mdx?$' AND intent->>'inputHash' IS NOT NULL
      ORDER BY intent->>'sourcePath', intent->>'inputHash', sequence) texts ORDER BY path, sequence`, [sourceId]);
}

/** The text request `id` read, or null once it was compacted. */
export async function readImportedNoteText(exec: SqlExecutor, id: string): Promise<string | null> {
  const [row] = await exec.executeRaw<{ content: string | null }>(`SELECT intent->>'content' AS content FROM persistence_requests WHERE id=$1::uuid`, [id]);
  return row?.content ?? null;
}
