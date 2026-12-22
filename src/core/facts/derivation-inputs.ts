/**
 * Complete derivation edges (`derivation_inputs`). A deriver (consolidation,
 * synthesis, patterns, atoms, chronicle, extraction) calls
 * `recordDerivationInputs` in the same transaction that writes the derived
 * row, naming every input placed in the model's context. `write_origin`'s
 * taint sample is a bounded display copy; these edges are the complete set.
 *
 * Purge walks the edges transitively from the purged rows, hides each derived
 * row through its table's own inactive state and records it in
 * `needs_rederive`, before cascades delete the evidence.
 */

import type { BrainEngine } from '../engine.ts';
import { noteBelief } from '../belief/ledger.ts';
import { RETENTION_CASCADE_PAGE_SQL } from '../engine-sql/derived-purge-filter.ts';
import { extractedFromPageSql } from './gone-page-facts.ts';

/** A row reference: `table` is the owning table name, `id` its primary key (stringified). */
export interface DerivationRef { table: string; id: string | number }

export const DERIVATION_EDGE_LIMIT = 10_000;
const TABLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

function refKey(ref: DerivationRef): { table: string; id: string } {
  if (!TABLE_NAME.test(ref.table)) throw new TypeError(`Invalid derivation table name: ${ref.table}`);
  const id = String(ref.id);
  if (!id) throw new TypeError('A derivation reference needs an id.');
  return { table: ref.table, id };
}

/**
 * Record every input of one derived row. Idempotent; call it inside the
 * transaction that writes `row`. `sourceId` scopes the edges for cleanup when
 * a source is purged.
 */
export async function recordDerivationInputs(tx: BrainEngine, row: DerivationRef & { sourceId?: string | null },
  inputs: readonly DerivationRef[]): Promise<void> {
  if (!inputs.length) return;
  const derived = refKey(row);
  if (inputs.length > DERIVATION_EDGE_LIMIT) throw new RangeError(`A derivation records at most ${DERIVATION_EDGE_LIMIT} inputs.`);
  const edges = inputs.map(refKey);
  await tx.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
    SELECT $1,$2,e.input_table,e.input_id,$3 FROM jsonb_to_recordset($4::text::jsonb) AS e(input_table text,input_id text)
    ON CONFLICT DO NOTHING`, [derived.table, derived.id, row.sourceId ?? null, JSON.stringify(edges.map(e => ({ input_table: e.table, input_id: e.id })))]);
}

export interface DerivedRow { table: string; id: string; depth: number }

/**
 * Every row derived (transitively) from `inputs`, breadth-first, bounded by
 * `limit` rows and `maxDepth` hops. `truncated` is true when a bound stopped
 * the walk; the caller reports the remainder as unverified.
 */
export type DerivedPageFilter = (
  candidatePageIds: readonly number[],
  cascadedPageIds: readonly number[],
  cascadedExtra?: { factIds?: readonly number[]; takeIds?: readonly number[]; timelineIds?: readonly number[] },
) => Promise<Set<number>>;

export interface DerivedWalkOpts {
  limit?: number;
  maxDepth?: number;
  excludeOwnOf?: { sourceId: string; slugs: readonly string[]; pageIds?: readonly number[]; includeUnfencedAbout?: boolean };
  /** #13501: Retention expiry only cascades to restatements (atoms/events) and synthesized concepts, stopping at live entity/pattern/note pages. */
  retentionOnlyRestatements?: boolean;
  /** #13501: Explicit purge filter returning the subset of candidate page IDs that carry or may carry purged content. */
  filterPageIds?: DerivedPageFilter;
}

export async function derivedRowsFrom(engine: BrainEngine, inputs: readonly DerivationRef[],
  opts: DerivedWalkOpts = {}): Promise<{ rows: DerivedRow[]; truncated: boolean; sparedPageIds?: number[] }> {
  const limit = opts.limit ?? 1_000, maxDepth = opts.maxDepth ?? 8;
  const maxExamined = Math.max(limit * 10, 10_000);
  const seen = new Set(inputs.map(i => `${i.table}:${i.id}`));
  const ownSource = opts.excludeOwnOf && (opts.excludeOwnOf.slugs.length > 0 || (opts.excludeOwnOf.pageIds?.length ?? 0) > 0)
    ? opts.excludeOwnOf.sourceId : null;
  const ownSlugs = opts.excludeOwnOf?.slugs ?? [];
  const ownPageIds = opts.excludeOwnOf?.pageIds ?? [];
  const includeUnfencedAbout = opts.excludeOwnOf?.includeUnfencedAbout === true;
  const retentionPageClause = opts.retentionOnlyRestatements
    ? `(d.derived_table <> 'pages' OR EXISTS (
        SELECT 1 FROM pages dp
         WHERE dp.id = (CASE WHEN d.derived_id ~ '^[0-9]{1,18}$' THEN d.derived_id::bigint END)
           AND ${RETENTION_CASCADE_PAGE_SQL('dp')}
      ))`
    : '';
  const cascadedPageIds = new Set<number>();
  const cascadedFactIds = new Set<number>();
  const cascadedTakeIds = new Set<number>();
  const cascadedTimelineIds = new Set<number>();
  for (const i of inputs) {
    if (!/^\d+$/.test(String(i.id))) continue;
    if (i.table === 'pages') cascadedPageIds.add(Number(i.id));
    else if (i.table === 'facts') cascadedFactIds.add(Number(i.id));
    else if (i.table === 'takes') cascadedTakeIds.add(Number(i.id));
    else if (i.table === 'timeline_entries') cascadedTimelineIds.add(Number(i.id));
  }
  const sparedPages = new Map<number, { depth: number; evaluatedAtSize: number }>();
  const rows: DerivedRow[] = [];
  let examined = 0;
  let frontier = inputs.map(refKey);

  const recheckSpared = async (nextFrontier: Array<{ table: string; id: string }>, currentDepth: number): Promise<boolean> => {
    if (!opts.filterPageIds) return false;
    while (sparedPages.size > 0) {
      const pageSnapshot = [...cascadedPageIds];
      const factSnapshot = [...cascadedFactIds];
      const takeSnapshot = [...cascadedTakeIds];
      const timelineSnapshot = [...cascadedTimelineIds];
      const stateSize = pageSnapshot.length + factSnapshot.length + takeSnapshot.length + timelineSnapshot.length;
      const staleIds: number[] = [];
      for (const [pid, meta] of sparedPages) {
        if (meta.evaluatedAtSize !== stateSize) staleIds.push(pid);
      }
      if (!staleIds.length) break;
      const nowHidden = await opts.filterPageIds(staleIds, pageSnapshot, {
        factIds: factSnapshot,
        takeIds: takeSnapshot,
        timelineIds: timelineSnapshot,
      });
      let newlyHidden = 0;
      for (const pid of staleIds) {
        if (nowHidden.has(pid)) {
          const meta = sparedPages.get(pid)!;
          sparedPages.delete(pid);
          const key = `pages:${pid}`;
          if (seen.has(key)) continue;
          seen.add(key);
          cascadedPageIds.add(pid);
          if (rows.length >= limit) return true;
          rows.push({ table: 'pages', id: String(pid), depth: Math.min(meta.depth, currentDepth) });
          nextFrontier.push({ table: 'pages', id: String(pid) });
          newlyHidden++;
        } else {
          const meta = sparedPages.get(pid)!;
          meta.evaluatedAtSize = stateSize;
        }
      }
      if (newlyHidden === 0) break;
    }
    return false;
  };

  for (let depth = 1; frontier.length && depth <= maxDepth; depth++) {
    const frontierJson = JSON.stringify(frontier.map(f => ({ input_table: f.table, input_id: f.id })));
    const nextFrontier: Array<{ table: string; id: string }> = [];
    const batchSize = limit + 1;
    let cursorTable: string | null = null;
    let cursorId: string | null = null;

    // Keyset-paginate the frontier so spared pages never hide an unexamined tail.
    while (true) {
      const hasCursor = cursorTable !== null && cursorId !== null;
      const cursorClause: string = hasCursor
        ? (ownSource ? ' AND (d.derived_table, d.derived_id) > ($7::text, $8::text)' : ' AND (d.derived_table, d.derived_id) > ($3::text, $4::text)')
        : '';
      const baseWhere: string = ownSource
        ? `WHERE NOT (
          (d.derived_table='facts' AND EXISTS (
            SELECT 1 FROM facts own
             WHERE own.id=(CASE WHEN d.derived_id ~ '^[0-9]{1,18}$' THEN d.derived_id::bigint END)
               AND own.source_id=$3
               AND (own.source_markdown_slug=ANY($4::text[])
                    OR ($6::boolean AND own.source_markdown_slug IS NULL AND own.entity_slug=ANY($4::text[]))
                    OR EXISTS (SELECT 1 FROM unnest($4::text[]) AS ex(slug) WHERE ${extractedFromPageSql('own', 'ex.slug')}))
          ))
          OR (d.derived_table='takes' AND EXISTS (
            SELECT 1 FROM takes own
             WHERE own.id=(CASE WHEN d.derived_id ~ '^[0-9]{1,18}$' THEN d.derived_id::bigint END)
               AND own.page_id=ANY($5::int[])
          ))
          OR (d.derived_table='timeline_entries' AND EXISTS (
            SELECT 1 FROM timeline_entries own
             WHERE own.id=(CASE WHEN d.derived_id ~ '^[0-9]{1,18}$' THEN d.derived_id::bigint END)
               AND own.page_id=ANY($5::int[])
          ))
        )${retentionPageClause ? ` AND ${retentionPageClause}` : ''}${cursorClause}`
        : (retentionPageClause
          ? `WHERE ${retentionPageClause}${cursorClause}`
          : (hasCursor ? 'WHERE (d.derived_table, d.derived_id) > ($3::text, $4::text)' : ''));
      const params: unknown[] = ownSource
        ? (hasCursor
          ? [frontierJson, batchSize, ownSource, ownSlugs, ownPageIds, includeUnfencedAbout, cursorTable, cursorId]
          : [frontierJson, batchSize, ownSource, ownSlugs, ownPageIds, includeUnfencedAbout])
        : (hasCursor ? [frontierJson, batchSize, cursorTable, cursorId] : [frontierJson, batchSize]);
      const batch: Array<{ derived_table: string; derived_id: string }> = await engine.executeRaw<{ derived_table: string; derived_id: string }>(
        `SELECT DISTINCT d.derived_table,d.derived_id
           FROM derivation_inputs d JOIN jsonb_to_recordset($1::text::jsonb) AS f(input_table text,input_id text)
             ON d.input_table=f.input_table AND d.input_id=f.input_id
           ${baseWhere}
           ORDER BY d.derived_table,d.derived_id LIMIT $2`,
        params,
      );
      if (!batch.length) break;
      examined += batch.length;
      const last = batch[batch.length - 1]!;
      cursorTable = last.derived_table;
      cursorId = last.derived_id;

      // First absorb any facts/takes/timeline_entries discovered in this batch so page candidates see their claims.
      for (const r of batch) {
        if (!/^\d+$/.test(r.derived_id)) continue;
        if (r.derived_table === 'facts') cascadedFactIds.add(Number(r.derived_id));
        else if (r.derived_table === 'takes') cascadedTakeIds.add(Number(r.derived_id));
        else if (r.derived_table === 'timeline_entries') cascadedTimelineIds.add(Number(r.derived_id));
      }
      const pageSnapshot = [...cascadedPageIds];
      const factSnapshot = [...cascadedFactIds];
      const takeSnapshot = [...cascadedTakeIds];
      const timelineSnapshot = [...cascadedTimelineIds];
      const stateSize = pageSnapshot.length + factSnapshot.length + takeSnapshot.length + timelineSnapshot.length;
      let keepPageIds: Set<number> | null = null;
      if (opts.filterPageIds) {
        const candidateIds: number[] = [];
        for (const r of batch) {
          if (r.derived_table !== 'pages' || !/^\d+$/.test(r.derived_id)) continue;
          const key = `pages:${r.derived_id}`;
          if (seen.has(key)) continue;
          const pid = Number(r.derived_id);
          if (sparedPages.get(pid)?.evaluatedAtSize === stateSize) continue;
          candidateIds.push(pid);
        }
        keepPageIds = candidateIds.length
          ? await opts.filterPageIds(candidateIds, pageSnapshot, {
            factIds: factSnapshot,
            takeIds: takeSnapshot,
            timelineIds: timelineSnapshot,
          })
          : new Set<number>();
      }

      for (const r of batch) {
        const key = `${r.derived_table}:${r.derived_id}`;
        if (seen.has(key)) continue;
        if (opts.filterPageIds && r.derived_table === 'pages' && /^\d+$/.test(r.derived_id)) {
          const pid = Number(r.derived_id);
          if (sparedPages.get(pid)?.evaluatedAtSize === stateSize) continue;
          if (!keepPageIds!.has(pid)) {
            sparedPages.set(pid, { depth, evaluatedAtSize: stateSize });
            continue;
          }
          sparedPages.delete(pid);
          cascadedPageIds.add(pid);
        }
        seen.add(key);
        if (rows.length >= limit) {
          return { rows, truncated: true, ...(opts.filterPageIds ? { sparedPageIds: [...sparedPages.keys()] } : {}) };
        }
        rows.push({ table: r.derived_table, id: r.derived_id, depth });
        nextFrontier.push({ table: r.derived_table, id: r.derived_id });
      }

      if (batch.length < batchSize) break;
      if (examined >= maxExamined) {
        return { rows, truncated: true, ...(opts.filterPageIds ? { sparedPageIds: [...sparedPages.keys()] } : {}) };
      }
    }

    // Re-evaluate all previously spared pages to a fixed point whenever cascadedPageIds grew (order-independent same-depth cascades).
    const overflowed = await recheckSpared(nextFrontier, depth);
    if (overflowed) {
      return { rows, truncated: true, ...(opts.filterPageIds ? { sparedPageIds: [...sparedPages.keys()] } : {}) };
    }
    frontier = nextFrontier;
    if (depth === maxDepth && frontier.length) {
      return { rows, truncated: true, ...(opts.filterPageIds ? { sparedPageIds: [...sparedPages.keys()] } : {}) };
    }
  }
  return { rows, truncated: false, ...(opts.filterPageIds ? { sparedPageIds: [...sparedPages.keys()] } : {}) };
}

/**
 * #9653: a page this function hid keeps `marked_at` equal to its `deleted_at`, so the automatic purge can tell a concept
 * hidden only because an input was purged (purge-deleted.ts readRederiveHeldConcepts) from one a person or sync deleted. A later mark of
 * that page keeps the moment; any other mark is stamped now.
 */
export const KEEP_HIDDEN_AT = `CASE WHEN needs_rederive.derived_table='pages' AND EXISTS (SELECT 1 FROM pages hp
  WHERE hp.id::text=needs_rederive.derived_id AND hp.deleted_at=needs_rederive.marked_at) THEN needs_rederive.marked_at ELSE now() END`;

/**
 * The mark's whole statement (the engine-sql member markNeedsRederive sends it as it is): constant text plus KEEP_HIDDEN_AT, no
 * value in the text. $1 table, $2 ids, $3 source, $4 request, $5 reason, $6 the pages this transaction just hid (used twice).
 */
export const MARK_NEEDS_REDERIVE_SQL = `INSERT INTO needs_rederive(derived_table,derived_id,source_id,request_id,reason,marked_at)
      SELECT $1,d.id,$3,$4::uuid,$5,COALESCE((SELECT p.deleted_at FROM pages p WHERE d.id=ANY($6::text[]) AND p.id::text=d.id),now()) FROM unnest($2::text[]) AS d(id)
      ON CONFLICT (derived_table,derived_id) DO UPDATE SET reason=EXCLUDED.reason,request_id=EXCLUDED.request_id,
        marked_at=CASE WHEN EXCLUDED.derived_id=ANY($6::text[]) THEN EXCLUDED.marked_at ELSE ${KEEP_HIDDEN_AT} END`;

/** #9653: a delete of a page already hidden this way (a person's or a sync's) ends the automatic purge's hold on it. */
export async function releaseHiddenMoment(tx: BrainEngine, pageId: number): Promise<void> {
  await tx.executeRaw(`UPDATE needs_rederive n SET marked_at=clock_timestamp() FROM pages p
    WHERE n.derived_table='pages' AND n.derived_id=p.id::text AND p.id=$1 AND n.marked_at=p.deleted_at`, [pageId]);
}

/**
 * Hide each derived row through its table's own inactive state and mark it
 * `needs_rederive`. Facts expire, takes deactivate, pages soft-delete;
 * a table without a known inactive state is only marked (reported unverified).
 * Returns the rows hidden per table.
 */
export async function hideDerivedRows(
  tx: BrainEngine,
  rows: readonly DerivedRow[],
  mark: { sourceId: string; requestId: string | null; reason: string; pageReasonOverrides?: ReadonlyMap<number, string> },
): Promise<{ hidden: Record<string, number>; markedOnly: Record<string, number> }> {
  const hidden: Record<string, number> = {}, markedOnly: Record<string, number> = {};
  const byTable = new Map<string, string[]>();
  for (const r of rows) byTable.set(r.table, [...(byTable.get(r.table) ?? []), r.id]);
  for (const [table, ids] of byTable) {
    const numeric = ids.filter(id => /^\d+$/.test(id)).map(Number);
    let count = 0;
    if (table === 'facts') count = (await tx.executeRaw(`UPDATE facts SET expired_at=COALESCE(expired_at,now()) WHERE id=ANY($1::bigint[]) AND source_id=$2 RETURNING id`, [numeric, mark.sourceId])).length;
    else if (table === 'takes') count = (await tx.executeRaw(`UPDATE takes k SET active=false FROM pages p WHERE k.id=ANY($1::bigint[]) AND p.id=k.page_id AND p.source_id=$2 RETURNING k.id`, [numeric, mark.sourceId])).length;
    let hiddenNow: string[] = [];
    if (table === 'pages') {
      const pages = await tx.executeRaw<{ id: number; now: boolean }>(`WITH gone AS (SELECT id FROM pages WHERE id=ANY($1::integer[]) AND source_id=$2 AND deleted_at IS NOT NULL),
        hid AS (UPDATE pages SET deleted_at=now() WHERE id=ANY($1::integer[]) AND source_id=$2 AND deleted_at IS NULL RETURNING id)
        SELECT id, true AS now FROM hid UNION ALL SELECT id, false AS now FROM gone`, [numeric, mark.sourceId]);
      hiddenNow = pages.filter(row => row.now).map(row => String(row.id));
      count = pages.length;
      if (hiddenNow.length) noteBelief({ kind: 'derived_hidden', table: 'pages', ids: hiddenNow.map(Number) });
    }
    if (count) hidden[table] = count;
    if (count < ids.length) markedOnly[table] = ids.length - count;
    const rowIds = ids.map(id => /^(0|[1-9]\d{0,18})$/.test(id) && BigInt(id) <= 9223372036854775807n ? id : null);
    const rowReasons = ids.map(id => {
      if (table === 'pages' && mark.pageReasonOverrides && /^\d+$/.test(id)) {
        return mark.pageReasonOverrides.get(Number(id)) ?? mark.reason;
      }
      return mark.reason;
    });
    await tx.executeRaw(`WITH marked AS (
      INSERT INTO needs_rederive(derived_table,derived_id,source_id,request_id,reason,marked_at)
      SELECT $1,d.id,COALESCE(CASE $1
        WHEN 'pages' THEN (SELECT p.source_id FROM pages p WHERE p.id=d.row_id)
        WHEN 'facts' THEN (SELECT f.source_id FROM facts f WHERE f.id=d.row_id)
        WHEN 'takes' THEN (SELECT p.source_id FROM takes t JOIN pages p ON p.id=t.page_id WHERE t.id=d.row_id)
        WHEN 'timeline_entries' THEN (SELECT p.source_id FROM timeline_entries te JOIN pages p ON p.id=te.page_id WHERE te.id=d.row_id)
        END,$3),$4::uuid,d.reason,COALESCE((SELECT p.deleted_at FROM pages p WHERE d.id=ANY($5::text[]) AND p.id=d.row_id),now())
      FROM unnest($2::text[],$6::bigint[],$7::text[]) AS d(id,row_id,reason)
      ON CONFLICT (derived_table,derived_id) DO UPDATE SET source_id=EXCLUDED.source_id,
        reason=CASE
          WHEN needs_rederive.reason LIKE 'explicit page purge%' AND EXCLUDED.reason LIKE 'retention purge%' THEN needs_rederive.reason
          WHEN EXCLUDED.reason<>'input_lowered' AND needs_rederive.reason LIKE '%:scrubbed' AND EXCLUDED.reason NOT LIKE '%:scrubbed' THEN EXCLUDED.reason || ':scrubbed'
          ELSE EXCLUDED.reason
        END,
        request_id=CASE
          WHEN needs_rederive.reason LIKE 'explicit page purge%' AND EXCLUDED.reason LIKE 'retention purge%' THEN needs_rederive.request_id
          ELSE EXCLUDED.request_id
        END,
        marked_at=CASE WHEN EXCLUDED.derived_id=ANY($5::text[]) THEN EXCLUDED.marked_at ELSE ${KEEP_HIDDEN_AT} END
      RETURNING derived_table, derived_id
    )
    UPDATE pages SET emotional_weight = 0.0, emotional_weight_recomputed_at = NULL
     WHERE $1 = 'takes'
       AND id IN (SELECT DISTINCT t.page_id FROM takes t JOIN marked m ON m.derived_table = 'takes' AND m.derived_id = t.id::text)
       AND (emotional_weight <> 0.0 OR emotional_weight_recomputed_at IS NOT NULL)`,
    [table, ids, mark.sourceId, mark.requestId, hiddenNow, rowIds, rowReasons]);
  }
  return { hidden, markedOnly };
}
