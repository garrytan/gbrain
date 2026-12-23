/**
 * #13388: which pages only repeat their file: a code file's or an image's page that nothing was saved on. Deleting one loses
 * nothing, and code often can't take another name, so sync doesn't hold a file to keep such a page.
 */
import type { BrainEngine } from '../engine.ts';
import { isCodeFilePath, isImageFilePath } from '../sync.ts';

export async function pagesOnlyFromFile(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, pages: ReadonlyArray<{ id: number; sourcePath: string }>): Promise<Set<number>> {
  const ids = [...new Set(pages.filter(page => isCodeFilePath(page.sourcePath) || isImageFilePath(page.sourcePath)).map(page => page.id))];
  if (!ids.length) return new Set();
  const rows = await engine.executeRaw<{ id: number | string }>(`SELECT p.id FROM pages p WHERE p.source_id=$1 AND p.id=ANY($2::bigint[]) AND NOT (
      EXISTS (SELECT 1 FROM takes t WHERE t.page_id=p.id) OR EXISTS (SELECT 1 FROM raw_data r WHERE r.page_id=p.id)
      OR EXISTS (SELECT 1 FROM timeline_entries e WHERE e.page_id=p.id) OR EXISTS (SELECT 1 FROM entity_identities i WHERE i.page_id=p.id)
      OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id=p.source_id AND (f.source_markdown_slug=p.slug OR f.entity_slug=p.slug))
      OR EXISTS (SELECT 1 FROM links l WHERE l.link_source='manual' AND (l.from_page_id=p.id OR l.to_page_id=p.id OR l.origin_page_id=p.id))
      OR EXISTS (SELECT 1 FROM tags g WHERE g.page_id=p.id AND g.tag NOT IN ('code', COALESCE(p.frontmatter->>'language', ''))))`, [sourceId, ids]);
  return new Set(rows.map(row => Number(row.id)));
}
