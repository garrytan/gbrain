import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment } from './fragment.ts';

type Executor = Pick<BrainEngine, 'executeRaw'>;

export interface MailRead {
  slug: string;
  date: string;
  /** The newest revision any `loops_extract` job was queued for, and the newest one a job finished; null for none. */
  queued_rev: number | null;
  finished_rev: number | null;
}

/** A source's email pages since `sinceIso` that a model may read, each with what its extraction jobs say. */
export async function mailReads(engine: Executor, sourceId: string, sinceIso: string): Promise<MailRead[]> {
  const { text, params } = renderFragment(sqlFragment`
    SELECT p.slug, p.frontmatter->>'date' AS date, j.queued_rev, j.finished_rev
      FROM pages p LEFT JOIN (
        SELECT data->>'slug' AS slug, max((data->>'newestMs')::float8) AS queued_rev, max((data->>'newestMs')::float8) FILTER (WHERE status = 'completed') AS finished_rev
          FROM minion_jobs WHERE name = 'loops_extract' AND data->>'sourceId' = ${sourceId} AND jsonb_typeof(data->'newestMs') = 'number' GROUP BY 1) j ON j.slug = p.slug
     WHERE p.source_id = ${sourceId} AND p.type = 'email' AND p.deleted_at IS NULL AND p.frontmatter->>'date' >= ${sinceIso}
       AND COALESCE(p.frontmatter->>'extract_atoms', '') <> 'false' AND COALESCE(p.frontmatter->>'ingest_tier', '') NOT IN ('record', 'private')`);
  return engine.executeRaw<MailRead>(text, params);
}
