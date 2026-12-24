/**
 * Facts that stand beside another because a guess, or a save that names no origin, may not end what the user said
 * (trust/tier.ts saveKeepsFact). A pending `supersede_fact` proposal links each pair; what the user says next settles it.
 */
import type { BrainEngine } from '../engine.ts';
import { pendingTrustProposalsFor, transitionTrustProposal } from '../trust/proposals.ts';
import { supersessionGuarded } from '../trust/supersede-handlers.ts';
import type { TrustTier } from '../trust/tier.ts';

export interface DisagreeingFact { id: number; row_num: number | null; valid_from: Date | string | null; valid_until: Date | string | null }

/**
 * The active facts that disagree with fact `id`, directly or through one another, on the same page, entity and
 * visibility: two guesses that each stand beside one note are alternatives too. One more trusted than the writer is left out.
 */
export async function disagreeingFacts(engine: BrainEngine, q: { sourceId: string; id: number; slug: string; entity: string | null; visibility: string; writerTier: TrustTier; lock: boolean }): Promise<DisagreeingFact[]> {
  const found = new Map<number, DisagreeingFact>();
  for (let next = [q.id]; next.length;) {
    const rows = await engine.executeRaw<DisagreeingFact & { trust_tier: string }>(
      `SELECT f.id, f.row_num, f.valid_from, f.valid_until, f.trust_tier FROM facts f
        WHERE f.source_id = $1 AND NOT (f.id = ANY($2::bigint[])) AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
          AND f.entity_slug IS NOT DISTINCT FROM $3 AND f.visibility = $4 AND (f.source_markdown_slug IS NULL OR f.source_markdown_slug = $5)
          AND EXISTS (SELECT 1 FROM trust_proposals tp WHERE tp.status = 'pending' AND tp.action = 'supersede_fact' AND tp.target_table = 'facts' AND tp.related_table = 'facts'
            AND tp.before_state->>'guard' IN ('conflict_slot', 'remember.replaces', 'derived_fact', 'fence_projection') AND tp.before_state->'visibility' IS NULL
            AND ((tp.target_id = ANY($6::bigint[]) AND tp.related_id = f.id) OR (tp.related_id = ANY($6::bigint[]) AND tp.target_id = f.id)))
        ORDER BY f.id${q.lock ? ' FOR UPDATE' : ''}`, [q.sourceId, [q.id, ...found.keys()], q.entity, q.visibility, q.slug, next]);
    const added = rows.filter(r => !supersessionGuarded(q.writerTier, r.trust_tier)).map(r => ({ id: Number(r.id), row_num: r.row_num === null ? null : Number(r.row_num), valid_from: r.valid_from, valid_until: r.valid_until }));
    for (const fact of added) found.set(fact.id, fact);
    next = added.map(f => f.id);
  }
  return [...found.values()].sort((a, b) => a.id - b.id);
}

/** Closes the open proposals to end fact `id` or keep it beside another, once it has ended. */
export async function closeDisagreements(tx: BrainEngine, id: number): Promise<void> {
  for (const p of await pendingTrustProposalsFor(tx, 'facts', id)) if (p.action === 'supersede_fact') await transitionTrustProposal(tx, p.id, 'pending', 'superseded');
}
