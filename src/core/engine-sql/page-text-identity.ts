/** #13778: what `contentHash` needs beside a file's own text to compare it with a stored page, without reading the page's body. */
import type { BrainEngine } from '../engine.ts';

/** `code_file`: the file a code page names, also one from before gbrain recorded `source_path` for code. */
export interface PageTextIdentity { type: string; content_hash: string | null; code_file: string | null }

export async function readPageTextIdentity(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slugs: readonly string[]): Promise<Map<string, PageTextIdentity>> {
  const rows = await engine.executeRaw<PageTextIdentity & { slug: string }>(
    "SELECT slug, type, content_hash, CASE WHEN type = 'code' THEN frontmatter->>'file' END AS code_file FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[]) ORDER BY slug", [sourceId, [...slugs]]);
  return new Map(rows.map(row => [row.slug, { type: row.type, content_hash: row.content_hash, code_file: row.code_file }]));
}
