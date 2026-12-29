/**
 * Two stored facts that say the same become one (page-state/page-facts.ts when two pages become one, facts/ontology-rekey.ts
 * when a fact gets a new entity). What refers to the one that goes refers to the one that stays, and that one takes over
 * what only the other one had: its owner-only mark, that it became a take, and what replaced it.
 */
import type { BrainEngine } from '../engine.ts';
import { aboutItem, copyOwnerOnlyMarks, moveRows, presentTables } from './page-move.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
export interface FactFold { drop: number; keep: number }

/** Pending or decided questions about two facts. One about the two that became one is answered by that; another question about the pair that remains counts once, a decided one before an open one. */
async function foldDecideProposals(tx: Raw, folds: readonly FactFold[]): Promise<void> {
  const keepOf = new Map(folds.map(fold => [fold.drop, fold.keep]));
  const rows = await tx.executeRaw<{ id: string; a: string; b: string; status: string }>(`SELECT id, new_fact_id AS a, old_fact_id AS b, status FROM decide_proposals
    WHERE new_fact_id = ANY($1::bigint[]) OR old_fact_id = ANY($1::bigint[]) ORDER BY (status = 'pending'), id`, [folds.map(fold => fold.drop)]);
  for (const row of rows) {
    const a = keepOf.get(Number(row.a)) ?? Number(row.a), b = keepOf.get(Number(row.b)) ?? Number(row.b), open = row.status === 'pending';
    if (a === b) {
      if (open) await tx.executeRaw('DELETE FROM decide_proposals WHERE id = $1::bigint', [Number(row.id)]);
      continue;
    }
    const same = `source_id = (SELECT source_id FROM decide_proposals WHERE id = $1::bigint) AND id <> $1::bigint AND LEAST(new_fact_id, old_fact_id) = LEAST($2::bigint, $3::bigint) AND GREATEST(new_fact_id, old_fact_id) = GREATEST($2::bigint, $3::bigint)`;
    if (!open) await tx.executeRaw(`DELETE FROM decide_proposals WHERE ${same} AND status = 'pending'`, [Number(row.id), a, b]);
    const moved = await tx.executeRaw(`UPDATE decide_proposals SET new_fact_id = $2::bigint, old_fact_id = $3::bigint WHERE id = $1::bigint AND NOT EXISTS (SELECT 1 FROM decide_proposals WHERE ${same}) RETURNING id`, [Number(row.id), a, b]);
    if (!moved.length && open) await tx.executeRaw('DELETE FROM decide_proposals WHERE id = $1::bigint', [Number(row.id)]);
  }
}

/** Deletes each `drop` after everything that names it names its `keep`. Runs in the caller's transaction. */
export async function foldFacts(tx: Raw, folds: readonly FactFold[]): Promise<void> {
  if (!folds.length) return;
  const pairs = [folds.map(fold => fold.drop), folds.map(fold => fold.keep)], drops = pairs[0]!;
  const about = aboutItem('facts', 'fact');
  const present = await presentTables(tx, [...about.map(move => move.table), 'owner_only_marks', 'open_loops', 'decide_sweep_deferred', 'fact_relink_attempts', 'people_candidate_labels', 'people_promotion_receipts', 'decide_proposals']);
  const each = 'unnest($1::bigint[], $2::bigint[]) AS x(id, keep)';
  await tx.executeRaw(`UPDATE facts f SET superseded_by = NULLIF(x.keep, f.id) FROM ${each} WHERE f.superseded_by = x.id`, pairs);
  await tx.executeRaw(`UPDATE facts f SET consolidated_at = COALESCE(f.consolidated_at, d.consolidated_at), consolidated_into = COALESCE(f.consolidated_into, d.consolidated_into),
      superseded_by = COALESCE(f.superseded_by, NULLIF(d.superseded_by, f.id))
    FROM ${each} JOIN facts d ON d.id = x.id WHERE f.id = x.keep AND ((f.consolidated_at IS NULL AND d.consolidated_at IS NOT NULL) OR (f.consolidated_into IS NULL AND d.consolidated_into IS NOT NULL)
      OR (f.superseded_by IS NULL AND d.superseded_by IS NOT NULL AND d.superseded_by <> f.id AND f.expired_at IS NOT NULL))`, pairs);
  for (const move of about) {
    if (!present.has(move.table)) continue;
    const [column] = move.refs, text = move.value !== undefined;
    const named = await tx.executeRaw<{ id: string }>(`SELECT DISTINCT r.${column} AS id FROM ${move.table} r WHERE r.${column} = ANY($1::${text ? 'text' : 'bigint'}[])${move.where ? ` AND (${move.where})` : ''}`, [text ? drops.map(String) : drops]);
    const ids = new Set(named.map(row => Number(row.id)));
    for (const fold of folds) if (ids.has(fold.drop)) await moveRows(tx, move, fold.drop, fold.keep);
  }
  if (present.has('open_loops')) await tx.executeRaw(`UPDATE open_loops l SET fact_id = x.keep FROM ${each} WHERE l.fact_id = x.id`, pairs);
  if (present.has('decide_sweep_deferred')) {
    await tx.executeRaw(`INSERT INTO decide_sweep_deferred (source_id, fact_id, slot, reason, attempts, next_attempt_at, created_at) SELECT DISTINCT ON (s.slot, s.source_id, x.keep) s.source_id, x.keep, s.slot, s.reason, s.attempts, s.next_attempt_at, s.created_at
      FROM ${each} JOIN decide_sweep_deferred s ON s.fact_id = x.id ORDER BY s.slot, s.source_id, x.keep, s.created_at ON CONFLICT DO NOTHING`, pairs);
    await tx.executeRaw('DELETE FROM decide_sweep_deferred WHERE fact_id = ANY($1::bigint[])', [drops]);
  }
  if (present.has('fact_relink_attempts')) {
    await tx.executeRaw(`INSERT INTO fact_relink_attempts AS k (source_id, fact_id, outcome, reason, tier, model, target_slug, run_id, attempted_at)
      SELECT DISTINCT ON (r.source_id, x.keep) r.source_id, x.keep, r.outcome, r.reason, r.tier, r.model, r.target_slug, r.run_id, r.attempted_at FROM ${each} JOIN fact_relink_attempts r ON r.fact_id = x.id
       ORDER BY r.source_id, x.keep, r.attempted_at DESC
      ON CONFLICT (source_id, fact_id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, tier = EXCLUDED.tier, model = EXCLUDED.model, target_slug = EXCLUDED.target_slug,
        run_id = EXCLUDED.run_id, attempted_at = EXCLUDED.attempted_at WHERE EXCLUDED.attempted_at > k.attempted_at`, pairs);
    await tx.executeRaw('DELETE FROM fact_relink_attempts WHERE fact_id = ANY($1::bigint[])', [drops]);
  }
  if (present.has('people_candidate_labels')) {
    await tx.executeRaw(`UPDATE people_candidate_labels l SET fact_ids = ARRAY(SELECT i.id FROM (SELECT COALESCE(x.keep, v.id) AS id, min(v.n) AS n FROM unnest(l.fact_ids) WITH ORDINALITY AS v(id, n) LEFT JOIN ${each} ON x.id = v.id GROUP BY 1) i ORDER BY i.n)
      WHERE l.fact_ids && $1::bigint[]`, pairs);
  }
  if (present.has('people_promotion_receipts')) {
    await tx.executeRaw(`UPDATE people_promotion_receipts r SET plan = r.plan || jsonb_build_object('moves', (SELECT jsonb_agg(CASE WHEN x.id IS NULL THEN v.m ELSE v.m || jsonb_build_object('id', x.keep) END ORDER BY v.n)
        FROM jsonb_array_elements(r.plan->'moves') WITH ORDINALITY AS v(m, n) LEFT JOIN ${each} ON x.id::text = v.m->>'id'))
      WHERE jsonb_typeof(r.plan->'moves') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.plan->'moves') m WHERE m->>'id' = ANY($3::text[]))`, [...pairs, drops.map(String)]);
  }
  if (present.has('decide_proposals')) await foldDecideProposals(tx, folds);
  if (present.has('owner_only_marks')) await copyOwnerOnlyMarks(tx, 'facts', folds.map(fold => [fold.drop, fold.keep] as const));
  await tx.executeRaw('DELETE FROM facts WHERE id = ANY($1::bigint[])', [drops]);
}
