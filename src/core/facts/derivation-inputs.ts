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
import { handOverRestatedFacts } from '../engine-sql/restated-facts.ts';
import { RESTATING_PAGES, RESTATING_WINDOWS } from '../engine-sql/restating-tables.ts';
import { claimMarks } from '../facts-fence.ts';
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

/**
 * #13291: what was read from one of `inputs`' pages is a fact gbrain already has, so nothing new is stored. The page is recorded
 * as one that states the fact too, which keeps the fact when the note it was read from goes. At once, if that has gone already.
 * Only a fact of the same words and label as what was `said`: a note doesn't state the details another note adds, and keeps
 * nothing that more people read than what was read from it. `window`: where in the conversation `pageId` it was read.
 */
export async function recordRestatement(tx: BrainEngine, factId: number, inputs: readonly DerivationRef[], sourceId: string,
  said: { fact: string; visibility?: string | null }, window?: { pageId: number; key: string } | null): Promise<void> {
  if (!inputs.some(i => i.table === 'pages')) return;
  const [known] = await tx.executeRaw<{ fact: string }>('SELECT f.fact FROM facts f WHERE f.id=$1 AND f.visibility=$2 AND gbrain_fact_fingerprint(f.fact)=gbrain_fact_fingerprint($3)', [factId, said.visibility ?? 'private', said.fact]);
  if (known && claimMarks(known.fact) === claimMarks(said.fact)) await addRestatingPages(tx, factId, inputs.flatMap(i => i.table === 'pages' ? [String(i.id)] : []), sourceId, window ? [`${window.pageId}:${window.key}`] : []);
}

async function addRestatingPages(tx: BrainEngine, factId: number, inputs: readonly string[], sourceId: string, windows: readonly string[]): Promise<void> {
  const pages = inputs.filter(id => /^\d{1,18}$/.test(id));
  if (!pages.length) return;
  const added = await tx.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
    SELECT 'facts',$1::text,'${RESTATING_PAGES}',p.id,$3 FROM unnest($2::text[]) AS p(id)
     WHERE EXISTS (SELECT 1 FROM derivation_inputs o WHERE o.derived_table='facts' AND o.derived_id=$1::text AND o.input_table='pages')
       AND NOT EXISTS (SELECT 1 FROM derivation_inputs o WHERE o.derived_table='facts' AND o.derived_id=$1::text AND o.input_table='pages' AND o.input_id=p.id)
    ON CONFLICT DO NOTHING RETURNING input_id`, [String(factId), pages, sourceId]);
  if (windows.length) await tx.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
    SELECT 'facts',$1::text,'${RESTATING_WINDOWS}',w.id,$3 FROM unnest($2::text[]) AS w(id) JOIN derivation_inputs o ON o.derived_table='facts' AND o.derived_id=$1::text
      AND o.input_table='${RESTATING_PAGES}' AND o.input_id=split_part(w.id,':',1) ON CONFLICT DO NOTHING`, [String(factId), [...windows], sourceId]);
  if (added.length) await handOverRestatedFacts(tx.executeRaw.bind(tx), { sourceId, facts: [factId] });
}

/** #13291: each `from` ends as a copy of the fact `to`, so the notes that stated it keep `to` from now on. Equal visibility only: a note must not keep a wider fact than it stated. */
export async function carryRestatements(tx: BrainEngine, sourceId: string, copies: ReadonlyArray<{ from: number; to: number }>): Promise<void> {
  if (!copies.length) return;
  const rows = await tx.executeRaw<{ to: number; kind: string; input: string; held: string | null }>(`SELECT DISTINCT k.id AS to, d.input_table AS kind, d.input_id AS input,
      CASE WHEN d.input_table='pages' THEN d.input_id || ':' || (o.source_window->>'occurrence_id') || ':' || (o.source_window->>'window_ordinal') || ':' || (o.source_window->>'window_text_sha') END AS held
    FROM jsonb_to_recordset($1::text::jsonb) AS c("from" bigint, "to" bigint)
    JOIN facts o ON o.id=c."from" AND o.source_id=$2 JOIN facts k ON k.id=c."to" AND k.source_id=$2 AND k.visibility=o.visibility
    JOIN derivation_inputs d ON d.derived_table='facts' AND d.derived_id=o.id::text AND d.input_table IN ('pages','${RESTATING_PAGES}','${RESTATING_WINDOWS}')`, [JSON.stringify(copies), sourceId]);
  for (const to of new Set(rows.map(row => Number(row.to)))) {
    const own = rows.filter(row => Number(row.to) === to);
    await addRestatingPages(tx, to, own.flatMap(row => row.kind === RESTATING_WINDOWS ? [] : [row.input]), sourceId, own.flatMap(row => row.kind === RESTATING_WINDOWS ? [row.input] : row.held ? [row.held] : []));
  }
}

export interface DerivedRow { table: string; id: string; depth: number }

export interface DerivedWalkOpts {
  limit?: number;
  maxDepth?: number;
  excludeOwnOf?: { sourceId: string; slugs: readonly string[]; pageIds?: readonly number[]; includeUnfencedAbout?: boolean };
  /** #13501: Retention expiry only cascades to restatements (atoms/events) and synthesized concepts, stopping at live entity/pattern/note pages. */
  retentionOnlyRestatements?: boolean;
}

/**
 * Every row derived (transitively) from `inputs`, breadth-first, bounded by
 * `limit` rows and `maxDepth` hops. `truncated` is true when a bound stopped
 * the walk; the caller reports the remainder as unverified.
 */
export async function derivedRowsFrom(engine: BrainEngine, inputs: readonly DerivationRef[],
  opts: DerivedWalkOpts = {}): Promise<{ rows: DerivedRow[]; truncated: boolean }> {
  const limit = opts.limit ?? 1_000, maxDepth = opts.maxDepth ?? 8;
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
  let frontier = inputs.map(refKey);
  const rows: DerivedRow[] = [];
  for (let depth = 1; frontier.length && depth <= maxDepth; depth++) {
    const baseWhere = ownSource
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
      )${retentionPageClause ? ` AND ${retentionPageClause}` : ''}`
      : (retentionPageClause ? `WHERE ${retentionPageClause}` : '');
    const next = await engine.executeRaw<{ derived_table: string; derived_id: string }>(
      `SELECT DISTINCT d.derived_table,d.derived_id
         FROM derivation_inputs d JOIN jsonb_to_recordset($1::text::jsonb) AS f(input_table text,input_id text)
           ON d.input_table=f.input_table AND d.input_id=f.input_id
         ${baseWhere}
         ORDER BY d.derived_table,d.derived_id LIMIT $2`,
      ownSource
        ? [JSON.stringify(frontier.map(f => ({ input_table: f.table, input_id: f.id }))), (limit - rows.length) + seen.size + 1, ownSource, ownSlugs, ownPageIds, includeUnfencedAbout]
        : [JSON.stringify(frontier.map(f => ({ input_table: f.table, input_id: f.id }))), (limit - rows.length) + seen.size + 1],
    );
    frontier = [];
    for (const r of next) {
      const key = `${r.derived_table}:${r.derived_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (rows.length >= limit) return { rows, truncated: true };
      rows.push({ table: r.derived_table, id: r.derived_id, depth });
      frontier.push({ table: r.derived_table, id: r.derived_id });
    }
    if (depth === maxDepth && frontier.length) return { rows, truncated: true };
  }
  return { rows, truncated: false };
}

/**
 * #9653: a page this function hid keeps `marked_at` equal to its `deleted_at`, so the automatic purge can tell a concept
 * hidden only because an input was purged (purge-deleted.ts readRederiveHeldConcepts) from one a person or sync deleted. A later mark of
 * that page keeps the moment; any other mark is stamped now.
 */
export const KEEP_HIDDEN_AT = `CASE WHEN needs_rederive.derived_table='pages' AND EXISTS (SELECT 1 FROM pages hp
  WHERE hp.id::text=needs_rederive.derived_id AND hp.deleted_at=needs_rederive.marked_at) THEN needs_rederive.marked_at ELSE now() END`;

/**
 * Sticky priority lattice for `needs_rederive` on `pages`:
 *   explicit page purge% > legacy 'page purge' > retention purge% > fact purge / restore replay / input_lowered
 * Never lets a later fact purge, restore replay, or trust lowering drop an explicit, pre-upgrade legacy, or retention
 * page-purge hold, while an explicit page purge always upgrades any lower-priority hold.
 */
export const PRESERVE_PAGE_HOLD_REASON_SQL = `CASE
          WHEN needs_rederive.derived_table='pages' AND needs_rederive.reason LIKE 'explicit page purge%' THEN
            CASE WHEN EXCLUDED.reason LIKE '%:scrubbed' AND needs_rederive.reason NOT LIKE '%:scrubbed'
                 THEN needs_rederive.reason || ':scrubbed'
                 ELSE needs_rederive.reason END
          WHEN needs_rederive.derived_table='pages' AND EXCLUDED.reason LIKE 'explicit page purge%' THEN EXCLUDED.reason
          WHEN needs_rederive.derived_table='pages' AND (needs_rederive.reason='page purge' OR needs_rederive.reason LIKE 'page purge:%') THEN
            CASE WHEN EXCLUDED.reason LIKE '%:scrubbed' AND needs_rederive.reason NOT LIKE '%:scrubbed'
                 THEN needs_rederive.reason || ':scrubbed'
                 ELSE needs_rederive.reason END
          WHEN needs_rederive.derived_table='pages' AND needs_rederive.reason LIKE 'retention purge%' AND EXCLUDED.reason NOT LIKE 'retention purge%' THEN
            CASE WHEN EXCLUDED.reason LIKE '%:scrubbed' AND needs_rederive.reason NOT LIKE '%:scrubbed'
                 THEN needs_rederive.reason || ':scrubbed'
                 ELSE needs_rederive.reason END
          WHEN EXCLUDED.reason<>'input_lowered' AND needs_rederive.reason LIKE '%:scrubbed' AND EXCLUDED.reason NOT LIKE '%:scrubbed' THEN EXCLUDED.reason || ':scrubbed'
          ELSE EXCLUDED.reason
        END`;

export const PRESERVE_PAGE_HOLD_REQUEST_ID_SQL = `CASE
          WHEN needs_rederive.derived_table='pages' AND needs_rederive.reason LIKE 'explicit page purge%' THEN needs_rederive.request_id
          WHEN needs_rederive.derived_table='pages' AND EXCLUDED.reason LIKE 'explicit page purge%' THEN EXCLUDED.request_id
          WHEN needs_rederive.derived_table='pages' AND (needs_rederive.reason='page purge' OR needs_rederive.reason LIKE 'page purge:%') THEN needs_rederive.request_id
          WHEN needs_rederive.derived_table='pages' AND needs_rederive.reason LIKE 'retention purge%' AND EXCLUDED.reason NOT LIKE 'retention purge%' THEN needs_rederive.request_id
          ELSE EXCLUDED.request_id
        END`;

/**
 * The mark's whole statement (the engine-sql member markNeedsRederive sends it as it is): constant text plus KEEP_HIDDEN_AT, no
 * value in the text. $1 table, $2 ids, $3 source, $4 request, $5 reason, $6 the pages this transaction just hid (used twice).
 */
export const MARK_NEEDS_REDERIVE_SQL = `INSERT INTO needs_rederive(derived_table,derived_id,source_id,request_id,reason,marked_at)
      SELECT $1,d.id,$3,$4::uuid,$5,COALESCE((SELECT p.deleted_at FROM pages p WHERE d.id=ANY($6::text[]) AND p.id::text=d.id),now()) FROM unnest($2::text[]) AS d(id)
      ON CONFLICT (derived_table,derived_id) DO UPDATE SET reason=${PRESERVE_PAGE_HOLD_REASON_SQL},request_id=${PRESERVE_PAGE_HOLD_REQUEST_ID_SQL},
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
  mark: { sourceId: string; requestId: string | null; reason: string },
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
    await tx.executeRaw(`WITH marked AS (
      INSERT INTO needs_rederive(derived_table,derived_id,source_id,request_id,reason,marked_at)
      SELECT $1,d.id,COALESCE(CASE $1
        WHEN 'pages' THEN (SELECT p.source_id FROM pages p WHERE p.id=d.row_id)
        WHEN 'facts' THEN (SELECT f.source_id FROM facts f WHERE f.id=d.row_id)
        WHEN 'takes' THEN (SELECT p.source_id FROM takes t JOIN pages p ON p.id=t.page_id WHERE t.id=d.row_id)
        WHEN 'timeline_entries' THEN (SELECT p.source_id FROM timeline_entries te JOIN pages p ON p.id=te.page_id WHERE te.id=d.row_id)
        END,$3),$4::uuid,$5,COALESCE((SELECT p.deleted_at FROM pages p WHERE d.id=ANY($6::text[]) AND p.id=d.row_id),now())
      FROM unnest($2::text[],$7::bigint[]) AS d(id,row_id)
      ON CONFLICT (derived_table,derived_id) DO UPDATE SET source_id=EXCLUDED.source_id,
        reason=${PRESERVE_PAGE_HOLD_REASON_SQL},
        request_id=${PRESERVE_PAGE_HOLD_REQUEST_ID_SQL},
        marked_at=CASE WHEN EXCLUDED.derived_id=ANY($6::text[]) THEN EXCLUDED.marked_at ELSE ${KEEP_HIDDEN_AT} END
      RETURNING derived_table, derived_id
    )
    UPDATE pages SET emotional_weight = 0.0, emotional_weight_recomputed_at = NULL
     WHERE $1 = 'takes'
       AND id IN (SELECT DISTINCT t.page_id FROM takes t JOIN marked m ON m.derived_table = 'takes' AND m.derived_id = t.id::text)
       AND (emotional_weight <> 0.0 OR emotional_weight_recomputed_at IS NOT NULL)`,
    [table, ids, mark.sourceId, mark.requestId, mark.reason, hiddenNow, rowIds]);
  }
  return { hidden, markedOnly };
}
