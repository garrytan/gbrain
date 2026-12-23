/** The reads of doctor `unify_types_restricted_links` (src/commands/doctor/checks/unify-types-restricted-links.ts). */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { privacyPartSql } from '../search/private-visibility.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export interface SavedLinkRow { source_id: string; from_slug: string; to_slug: string; link_type: string; shared: boolean }

/** Database-only manual links of `types` within one source, between two live pages that are not private themselves, in id order; up to `limit`. `shared`: the text of a page makes the same link, and removing one removes both. */
export function listSavedLinksOfTypes(raw: EngineRawRead, types: readonly string[], sourceIds: readonly string[] | null, limit: number): Promise<SavedLinkRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT f.source_id, f.slug AS from_slug, t.slug AS to_slug, l.link_type,
         EXISTS (SELECT 1 FROM links o WHERE o.from_page_id = l.from_page_id AND o.to_page_id = l.to_page_id AND o.link_type = l.link_type AND o.link_source = 'manual' AND o.origin_page_id IS NOT NULL) AS shared
       FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id AND t.source_id = f.source_id
      WHERE l.link_source = 'manual' AND l.origin_page_id IS NULL AND l.link_type = ANY(${types}::text[]) AND (${sourceIds}::text[] IS NULL OR f.source_id = ANY(${sourceIds}::text[]))
        AND f.deleted_at IS NULL AND t.deleted_at IS NULL AND ${trustedSql(privacyPartSql('f'))} AND ${trustedSql(privacyPartSql('t'))}
      ORDER BY l.id LIMIT ${limit}`);
  return raw<SavedLinkRow>(text, params);
}

/** Those of `slugs` that a live page of the source has. */
export async function liveSlugsAmong(raw: EngineRawRead, sourceId: string, slugs: readonly string[]): Promise<Set<string>> {
  const rows = await raw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])', [sourceId, slugs]);
  return new Set(rows.map(row => row.slug));
}

/** The ids of the sources that are not archived. */
export async function unarchivedSourceIds(raw: EngineRawRead): Promise<string[]> {
  return (await raw<{ id: string }>('SELECT id FROM sources WHERE archived IS NOT TRUE ORDER BY id')).map(row => row.id);
}
