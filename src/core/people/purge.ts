/**
 * #9906: the people stores a purge sweeps, in the purge's own transaction (fact purge, every page hard delete through
 * scrubPurgedSlugStores, and restore replay). Both tables carry names or point at rows that hold them:
 * - a promote receipt whose plan names a purged fact (moved or listed not movable), a purged conversation page or a
 *   purged target is invalidated: its plan is cleared to '{}', its target slug (a person's name in create mode) replaced
 *   by `~purged/<receipt id>` and its state set to `invalidated`, so undo refuses and a pending promote releases its claim;
 * - a candidate label computed from a purged fact, from a fact on a purged page, or from a fact that no longer exists is
 *   deleted.
 * A reject or hold verdict names only `~people/<candidate id>`, so it stays as a name-free tombstone.
 * Withdrawal drops the labels of the facts it expires (dropWithdrawnLabels): the evidence they were computed from changed.
 */
import type { BrainEngine } from '../engine.ts';
import { isRustEngineKind } from '../sql-engine-kind.ts';

export interface PeopleSweep { people_promotion_receipts: number; people_candidate_labels: number }

/**
 * A Rust brain has no people stores: they are written only through raw SQL, which the Rust engine refuses, so there is
 * nothing to sweep and the purge goes on.
 */
export async function sweepPeopleStores(tx: Pick<BrainEngine, 'executeRaw'> & { kind?: BrainEngine['kind'] }, sourceId: string, scope: { factIds?: readonly number[]; slugs?: readonly string[] }): Promise<PeopleSweep> {
  if (isRustEngineKind(tx.kind)) return { people_promotion_receipts: 0, people_candidate_labels: 0 };
  const [present] = await tx.executeRaw<{ receipts: boolean; labels: boolean }>(`SELECT to_regclass('people_promotion_receipts') IS NOT NULL AS receipts,
    to_regclass('people_candidate_labels') IS NOT NULL AS labels`);
  const ids = [...scope.factIds ?? []], slugs = [...scope.slugs ?? []];
  const receipts = present?.receipts ? (await tx.executeRaw(`UPDATE people_promotion_receipts r SET plan = '{}'::jsonb, target_slug = '~purged/' || r.id, state = 'invalidated',
      invalidated_reason = 'purged', updated_at = now()
    WHERE r.source_id = $1 AND r.state <> 'invalidated' AND (r.target_slug = ANY($3::text[])
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.plan->'moves', '[]'::jsonb)) m
        WHERE (m->>'id')::bigint = ANY($2::bigint[]) OR m->>'page' = ANY($3::text[])
          OR NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = r.source_id AND f.id = (m->>'id')::bigint))
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.plan->'ineligible', '[]'::jsonb)) i WHERE (i->>'id')::bigint = ANY($2::bigint[])))
    RETURNING 1`, [sourceId, ids, slugs])).length : 0;
  const labels = present?.labels ? (await tx.executeRaw(`DELETE FROM people_candidate_labels l WHERE l.source_id = $1 AND (l.fact_ids && $2::bigint[]
      OR EXISTS (SELECT 1 FROM unnest(l.fact_ids) AS x(id) WHERE NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = l.source_id AND f.id = x.id))
      OR EXISTS (SELECT 1 FROM facts f WHERE f.source_id = l.source_id AND f.id = ANY(l.fact_ids)
        AND (f.source_markdown_slug = ANY($3::text[]) OR f.entity_slug = ANY($3::text[]))))
    RETURNING 1`, [sourceId, ids, slugs])).length : 0;
  return { people_promotion_receipts: receipts, people_candidate_labels: labels };
}

/** In a withdrawal's transaction: the labels computed from the facts it expired. */
export async function dropWithdrawnLabels(tx: Pick<BrainEngine, 'executeRaw'> & { kind?: BrainEngine['kind'] }, sourceId: string, factIds: readonly number[]): Promise<number> {
  if (!factIds.length || isRustEngineKind(tx.kind)) return 0;
  const [present] = await tx.executeRaw<{ labels: boolean }>(`SELECT to_regclass('people_candidate_labels') IS NOT NULL AS labels`);
  if (!present?.labels) return 0;
  return (await tx.executeRaw('DELETE FROM people_candidate_labels WHERE source_id = $1 AND fact_ids && $2::bigint[] RETURNING 1', [sourceId, [...factIds]])).length;
}
