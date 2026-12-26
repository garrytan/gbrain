/**
 * The pages a sync or connector run saved and still owes their facts (#13122, src/core/facts/owed.ts): one `op_checkpoints`
 * row per page, written in the transaction that stores the page. `run` is the run that saved it, `text` the hash of the
 * text it wanted read, `retire` the old facts an update withdraws: those up to the newest one when the text was stored.
 * Checkpoint GC keeps the rows while their source lives.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

export const FACTS_OWED_OP = 'facts-owed';

export interface OwedFactsRow { page_id: string; run: string; text: string; remote: boolean; slug: string | null; retire: OwedRetirement | null }

/** The old facts an update of the page withdraws: those up to the fact `upTo`. */
export interface OwedRetirement { reason: string; upTo: string }

export async function recordOwedFactsSql(raw: Raw, page: { sourceId: string; pageId: number; slug: string; run: string; text: string; remote: boolean; retire?: OwedRetirement }): Promise<void> {
  await raw.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
    SELECT $1, $3::text, jsonb_build_array(jsonb_build_object('source_id',s.id,'incarnation',s.incarnation::text,'slug',$4::text,'run',$5::text,'text',$6::text,'remote',$7::boolean,'retire',$8::text::jsonb))
      FROM sources s WHERE s.id=$2
    ON CONFLICT(op,fingerprint) DO UPDATE SET completed_keys=EXCLUDED.completed_keys,updated_at=now()`,
  [FACTS_OWED_OP, page.sourceId, String(page.pageId), page.slug, page.run, page.text, page.remote, page.retire ? JSON.stringify(page.retire) : null]);
}

export async function newestFactIdSql(raw: Raw): Promise<string> {
  return (await raw.executeRaw<{ id: string }>('SELECT COALESCE(max(id),0)::text AS id FROM facts'))[0]!.id;
}

/** The source's owed pages, oldest first, by their current slug; null when the page is gone. */
export async function listOwedFactsSql(raw: Raw, sourceId: string, limit: number): Promise<OwedFactsRow[]> {
  return raw.executeRaw<OwedFactsRow>(`SELECT c.fingerprint AS page_id, c.completed_keys->0->>'run' AS run, c.completed_keys->0->>'text' AS text,
      (c.completed_keys->0->>'remote')::boolean AS remote, p.slug, NULLIF(c.completed_keys->0->'retire', 'null'::jsonb) AS retire
    FROM op_checkpoints c JOIN sources s ON s.id=c.completed_keys->0->>'source_id' AND s.incarnation::text=c.completed_keys->0->>'incarnation'
    LEFT JOIN pages p ON p.id::text=c.fingerprint AND p.source_id=s.id AND p.deleted_at IS NULL
    WHERE c.op=$1 AND s.id=$2 ORDER BY c.updated_at, c.fingerprint LIMIT $3::integer`, [FACTS_OWED_OP, sourceId, limit]);
}

/** The update of `run` has settled the page's old facts: a later run only reads the page and withdraws nothing. */
export async function settleOwedRetirementSql(raw: Raw, run: string, slug: string): Promise<void> {
  await raw.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys,'{0,retire}','null'::jsonb)
    WHERE op=$1 AND completed_keys->0->>'run'=$2 AND completed_keys->0->>'slug'=$3`, [FACTS_OWED_OP, run, slug]);
}

/** Drops what `run` recorded: one page, the pages named by `slugs`, or all of them. Another run's record of the same page stays. Returns how many went. */
export async function clearOwedFactsSql(raw: Raw, run: string, only: { pageId?: string; slugs?: readonly string[] } = {}): Promise<number> {
  const rows = await raw.executeRaw(`DELETE FROM op_checkpoints WHERE op=$1 AND completed_keys->0->>'run'=$2
      AND ($3::text IS NULL OR fingerprint=$3::text) AND ($4::text IS NULL OR completed_keys->0->>'slug' IN (SELECT jsonb_array_elements_text($4::text::jsonb))) RETURNING 1`,
  [FACTS_OWED_OP, run, only.pageId ?? null, only.slugs ? JSON.stringify(only.slugs) : null]);
  return rows.length;
}
