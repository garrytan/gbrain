import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment } from './fragment.ts';
export interface FenceHoldRow {
  source_id: string;
  kind: string;
  owner_key: string;
  held_reason: string;
  held_context: Record<string, unknown> | null;
  created_at: string;
}

const EVERY_OWNER_SQL = `SELECT source_id, kind, owner_key, held_reason, held_context, created_at::text AS created_at FROM derived_generations
      WHERE source_id = ANY($1::text[]) AND kind = ANY($2::text[]) AND state = 'held'
      ORDER BY created_at, id`;

const ONE_OWNER_SQL = `SELECT source_id, kind, owner_key, held_reason, held_context, created_at::text AS created_at FROM derived_generations
      WHERE source_id = ANY($1::text[]) AND kind = ANY($2::text[]) AND state = 'held' AND owner_key = $3
      ORDER BY created_at, id`;

export async function listFenceHoldRows(raw: EngineRawRead, sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string): Promise<FenceHoldRow[]> {
  const params: unknown[] = [[...sourceIds], [...kinds]];
  if (ownerKey !== undefined) params.push(ownerKey);
  return raw<FenceHoldRow>(ownerKey === undefined ? EVERY_OWNER_SQL : ONE_OWNER_SQL, params);
}

const GENERATION_KEY_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)';

export async function lockGenerationKey(raw: EngineRawRead, lockKey: string): Promise<void> {
  await raw(GENERATION_KEY_LOCK_SQL, [lockKey]);
}

export interface OrphanedFenceHoldRow extends FenceHoldRow {
  id: number;
  hold_id: string;
}

export interface OrphanedFenceHoldFilter {
  ownerKey?: string;
  runId?: string;
  since?: string;
  id?: number;
}

const NO_FILTER = sqlFragment``;
/**
 * A hold that protects nothing: its page is purged and has no active fact left, or another page without a row of that kind
 * was renamed onto the purged page's slug. While a page has rows, its hold keeps the next written section from retiring the
 * ones it leaves out (`heldTakeRows`, `hasFenceAbsentHold`), so such a hold is never orphaned.
 */
const ORPHANED_FENCE_PREDICATE = sqlFragment`g.state = 'held'
      AND starts_with(g.owner_key, 'page:')
      AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = g.source_id AND p.slug = substring(g.owner_key from 6)
        AND (p.deleted_at IS NOT NULL
          OR NOT EXISTS (SELECT 1 FROM slug_rename_history h WHERE h.source_id = p.source_id AND h.new_slug = p.slug)
          OR EXISTS (SELECT 1 FROM facts pf WHERE pf.source_id = p.source_id AND pf.source_markdown_slug = p.slug AND g.kind = 'fact_fence')
          OR EXISTS (SELECT 1 FROM takes t WHERE t.page_id = p.id AND g.kind = 'take_fence')))
      AND (g.kind <> 'fact_fence' OR NOT EXISTS (
        SELECT 1 FROM facts f
         WHERE f.source_id = g.source_id
           AND f.source_markdown_slug = substring(g.owner_key from 6)
           AND f.expired_at IS NULL AND f.superseded_by IS NULL
      ))`;

/**
 * #10669: held fact_fence/take_fence rows that protect nothing: their page no longer exists (typically left by
 * pre-v0.60.620.0 #7774 purges), or a page without such rows was renamed onto its slug since.
 */
export async function listOrphanedFenceHoldRows(
  raw: EngineRawRead,
  sourceIds: readonly string[],
  kinds: readonly string[],
  filter: OrphanedFenceHoldFilter = {},
): Promise<OrphanedFenceHoldRow[]> {
  const ownerFilter = filter.ownerKey !== undefined ? sqlFragment` AND g.owner_key = ${filter.ownerKey}` : NO_FILTER;
  const runFilter = filter.runId !== undefined ? sqlFragment` AND g.run_id = ${filter.runId}` : NO_FILTER;
  const sinceFilter = filter.since !== undefined ? sqlFragment` AND g.created_at >= ${filter.since}::timestamptz` : NO_FILTER;
  const idFilter = filter.id !== undefined ? sqlFragment` AND g.id = ${filter.id}` : NO_FILTER;
  const { text, params } = renderFragment(
    sqlFragment`SELECT g.id, g.source_id, g.kind, g.owner_key, g.held_reason, g.hold_id, g.held_context, g.created_at::text AS created_at
       FROM derived_generations g
      WHERE g.source_id = ANY(${[...sourceIds]}::text[]) AND g.kind = ANY(${[...kinds]}::text[])
        AND ${ORPHANED_FENCE_PREDICATE}${ownerFilter}${runFilter}${sinceFilter}${idFilter}
      ORDER BY g.created_at, g.id`,
  );
  const rows = await raw<OrphanedFenceHoldRow>(text, params);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

/** Re-verifies the orphaned-hold invariant under the caller's generation lock and deletes only that exact hold row. */
export async function deleteOrphanedFenceHoldRow(
  raw: EngineRawRead,
  row: { id: number; sourceId: string; kind: string; ownerKey: string; holdId: string },
): Promise<boolean> {
  const { text, params } = renderFragment(
    sqlFragment`DELETE FROM derived_generations g
      WHERE g.id = ${row.id} AND g.source_id = ${row.sourceId} AND g.kind = ${row.kind}
        AND g.owner_key = ${row.ownerKey} AND g.hold_id = ${row.holdId}
        AND ${ORPHANED_FENCE_PREDICATE}
      RETURNING g.id`,
  );
  const deleted = await raw<{ id: number }>(text, params);
  return deleted.length > 0;
}
