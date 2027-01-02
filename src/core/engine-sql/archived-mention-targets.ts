/**
 * A page's `link_source='mentions'` links into sources outside `active`, the set `extract links --by-mention --rebuild`
 * read names from. The rebuild keeps them: its scan cannot find them again, and an archived source can be restored (#11441).
 * The run's own set, not the source's current state, decides: a source restored mid-run is still one it read no names from.
 */
import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

export interface ArchivedMentionTarget { to_slug: string; to_source_id: string; link_type: string; context: string; origin_field: string | null; typed_ner: boolean }

export async function archivedMentionTargets(exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string, active: readonly string[]): Promise<ArchivedMentionTarget[]> {
  const q = renderFragment(sqlFragment`
    SELECT t.slug AS to_slug, t.source_id AS to_source_id, l.link_type, COALESCE(l.context, '') AS context, l.origin_field,
           COALESCE(l.link_kind, '') = 'typed_ner' AS typed_ner
      FROM pages f
      JOIN links l ON l.from_page_id = f.id AND l.link_source = 'mentions'
      JOIN pages t ON t.id = l.to_page_id AND t.source_id <> ALL(${active}::text[])
     WHERE f.source_id = ${sourceId} AND f.slug = ${slug}`);
  return exec.executeRaw<ArchivedMentionTarget>(q.text, q.params);
}
