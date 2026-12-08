import type { EngineRawRead } from './cli-reads-ops.ts';
export async function listLiveSlugSourceIds(raw: EngineRawRead, slug: string): Promise<string[]> {
  const rows = await raw<{ source_id: string }>(
    'SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL ORDER BY source_id COLLATE "C"', [slug]);
  return rows.map(r => r.source_id);
}
