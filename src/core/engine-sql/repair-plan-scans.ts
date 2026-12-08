import type {LegacyUnscopedRead} from './brands.ts';
export interface OriginPathPageRow { id: number; slug: string; source_path: string; revision: string; title: string; head: string | null }

export async function listPagesByOriginPath(exec: LegacyUnscopedRead, sourceId: string): Promise<OriginPathPageRow[]> {
  const rows = await exec.executeRaw<OriginPathPageRow>(`SELECT id, slug, source_path, knowledge_revision::text AS revision, title, left(compiled_truth, 400) AS head
    FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND source_path IS NOT NULL ORDER BY slug COLLATE "C"`, [sourceId]);
  return rows.map(row => ({ id: Number(row.id), slug: row.slug, source_path: row.source_path, revision: row.revision, title: row.title, head: row.head ?? null }));
}
