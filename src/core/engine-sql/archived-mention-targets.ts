/**
 * A page's `link_source='mentions'` links into archived sources, which `extract links --by-mention --rebuild` keeps: the
 * source can be restored, and the scan that rebuilds the page's other mention links reads no names from it (#11441).
 */
import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

export interface ArchivedMentionTarget { to_slug: string; to_source_id: string; link_type: string; context: string; typed_ner: boolean }

export async function archivedMentionTargets(exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<ArchivedMentionTarget[]> {
  const q = renderFragment(sqlFragment`
    SELECT t.slug AS to_slug, t.source_id AS to_source_id, l.link_type, COALESCE(l.context, '') AS context,
           COALESCE(l.link_kind, '') = 'typed_ner' AS typed_ner
      FROM pages f
      JOIN links l ON l.from_page_id = f.id AND l.link_source = 'mentions'
      JOIN pages t ON t.id = l.to_page_id
      JOIN sources s ON s.id = t.source_id AND s.archived
     WHERE f.source_id = ${sourceId} AND f.slug = ${slug}`);
  return exec.executeRaw<ArchivedMentionTarget>(q.text, q.params);
}
