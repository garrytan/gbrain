/** The pages a change of one source's `owner_only` can open or close (commands/sources-owner-only.ts). */
import type { BrainEngine } from '../engine.ts';

export interface FollowingPage { id: number; source_id: string; slug: string; owner_only: boolean }

/**
 * The live pages of the source and the live pages elsewhere derived from a row of it, with whether each reads as
 * owner-only now: the walk gbrain_owner_only_lineage does upward (recorded inputs at any depth, and the synthesized
 * concepts and questions that name an input page), downward.
 */
export async function pagesFollowingSource(exec: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<FollowingPage[]> {
  return exec.executeRaw<FollowingPage>(
    `WITH RECURSIVE held AS MATERIALIZED (SELECT id FROM pages WHERE source_id = $1),
      seed(t, id) AS (
        SELECT 'pages', h.id::text FROM held h
        UNION ALL SELECT 'facts', f.id::text FROM facts f WHERE f.source_id = $1
        UNION ALL SELECT 'takes', tk.id::text FROM takes tk JOIN held h ON h.id = tk.page_id
        UNION ALL SELECT 'timeline_entries', te.id::text FROM timeline_entries te JOIN held h ON h.id = te.page_id),
      down(t, id) AS (
        SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN seed s ON d.input_table = s.t AND d.input_id = s.id
        UNION SELECT d.derived_table, d.derived_id FROM derivation_inputs d JOIN down ON d.input_table = down.t AND d.input_id = down.id),
      reached(id) AS (
        SELECT id::text FROM held UNION SELECT id FROM down WHERE t = 'pages'
        UNION SELECT p.id::text FROM links l JOIN held h ON h.id = l.to_page_id JOIN pages p ON p.id = l.from_page_id
          WHERE p.type IN ('concept', 'question') AND l.link_source = 'concept-provenance' AND l.link_type = 'synthesized_from')
    SELECT p.id, p.source_id, p.slug, gbrain_owner_only_lineage('pages', p.id) AS owner_only
      FROM pages p JOIN reached r ON r.id = p.id::text WHERE p.deleted_at IS NULL
      ORDER BY (p.source_id = $1) DESC, p.source_id COLLATE "C", p.slug COLLATE "C"`, [sourceId]);
}
