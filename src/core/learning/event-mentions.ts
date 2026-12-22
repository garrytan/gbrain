import type { BrainEngine } from '../engine.ts';
import type { FactReadRow } from '../facts/capture-dedup.ts';

/**
 * The other active mentions of these rows' dated events that `liveSql` (on alias `f`) lets the caller read. A mention
 * with no ledger item can still link two that have one (exact-dedup-guard.ts `splitEventOccurrences`), so the ledger
 * collapses with them present and never lists them.
 */
export async function otherEventMentions(engine: BrainEngine, rows: readonly FactReadRow[], liveSql: string): Promise<Array<FactReadRow & { dimension: string | null }>> {
  const events = rows.filter(r => r.kind === 'event' && r.valid_from != null);
  if (!events.length) return [];
  const found = await engine.executeRaw<FactReadRow & { id: number | string; dimension: string | null }>(`
    SELECT f.source_id, f.id, f.entity_slug, f.fact, f.kind, f.visibility, f.attributed_to, f.dimension, f.valid_from, f.valid_until, f.created_at, f.expired_at
      FROM facts f
     WHERE f.source_id = ANY($1::text[]) AND f.visibility = ANY($2::text[])
       AND gbrain_fact_fingerprint(f.fact) = ANY(ARRAY(SELECT gbrain_fact_fingerprint(t) FROM unnest($3::text[]) t))
       AND f.kind = 'event' AND f.valid_from IS NOT NULL AND f.id <> ALL($4::bigint[]) AND ${liveSql}`,
    [[...new Set(events.map(r => r.source_id))], [...new Set(events.map(r => r.visibility))], [...new Set(events.map(r => r.fact))], rows.map(r => r.id)]);
  return found.map(r => ({ ...r, id: Number(r.id) }));
}
