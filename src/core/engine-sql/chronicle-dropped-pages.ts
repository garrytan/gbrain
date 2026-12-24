import type { BrainEngine } from '../engine.ts';

export interface ChronicleDroppedPages { pages: number; /** The day the first of them last changed (YYYY-MM-DD), for a backfill's --since. */ since: string | null }

/**
 * #14088: pages an earlier release dropped from the chronicle queue in the last 30 days. Their saved content waited for
 * the phase, a tag, timeline entry or lint fix replaced it, and the phase found the new content without a decision.
 * Never repaired on their own: reading them is paid. A page queued by a backfill, or saved again, no longer counts.
 */
export async function readChronicleDroppedPages(engine: BrainEngine): Promise<ChronicleDroppedPages> {
  const [row] = await engine.executeRaw<{ pages: number; since: string | null }>(
    `SELECT count(*)::int AS pages, to_char(min(p.updated_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS since
       FROM chronicle_page_state c
       JOIN pages p ON p.id=c.page_id AND p.source_id=c.source_id AND p.content_hash=c.content_hash AND p.deleted_at IS NULL
       JOIN LATERAL (SELECT e.state, e.reason, e.trigger, e.request_id FROM chronicle_page_state e
         WHERE e.source_id=c.source_id AND e.page_id=c.page_id AND e.reason IS DISTINCT FROM 'no_write_decision'
         ORDER BY e.decided_at DESC, e.updated_at DESC LIMIT 1) saved ON true
      WHERE c.state='skipped' AND c.reason='no_write_decision' AND c.decided_at > now() - interval '30 days'
        AND saved.state='skipped' AND saved.reason='superseded' AND saved.trigger='auto' AND saved.request_id IS NOT NULL`);
  return { pages: Number(row?.pages ?? 0), since: row?.since ?? null };
}
