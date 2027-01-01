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
 *     A fact's other row that was there before the loss answers it only at the same number, when it holds from the same day and was current after the loss, or when it ended after the lost one began: "Lives in Lisbon",
 *     struck or replaced before it was true again (a row without a day began when it was saved), or last month's "Paid the rent" say nothing about the row that is gone.
 *     Nor does a copy that the same words replaced (a correction whose new words were saved before it): the fact went on;
 *   - it had already ended, was superseded, withdrawn or purged, or is a take `takes remove` left a reservation row for;
 *   - the same write put a new claim at its row number: it was reworded in place. Those are counted, never restored;
 *     `--key page:<slug>` undoes a page's last change whole.
 *
 * Why each row ended (`why`) is on the ledger and the page. `in_code`: the save read no facts table, because the page's own table stood in a code
 * block, and the page still has the row as it was, in that block. `changed`: the same, but the page has the row no more, struck or with another cell,
 * or a table outside the block has another of the lost facts again: its owner has answered since. `unproven`: no recent version shows the row outside code, so it may be a quoted example. `edited`: the save read the
 * table and the row was not in it; whether somebody meant that is in no record. Only `in_code` rows come back by default; the others are listed as
 * `ambiguous` and join with `--include-ambiguous`.
 */
import type { BrainEngine } from '../engine.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFenceFor, renderFactsTable, type ParsedFact } from '../facts-fence.ts';
import { scanCanonicalFences } from '../fence-repair/refusal.ts';
import { markdownFenceTrusted } from '../fence-scan.ts';
import { fenceRowOf, heldEntityCell, type FenceRowInput } from '../facts/unfenced-facts.ts';
import { isFactWithdrawn } from '../facts/withdrawal.ts';
import { stableJson } from '../persistence/digest.ts';
import { materializedSnapshot, segmentedOverCeiling } from '../persistence/segmented-apply.ts';
import { storedTakeFenceRow, type StoredTakeCells } from '../persistence/takes-prepare.ts';
import type { OperationContext } from '../ops/contract.ts';
import { plannedLostRows, republishLostRows, type LostRow } from '../repair/lost-fence-rows.ts';
import { repairRequestId, type RepairItem, type RepairItemOutcome } from '../repair/core.ts';
import { parseTakesFence } from '../takes-fence.ts';
import { fenceRefKey } from './fence-evidence.ts';
import { FACT_FENCE_KIND, factRowIdentity, fenceRowKey, fenceSlugOf, takeRowIdentity, type FenceBlocks, type FenceGenerationKind } from './fence.ts';

type Preimage = Record<string, unknown>;
interface GenerationRow { id: number; source_id: string; owner_key: string; generation: number; prev_id: number | null; prev_generation: number | null; created_at: string; fence?: FenceBlocks | null }
/** `again`: the page had the same words in a row of its own once more since. */
interface RetiredRow { generation_id: number; item_key: string; lost: boolean; again?: boolean; withdrawn: boolean; struck?: number | null; preimage: Preimage; fact: (FenceRowInput & { entity_slug: string | null; trust_tier: string | null }) | null }

/** A page whose fence generation lost rows, with the cells that bring them back. `struck`: the row of the page that has the same words struck out. */
export interface LostFenceGeneration extends GenerationRow { slug: string; rows: Array<LostRow & { key: string; why: LostWhy; struck?: number }>; reworded: number }
export type LostWhy = 'in_code' | 'changed' | 'unproven' | 'edited';

/** Every retired (or, for takes, replaced) row of the generations `ids`, facts with the columns their expired row still holds. */
async function retiredRows(db: BrainEngine, kind: FenceGenerationKind, ids: readonly number[], after?: number): Promise<RetiredRow[]> {
  if (!ids.length) return [];
  const slug = 'substr(g.owner_key, 6)';
  // The fingerprint and visibility change nothing in the answer: they reach idx_facts_withdrawal_fingerprint, the one index that holds ended facts.
  const sameWords = `o.source_id=g.source_id AND o.visibility IN ('world', 'private') AND gbrain_fact_fingerprint(o.fact)=gbrain_fact_fingerprint(f.fact)
             AND o.source_markdown_slug=${slug} AND o.fact=f.fact`;
  return db.executeRaw<RetiredRow>(kind === FACT_FENCE_KIND
    ? `SELECT i.generation_id, i.item_key, i.preimage,
         i.preimage->>'expired_at' IS NULL AND f.expired_at IS NOT NULL AND f.superseded_by IS NULL AND NOT EXISTS (SELECT 1 FROM facts o
           WHERE ${sameWords} AND o.id<>f.id
             AND (o.created_at >= g.created_at OR o.row_num=(i.preimage->>'row_num')::int OR (o.expired_at IS NULL OR o.expired_at > g.created_at) AND o.valid_from IS NOT DISTINCT FROM f.valid_from
               OR o.row_num IS NOT NULL AND o.expired_at IS NOT NULL AND LEAST(o.valid_until, o.expired_at) >= COALESCE(f.valid_from, f.created_at) + interval '1 day'
                 AND NOT EXISTS (SELECT 1 FROM facts n WHERE n.id=o.superseded_by AND n.source_id=o.source_id AND n.fact=o.fact))) AS lost,
         EXISTS (SELECT 1 FROM facts o JOIN derived_generations n ON n.source_id=g.source_id AND n.kind=g.kind AND n.owner_key=g.owner_key AND n.created_at=o.created_at
           WHERE ${sameWords} AND n.completeness->'restore' IS NULL AND n.id > GREATEST(g.id, ${after === undefined ? 'g.id' : '$2::bigint'})) AS again,
         (SELECT min(o.row_num) FROM facts o WHERE ${sameWords} AND o.expired_at IS NOT NULL AND o.superseded_by IS NULL) AS struck,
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
      ORDER BY i.generation_id, (i.preimage->>'row_num')::int, i.item_key`, [[...ids], ...(after === undefined ? [] : [after])]);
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

/** What a fact row says, whatever its number. */
const cellsOf = (fact: ParsedFact): string => renderFactsTable([{ ...fact, rowNum: 0 }], { plainNumbers: true });

/** Whether a save left no table that reads: what it retired was lost to a code block. */
const unreadTable = (fence?: FenceBlocks | null): boolean => !!fence && Object.values(fence).every(block => block === null);

/** Why each of `rows` ended that a save with the facts table in a code block retired: what the row said outside code, in the newest version since the page was last deleted that has it there, against the page now. */
async function whyInCode(db: BrainEngine, generation: GenerationRow, slug: string, rows: readonly LostRow[]): Promise<LostWhy[]> {
  const sourceId = generation.source_id;
  const keys = rows.map(row => fenceRefKey({ row_num: row.row_num, fact: row.claim, visibility: row.fact!.visibility }));
  const before = new Map<string, string>();
  for (const version of await db.getVersions(slug, { sourceId, limit: 50 })) {
    if (version.is_deleted || keys.every(key => before.has(key))) break;
    if (version.body_storage === 'segmented' || ![version.compiled_truth, version.timeline].every(text => markdownFenceTrusted(text ?? ''))) continue;
    for (const fact of scanCanonicalFences({ compiled_truth: version.compiled_truth, timeline: version.timeline ?? '', slug }).facts) {
      const key = fenceRefKey({ row_num: fact.rowNum, fact: fact.claim, visibility: fact.visibility });
      if (!before.has(key)) before.set(key, cellsOf(fact));
    }
  }
  const page = await wholePage(db, sourceId, slug);
  // Every table counts here, in code or not. A page that can't be read whole takes no restore (`plannedLostRows`).
  const now = page && new Set([page.compiled_truth, page.timeline ?? ''].flatMap(text => text.split(FACTS_FENCE_BEGIN).slice(1))
    .flatMap(part => part.includes(FACTS_FENCE_END) ? parseFactsFenceFor(`${FACTS_FENCE_BEGIN}${part.slice(0, part.indexOf(FACTS_FENCE_END))}${FACTS_FENCE_END}`, { slug }).facts : []).map(cellsOf));
  // A table that reads again and has, or had until a later edit, one of the lost facts was written since, so the copy left in the code block no longer speaks for the others. Only a save of the page counts, whose facts are as old as its generation: `remember` writes its own fact alone, lost before or not. A restore doesn't count either (`markRestore`).
  // A page can have lost facts to a code block in more than one save, and the new table may have any of them. What was written before this loss says nothing here.
  const saves = await db.executeRaw<{ id: number; fence: FenceBlocks | null }>("SELECT id, completeness->'fence' AS fence FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state IN ('live', 'superseded')", [sourceId, FACT_FENCE_KIND, generation.owner_key]);
  const retired = await retiredRows(db, FACT_FENCE_KIND, saves.filter(save => unreadTable(save.fence)).map(save => Number(save.id)), Number(generation.id));
  const rewritten = retired.some(row => row.again);
  return keys.map(key => !before.has(key) ? 'unproven' : !now || !rewritten && now.has(before.get(key)!) ? 'in_code' : 'changed');
}

/** The page as it is now; null when it is gone or too large to read whole. */
async function wholePage(db: BrainEngine, sourceId: string, slug: string) {
  const raw = await db.readPageSnapshot(slug, { sourceId });
  return raw && !segmentedOverCeiling(raw.page as never) ? (await materializedSnapshot(db, raw))!.page : null;
}

/**
 * The fence generations `where` selects (over `g`, its parameters after $1 sources and $2 kind) that lost rows, or reworded some: each page's live one,
 * and for facts the ones it replaced, so a later change of the table does not hide what an earlier save lost.
 */
export async function scanLostFenceGenerations(db: BrainEngine, kind: FenceGenerationKind, sources: readonly string[], where: string, params: readonly unknown[]): Promise<LostFenceGeneration[]> {
  const generations = await db.executeRaw<GenerationRow>(`SELECT g.id, g.source_id, g.owner_key, g.generation, p.id AS prev_id, p.generation AS prev_generation, g.created_at::text AS created_at, g.completeness->'fence' AS fence
      FROM derived_generations g LEFT JOIN derived_generations p ON p.superseded_by=g.id AND p.state='superseded'
     WHERE g.source_id=ANY($1::text[]) AND g.kind=$2 AND (g.state='live' OR g.state='superseded' AND g.kind='${FACT_FENCE_KIND}') AND left(g.owner_key, 5)='page:' AND COALESCE(g.completeness->>'proof','') <> 'originGone'
       AND EXISTS (SELECT 1 FROM pages d WHERE d.source_id=g.source_id AND d.slug=substr(g.owner_key, 6) AND d.deleted_at IS NULL AND d.created_at <= g.created_at)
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
    const rows: Array<Omit<LostFenceGeneration['rows'][number], 'why'>> = [];
    let reworded = 0;
    for (const row of retired) {
      const n = Number(row.preimage.row_num);
      if (!row.lost || reserved.has(n) || rows.some(seen => seen.claim === claimOf(row) && seen.take?.holder === row.preimage.holder && seen.fact?.validFrom === lostRowOf(kind, slug, '', row).fact?.validFrom)) continue;
      if (row.withdrawn && await isFactWithdrawn(db, generation.source_id, String(row.preimage.visibility), claimOf(row), row.fact!.entity_slug ?? slug, slug)) continue;
      const known = new Set(retired.flatMap(other => keysAt(kind, other, n)));
      if (keys.some(key => key.startsWith(`row:${n}:`) && !known.has(key))) { reworded++; continue; }
      rows.push({ ...lostRowOf(kind, slug, generation.created_at, row), ...(row.struck ? { struck: Number(row.struck) } : {}) });
    }
    const whys = kind === FACT_FENCE_KIND && unreadTable(generation.fence) && rows.length ? await whyInCode(db, generation, slug, rows) : [];
    if (rows.length || reworded) out.push({ ...generation, id: Number(generation.id), generation: Number(generation.generation), prev_id: generation.prev_id === null ? null : Number(generation.prev_id),
      prev_generation: generation.prev_generation === null ? null : Number(generation.prev_generation), slug, rows: rows.map((row, i) => ({ ...row, why: whys[i] ?? 'edited' })), reworded });
  }
  return out;
}

/** The numbers `takes remove` reserved, in the fence the generation recorded or on the page now; a page too large to read whole is refused later (`plannedLostRows`). */
async function reservedTakeRows(db: BrainEngine, generation: GenerationRow, slug: string): Promise<Set<number>> {
  const page = await wholePage(db, generation.source_id, slug);
  return new Set([generation.fence?.body, generation.fence?.timeline, page?.compiled_truth, page?.timeline].flatMap(text => text ? parseTakesFence(text).reservedRowNums : []));
}

/** What an approved restore of lost rows is bound to: ledger keys, row numbers and why each ended, never the claims (a purge must not have to find them here). */
export interface LostRowsBinding { page_id: number; revision: string; rows: Array<{ key: string; row_num: number; why: LostWhy }> }

/** The restore of `lost`, planned on the page as it is now, or why the page cannot take it. */
export async function planLostRestore(db: BrainEngine, lost: LostFenceGeneration): Promise<LostRowsBinding | string> {
  const planned = await plannedLostRows(db, { source_id: lost.source_id, slug: lost.slug, rows: lost.rows });
  if (typeof planned === 'string') return planned;
  const numbers = new Map(planned.page.rows.map(row => [row.id, row.row_num]));
  return { page_id: planned.page.page_id, revision: planned.page.revision, rows: lost.rows.map(row => ({ key: row.key, row_num: numbers.get(row.id)!, why: row.why })) };
}

/** Marks the save of `slug` that brought `claims` back after generation `lost` as a restore: it answers nothing about what the page lost in another save. */
async function markRestore(db: BrainEngine, lost: { id: number; source_id: string }, kind: FenceGenerationKind, slug: string, claims: readonly string[]): Promise<void> {
  await db.executeRaw(`UPDATE derived_generations n SET completeness=n.completeness || jsonb_build_object('restore', $4::bigint) WHERE n.source_id=$1 AND n.kind=$2 AND n.owner_key='page:' || $3::text AND n.id > $4::bigint
    AND n.created_at IN (SELECT o.created_at FROM facts o WHERE o.source_id=$1 AND o.source_markdown_slug=$3::text AND o.expired_at IS NULL AND o.fact=ANY($5::text[]))`, [lost.source_id, kind, slug, lost.id, [...claims]]);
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
      const lost = now?.rows.filter(row => approved.lost.rows.some(one => one.key === row.key));
      const plan = lost?.length ? await planLostRestore(ctx.engine, { ...now!, rows: lost }) : null;
      return plan !== null && stableJson(plan) === stableJson(approved.lost);
    },
  });
  if (outcome === 'restored' && kind === FACT_FENCE_KIND) await markRestore(ctx.engine, approved, kind, slug, rows.map(row => row.claim));
  return outcome === 'restored' ? { applied: true, outcome: 'restored', detail: { revived: rows.length, retired: 0 } } : changed;
}
