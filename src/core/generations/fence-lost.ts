/**
 * #14574: the fact and take rows a page's live fence generation retired and the page still lacks, and the restore that puts
 * back exactly those. Doctor `generation_retirements` counts this set and `gbrain repair generations --since` restores it,
 * so the printed command never names a page that lost nothing.
 *
 * The restore adds the lost rows to the fence as it is now, in one revision-bound page write; it never ends a row. The
 * generation that write publishes retires nothing, so a second run finds nothing.
 *
 * A retired row is lost unless one of these answers it:
 *   - its claim is on the page (at any visibility, for a take by the same holder; a struck row counts, the strike is the answer), or the row lives elsewhere.
 *     A fact's other row that was there before the loss answers it only at the same number, while it holds from the same day, or when it ended after the lost one began: "Lives in Lisbon",
 *     struck or replaced before it was true again (a row without a day began when it was saved), or last month's "Paid the rent" say nothing about the row that is gone;
 *   - it had already ended, was superseded, withdrawn or purged, or is a take `takes remove` left a reservation row for;
 *   - the same write put a new claim at its row number: it was reworded in place. Those are counted, never restored;
 *     `--key page:<slug>` undoes a page's last change whole.
 */
import type { BrainEngine } from '../engine.ts';
import { fenceRowOf, heldEntityCell, type FenceRowInput } from '../facts/unfenced-facts.ts';
import { isFactWithdrawn } from '../facts/withdrawal.ts';
import { materializedSnapshot, segmentedOverCeiling } from '../persistence/segmented-apply.ts';
import { storedTakeFenceRow, type StoredTakeCells } from '../persistence/takes-prepare.ts';
import type { OperationContext } from '../ops/contract.ts';
import { plannedLostRows, republishLostRows, type LostRow } from '../repair/lost-fence-rows.ts';
import { repairRequestId, type RepairItem, type RepairItemOutcome } from '../repair/core.ts';
import { parseTakesFence } from '../takes-fence.ts';
import { FACT_FENCE_KIND, factRowIdentity, fenceRowKey, fenceSlugOf, takeRowIdentity, type FenceBlocks, type FenceGenerationKind } from './fence.ts';

type Preimage = Record<string, unknown>;
interface GenerationRow { id: number; source_id: string; owner_key: string; generation: number; prev_id: number | null; prev_generation: number | null; created_at: string; fence?: FenceBlocks | null }
interface RetiredRow { generation_id: number; item_key: string; lost: boolean; withdrawn: boolean; preimage: Preimage; fact: (FenceRowInput & { entity_slug: string | null; trust_tier: string | null }) | null }

/** A page whose live fence generation lost rows, with the cells that bring them back. */
export interface LostFenceGeneration extends GenerationRow { slug: string; rows: Array<LostRow & { key: string }>; reworded: number }

/** Every retired (or, for takes, replaced) row of the generations `ids`, facts with the columns their expired row still holds. */
async function retiredRows(db: BrainEngine, kind: FenceGenerationKind, ids: readonly number[]): Promise<RetiredRow[]> {
  if (!ids.length) return [];
  const slug = 'substr(g.owner_key, 6)';
  return db.executeRaw<RetiredRow>(kind === FACT_FENCE_KIND
    ? `SELECT i.generation_id, i.item_key, i.preimage,
         i.preimage->>'expired_at' IS NULL AND f.expired_at IS NOT NULL AND f.superseded_by IS NULL AND NOT EXISTS (SELECT 1 FROM facts o
           WHERE o.source_id=g.source_id AND o.source_markdown_slug=${slug} AND o.fact=f.fact AND (o.expired_at IS NULL OR o.row_num IS NOT NULL)
             AND (o.created_at >= g.created_at OR o.row_num=(i.preimage->>'row_num')::int OR o.expired_at IS NULL AND o.valid_from IS NOT DISTINCT FROM f.valid_from
               OR o.expired_at IS NOT NULL AND LEAST(o.valid_until, o.expired_at) >= COALESCE(f.valid_from, f.created_at) + interval '1 day')) AS lost,
         EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=g.source_id AND w.fact_hash IN (gbrain_fact_fingerprint(f.fact), gbrain_fact_fingerprint_v1(f.fact)))
           OR EXISTS (SELECT 1 FROM fact_purges w WHERE w.source_id=g.source_id AND w.fact_hash=gbrain_fact_fingerprint(f.fact)) AS withdrawn,
         jsonb_build_object('kind', f.kind, 'visibility', f.visibility, 'notability', f.notability, 'context', f.context, 'valid_from', f.valid_from, 'valid_until', f.valid_until,
           'source', f.source, 'confidence', f.confidence, 'claim_metric', f.claim_metric, 'claim_value', f.claim_value, 'claim_unit', f.claim_unit, 'claim_period', f.claim_period,
           'attributed_to', f.attributed_to, 'entity_slug', f.entity_slug, 'trust_tier', f.trust_tier) AS fact
       FROM derived_generation_items i JOIN derived_generations g ON g.id=i.generation_id
       JOIN facts f ON f.source_id=g.source_id AND f.id=(i.preimage->>'id')::bigint
      WHERE i.generation_id=ANY($1::bigint[]) AND i.action='retired' AND jsonb_typeof(i.preimage)='object'
        AND COALESCE(f.source,'') NOT LIKE 'cli:extract-conversation-facts%'
      ORDER BY i.generation_id, (i.preimage->>'row_num')::int, i.item_key`
    : `SELECT i.generation_id, i.item_key, i.preimage, false AS withdrawn, NULL AS fact,
         COALESCE((i.preimage->>'active')::boolean, true) AND i.preimage->>'superseded_by' IS NULL AND NOT EXISTS (SELECT 1 FROM takes k JOIN pages p ON p.id=k.page_id
           WHERE p.source_id=g.source_id AND p.slug=${slug} AND k.claim=i.preimage->>'claim' AND k.holder=i.preimage->>'holder') AS lost
       FROM derived_generation_items i JOIN derived_generations g ON g.id=i.generation_id
      WHERE i.generation_id=ANY($1::bigint[]) AND jsonb_typeof(i.preimage)='object'
      ORDER BY i.generation_id, (i.preimage->>'row_num')::int, i.item_key`, [[...ids]]);
}

const claimOf = (row: RetiredRow) => String(row.preimage.fact ?? row.preimage.claim);
/** The ledger keys `row` would have at number `n`, at either visibility: a renumbered row, not a new claim. */
const keysAt = (kind: FenceGenerationKind, row: RetiredRow, n: number) => kind === FACT_FENCE_KIND
  ? ['world', 'private'].map(visibility => fenceRowKey(n, factRowIdentity({ row_num: n, fact: claimOf(row), visibility })))
  : [fenceRowKey(n, takeRowIdentity({ row_num: n, claim: claimOf(row), kind: String(row.preimage.kind), holder: String(row.preimage.holder) }))];

function lostRowOf(kind: FenceGenerationKind, slug: string, retiredAt: string, row: RetiredRow): LostRow & { key: string } {
  const n = Number(row.preimage.row_num);
  const base = { key: row.item_key, id: Number(row.preimage.id), row_num: n, claim: claimOf(row), version_id: null, retired_at: retiredAt };
  return kind === FACT_FENCE_KIND
    ? { ...base, kind: 'fact', fact: heldEntityCell(slug, row.fact!.entity_slug, fenceRowOf(row.fact!, n, claimOf(row))), trust_tier: row.fact!.trust_tier }
    : { ...base, kind: 'take', take: storedTakeFenceRow(row.preimage as unknown as StoredTakeCells) };
}

/** The live fence generations `where` selects (over `g`, its parameters after $1 sources and $2 kind) that lost rows, or reworded some. */
export async function scanLostFenceGenerations(db: BrainEngine, kind: FenceGenerationKind, sources: readonly string[], where: string, params: readonly unknown[]): Promise<LostFenceGeneration[]> {
  const generations = await db.executeRaw<GenerationRow>(`SELECT g.id, g.source_id, g.owner_key, g.generation, p.id AS prev_id, p.generation AS prev_generation, g.created_at::text AS created_at, g.completeness->'fence' AS fence
      FROM derived_generations g LEFT JOIN derived_generations p ON p.superseded_by=g.id AND p.state='superseded'
     WHERE g.source_id=ANY($1::text[]) AND g.kind=$2 AND g.state='live' AND left(g.owner_key, 5)='page:' AND COALESCE(g.completeness->>'proof','') <> 'originGone'
       AND EXISTS (SELECT 1 FROM pages d WHERE d.source_id=g.source_id AND d.slug=substr(g.owner_key, 6) AND d.deleted_at IS NULL)
       AND EXISTS (SELECT 1 FROM derived_generation_items i WHERE i.generation_id=g.id AND i.preimage IS NOT NULL)${where} ORDER BY g.id`, [[...sources], kind, ...params]);
  const byGeneration = Map.groupBy(await retiredRows(db, kind, generations.map(row => Number(row.id))), row => Number(row.generation_id));
  const lostIds = [...byGeneration].filter(([, rows]) => rows.some(row => row.lost)).map(([id]) => id);
  const held = Map.groupBy(lostIds.length ? await db.executeRaw<{ generation_id: number; item_key: string }>(`SELECT generation_id, item_key FROM derived_generation_items
      WHERE generation_id=ANY($1::bigint[]) AND action<>'retired'`, [lostIds]) : [], row => Number(row.generation_id));
  const out: LostFenceGeneration[] = [];
  for (const generation of generations) {
    const retired = byGeneration.get(Number(generation.id)) ?? [];
    const slug = fenceSlugOf(generation.owner_key)!;
    const reserved = kind !== FACT_FENCE_KIND && retired.some(row => row.lost) ? await reservedTakeRows(db, generation, slug) : new Set<number>();
    const keys = (held.get(Number(generation.id)) ?? []).map(row => row.item_key);
    const rows: LostFenceGeneration['rows'] = [];
    let reworded = 0;
    for (const row of retired) {
      const n = Number(row.preimage.row_num);
      if (!row.lost || reserved.has(n) || rows.some(seen => seen.claim === claimOf(row) && seen.take?.holder === row.preimage.holder && seen.fact?.validFrom === lostRowOf(kind, slug, '', row).fact?.validFrom)) continue;
      if (row.withdrawn && await isFactWithdrawn(db, generation.source_id, String(row.preimage.visibility), claimOf(row), row.fact!.entity_slug ?? slug, slug)) continue;
      const known = new Set(retired.flatMap(other => keysAt(kind, other, n)));
      if (keys.some(key => key.startsWith(`row:${n}:`) && !known.has(key))) { reworded++; continue; }
      rows.push(lostRowOf(kind, slug, generation.created_at, row));
    }
    if (rows.length || reworded) out.push({ ...generation, id: Number(generation.id), generation: Number(generation.generation), prev_id: generation.prev_id === null ? null : Number(generation.prev_id),
      prev_generation: generation.prev_generation === null ? null : Number(generation.prev_generation), slug, rows, reworded });
  }
  return out;
}

/** The numbers `takes remove` reserved, in the fence the generation recorded or on the page now; a page too large to read whole is refused later (`plannedLostRows`). */
async function reservedTakeRows(db: BrainEngine, generation: GenerationRow, slug: string): Promise<Set<number>> {
  const raw = await db.readPageSnapshot(slug, { sourceId: generation.source_id });
  const page = raw && !segmentedOverCeiling(raw.page as never) ? (await materializedSnapshot(db, raw))!.page : null;
  return new Set([generation.fence?.body, generation.fence?.timeline, page?.compiled_truth, page?.timeline].flatMap(text => text ? parseTakesFence(text).reservedRowNums : []));
}

/** What an approved restore of lost rows is bound to: ledger keys and row numbers, never the claims (a purge must not have to find them here). */
export interface LostRowsBinding { page_id: number; revision: string; rows: Array<{ key: string; row_num: number }> }

/** The restore of `lost`, planned on the page as it is now, or why the page cannot take it. */
export async function planLostRestore(db: BrainEngine, lost: LostFenceGeneration): Promise<LostRowsBinding | string> {
  const planned = await plannedLostRows(db, { source_id: lost.source_id, slug: lost.slug, rows: lost.rows });
  if (typeof planned === 'string') return planned;
  const numbers = new Map(planned.page.rows.map(row => [row.id, row.row_num]));
  return { page_id: planned.page.page_id, revision: planned.page.revision, rows: lost.rows.map(row => ({ key: row.key, row_num: numbers.get(row.id)! })) };
}

/** Applies an approved restore of lost rows. A rerun of one whose page write was left pending finds the rows live and only lowers their trust tiers. */
export async function applyLostRestore(ctx: OperationContext, kind: FenceGenerationKind, item: RepairItem, approved: { id: number; source_id: string; owner_key: string; lost: LostRowsBinding }): Promise<RepairItemOutcome> {
  const slug = fenceSlugOf(approved.owner_key)!;
  const changed: RepairItemOutcome = { applied: false, outcome: 'changed_since_preview', reason: `${slug}: the page or its lost rows changed since the preview` };
  const stored = new Map((await retiredRows(ctx.engine, kind, [approved.id])).map(row => [row.item_key, row]));
  if (approved.lost.rows.some(row => !stored.has(row.key))) return changed;
  const rows = approved.lost.rows.map(row => ({ ...lostRowOf(kind, slug, '', stored.get(row.key)!), row_num: row.row_num }));
  const outcome = await republishLostRows(ctx, { source_id: approved.source_id, slug, page_id: approved.lost.page_id, revision: approved.lost.revision, rows }, {
    repair: 'generations',
    requestId: () => repairRequestId(ctx, 'generations', item, approved.lost.revision),
    recheck: async () => {
      const [now] = await scanLostFenceGenerations(ctx.engine, kind, [approved.source_id], ' AND g.id=$3', [approved.id]);
      const plan = now?.rows.length ? await planLostRestore(ctx.engine, now) : null;
      return plan !== null && JSON.stringify(plan) === JSON.stringify({ page_id: approved.lost.page_id, revision: approved.lost.revision, rows: approved.lost.rows.map(row => ({ key: row.key, row_num: row.row_num })) });
    },
  });
  return outcome === 'restored' ? { applied: true, outcome: 'restored', detail: { revived: rows.length, retired: 0 } } : changed;
}
