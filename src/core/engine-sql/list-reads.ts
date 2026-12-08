import type { PageReadPolicy } from '../types.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { bindParam } from '../sql-binds.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
export async function listLiveSlugSourceIds(raw: EngineRawRead, slug: string): Promise<string[]> {
  const rows = await raw<{ source_id: string }>(
    'SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL ORDER BY source_id COLLATE "C"', [slug]);
  return rows.map(r => r.source_id);
}

export interface PageSourceIdRow { id: number; source_id: string }

export async function resolveChainAnchorRows(raw: EngineRawRead, slug: string, policy: PageReadPolicy): Promise<PageSourceIdRow[]> {
  const params: unknown[] = [];
  const slugBind = bindParam(params, slug);
  const filter = pageReadFilter('p', policy, params, true);
  return raw<PageSourceIdRow>(
    `SELECT p.id, p.source_id FROM pages p WHERE p.slug = ${slugBind} AND ${filter} ORDER BY p.source_id COLLATE "C"`, params);
}
