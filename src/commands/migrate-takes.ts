import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { classifyItemFailure } from '../core/item-failure.ts';
import { withTrustBackfill, withTrustPromotion } from '../core/persistence/context.ts';
import { isMissingSchemaObject } from '../core/utils.ts';
import { copyMigrationNeedsRederive } from './migrate-needs-rederive.ts';

export interface MigrateTakesResult {
  copied: number;
  /** Rows recorded against the copied takes: grades cached, evidence, horizons, proposals and the like. */
  linked: number;
  /** Takes left behind with a soft-deleted page, which this copier doesn't move either. */
  on_deleted_pages: number;
  /** Takes copied without their vector because the two databases size it differently. */
  embeddings_dropped: number;
  /** The row the target refused. Takes land all together or not at all, so any entry means none were copied. */
  failed: Array<{ row: string; code: string; reason: string }>;
}

/** Tables the copy clears on the target before filling them, so rows there block a migration that isn't forced. */
const CLEARED_TARGET_TABLES = ['facts', 'takes', 'take_proposals', 'take_grade_cache', 'take_nudge_log', 'take_purges', 'open_loops', 'loop_suppressions'] as const;

/** The first of those tables that has rows; only a table this schema doesn't have reads as empty. */
export async function occupiedTargetTable(target: BrainEngine): Promise<string | null> {
  for (const table of CLEARED_TARGET_TABLES) {
    try {
      if ((await target.executeRaw(`SELECT 1 AS one FROM ${table} LIMIT 1`)).length > 0) return table;
    } catch (error) { // silent-read-ok: a table this schema lacks has nothing to protect; every other error throws
      rethrowCapabilityRefusal(error);
      if (!isMissingSchemaObject(error, 'table', table)) throw error;
    }
  }
  return null;
}

class RowRefused extends Error {
  constructor(readonly row: string, readonly refusal: unknown) { super(`the target refused ${row}`); }
}

/** A row as the source holds it, still JSON text so no number or timestamp passes through JavaScript. */
interface SourceRow { key: string; row: string; pages: Record<string, [source: string, slug: string] | null> }

const PAGE_COORDS = (id: string) => `(SELECT jsonb_build_array(p.source_id, p.slug) FROM pages p WHERE p.id = ${id} AND p.deleted_at IS NULL)`;
const LIVE_TAKE = (id: string) => `EXISTS (SELECT 1 FROM takes lt JOIN pages lp ON lp.id = lt.page_id AND lp.deleted_at IS NULL WHERE lt.id = ${id})`;
const NUMERIC_ID = (id: string) => `(CASE WHEN ${id} ~ '^[0-9]{1,18}$' THEN ${id}::bigint END)`;

interface LinkedTable {
  table: string;
  /** Which source rows `t` come along. */
  where: string;
  clear: string;
  pages?: readonly string[];
  /** The id is this database's own and nothing refers to it, so the target assigns a new one. */
  newId?: boolean;
}

const LINKED_TABLES: readonly LinkedTable[] = [
  { table: 'synthesis_evidence', pages: ['synthesis_page_id', 'take_page_id'], clear: 'TRUE',
    where: 'EXISTS (SELECT 1 FROM pages sp WHERE sp.id = t.synthesis_page_id AND sp.deleted_at IS NULL) AND EXISTS (SELECT 1 FROM pages tp WHERE tp.id = t.take_page_id AND tp.deleted_at IS NULL)' },
  { table: 'drift_decisions', pages: ['page_id'], clear: 'TRUE', where: `${LIVE_TAKE('t.take_id')} AND EXISTS (SELECT 1 FROM pages dp WHERE dp.id = t.page_id AND dp.deleted_at IS NULL)` },
  { table: 'take_horizons', clear: 'TRUE', where: LIVE_TAKE('t.take_id') },
  { table: 'take_domain_assignments', clear: 'TRUE', where: LIVE_TAKE('t.take_id') },
  { table: 'take_grade_cache', clear: 'TRUE', where: LIVE_TAKE('t.take_id') },
  { table: 'take_proposals', clear: 'TRUE', where: 'TRUE' },
  { table: 'take_nudge_log', clear: 'TRUE', where: `t.take_id IS NULL OR ${LIVE_TAKE('t.take_id')}` },
  { table: 'take_purges', clear: 'TRUE', where: 'TRUE' },
  { table: 'trust_proposals', clear: "target_table = 'takes'",
    where: `t.target_table = 'takes' AND ${LIVE_TAKE('t.target_id')} AND (t.related_table IS NULL OR t.related_table = 'facts' OR (t.related_table = 'takes' AND ${LIVE_TAKE('t.related_id')}))` },
  { table: 'write_gate_receipts', newId: true, clear: "target_table = 'takes'", where: `t.target_table = 'takes' AND ${LIVE_TAKE(NUMERIC_ID('t.target_id'))}` },
];

/** The column names both databases have, in the target's order. */
async function sharedColumns(source: BrainEngine, target: BrainEngine, table: string): Promise<string[]> {
  const sql = `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position`;
  const has = new Set((await source.executeRaw<{ column_name: string }>(sql, [table])).map(c => c.column_name));
  return (await target.executeRaw<{ column_name: string }>(sql, [table])).map(c => c.column_name).filter(c => has.has(c));
}

/** The declared size of a table's vector column, such as 1536. */
async function vectorSize(engine: BrainEngine): Promise<string | null> {
  const [row] = await engine.executeRaw<{ type: string }>(
    `SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = to_regclass('takes') AND attname = 'embedding' AND NOT attisdropped`);
  return row?.type.match(/\((\d+)\)/)?.[1] ?? null;
}

const parsed = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T;

async function readRows(source: BrainEngine, table: string, pages: readonly string[], where: string, tail: string, params: unknown[] = []): Promise<SourceRow[]> {
  const refs = pages.map(c => `'${c}', ${PAGE_COORDS(`t.${c}`)}`).join(', ');
  const rows = await source.executeRaw<{ key: string; row: string; pages: unknown }>(
    `SELECT COALESCE(to_jsonb(t)->>'id', to_jsonb(t)->>'take_id', to_jsonb(t)->>'take_row_num', '?') AS key, to_jsonb(t)::text AS row, jsonb_build_object(${refs})::text AS pages
       FROM ${table} t WHERE ${where} ${tail}`, params);
  return rows.map(r => ({ key: r.key, row: r.row, pages: parsed(r.pages) }));
}

/**
 * Copies takes, everything recorded against them and every `needs_rederive` hold in one target transaction, so the
 * target never holds a take without the hold or the owner-only mark that hides it (#13003). Take ids are kept, because
 * facts and several tables below refer to them by id; page ids are looked up again by source and slug. A re-run replaces
 * what an earlier run copied.
 */
export async function copyMigrationTakes(source: BrainEngine, target: BrainEngine, onRow?: () => void): Promise<MigrateTakesResult> {
  const result: MigrateTakesResult = { copied: 0, linked: 0, on_deleted_pages: 0, embeddings_dropped: 0, failed: [] };
  try {
    await target.transaction(async tx => {
      if ((await sharedColumns(source, tx, 'takes')).length > 0) await copyTakes(source, tx, result, onRow);
      await copyMigrationNeedsRederive(source, tx);
    });
  } catch (error) {
    rethrowCapabilityRefusal(error);
    if (!(error instanceof RowRefused)) throw error;
    const failure = classifyItemFailure(error.refusal);
    if (failure.scope === 'run') throw error.refusal;
    return { ...result, copied: 0, linked: 0, embeddings_dropped: 0, failed: [{ row: error.row, code: failure.code, reason: failure.message.slice(0, 500) }] };
  }
  return result;
}

async function copyTakes(source: BrainEngine, tx: BrainEngine, result: MigrateTakesResult, onRow?: () => void): Promise<void> {
  const pageIds = new Map((await tx.executeRaw<{ id: number; source_id: string; slug: string }>('SELECT id, source_id, slug FROM pages WHERE deleted_at IS NULL'))
    .map(p => [JSON.stringify([p.source_id, p.slug]), Number(p.id)]));

  const insert = async (table: string, cols: readonly string[], row: SourceRow, extra: Record<string, unknown> = {}) => {
    const name = `${table} id ${row.key}`;
    const set: Record<string, unknown> = { ...extra };
    for (const [column, page] of Object.entries(row.pages)) {
      set[column] = page && pageIds.get(JSON.stringify(page));
      if (set[column] == null) throw new RowRefused(name, new Error(`its page ${page ? `${page[0]}/${page[1]}` : ''} isn't in the target brain`));
    }
    const list = cols.map(c => `"${c}"`).join(', ');
    try {
      await tx.executeRaw(`INSERT INTO ${table} (${list}) SELECT ${list} FROM jsonb_populate_record(NULL::${table}, $1::text::jsonb || $2::text::jsonb)`, [row.row, JSON.stringify(set)]);
    } catch (error) { // capability-refusal-ok: rethrown with the row it belongs to; copyMigrationTakes rethrows a refusal
      rethrowCapabilityRefusal(error);
      throw new RowRefused(name, error);
    }
    onRow?.();
  };
  const bumpId = (table: string) => tx.executeRaw(
    `SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT COALESCE(MAX(id), 0) + 1 FROM ${table}), false)`);

  for (const { table, clear } of LINKED_TABLES) {
    if ((await sharedColumns(tx, tx, table)).length > 0) await tx.executeRaw(`DELETE FROM ${table} WHERE ${clear}`);
  }
  await tx.executeRaw('DELETE FROM takes');

  const takeCols = await sharedColumns(source, tx, 'takes');
  const [sourceSize, targetSize] = [await vectorSize(source), await vectorSize(tx)];
  const dropVector = sourceSize !== targetSize;
  const noVector = { embedding: null, embedded_at: null, embedding_model: null, embedded_text_hash: null };
  await withTrustBackfill(tx, () => withTrustPromotion(tx, 'user_confirmed', async () => {
    for (let after = '0';;) {
      const rows = await readRows(source, 'takes', ['page_id'], 't.id > $1::bigint AND EXISTS (SELECT 1 FROM pages p WHERE p.id = t.page_id AND p.deleted_at IS NULL)', 'ORDER BY t.id LIMIT 200', [after]);
      if (rows.length === 0) break;
      for (const row of rows) {
        const drop = dropVector && !/"embedding": ?null/.test(row.row);
        await insert('takes', takeCols, row, drop ? noVector : {});
        if (drop) result.embeddings_dropped++;
        result.copied++;
      }
      after = rows[rows.length - 1]!.key;
    }
  }));
  await bumpId('takes');
  const [left] = await source.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.deleted_at IS NOT NULL');
  result.on_deleted_pages = Number(left?.n ?? 0);

  for (const { table, where, pages = [], newId } of LINKED_TABLES) {
    const cols = (await sharedColumns(source, tx, table)).filter(c => !(newId && c === 'id'));
    if (cols.length === 0) continue;
    for (const row of await readRows(source, table, pages, where, cols.includes('id') ? 'ORDER BY t.id' : '')) {
      await insert(table, cols, row);
      result.linked++;
    }
    if (cols.includes('id')) await bumpId(table);
  }
  result.linked += await copyTakeLineage(source, tx, pageIds);
  await copyOwnerOnlyMarks(source, tx);
}

type EndpointRef = [source: string, slug: string, date?: string, summary?: string, origin?: string] | null;

/** What each take was derived from, and what was derived from it: a later purge walks these edges to hide the take. */
async function copyTakeLineage(source: BrainEngine, tx: BrainEngine, pageIds: ReadonlyMap<string, number>): Promise<number> {
  if ((await sharedColumns(source, tx, 'derivation_inputs')).length === 0) return 0;
  const endpoint = (side: 'derived' | 'input') => `CASE d.${side}_table
      WHEN 'pages' THEN ${PAGE_COORDS(NUMERIC_ID(`d.${side}_id`))}
      WHEN 'timeline_entries' THEN (SELECT jsonb_build_array(p.source_id, p.slug, te.date::text, te.summary, te.source) FROM timeline_entries te JOIN pages p ON p.id = te.page_id
        WHERE te.id = ${NUMERIC_ID(`d.${side}_id`)} AND p.deleted_at IS NULL) END`;
  const takeKept = (side: 'derived' | 'input') => `(d.${side}_table <> 'takes' OR ${LIVE_TAKE(NUMERIC_ID(`d.${side}_id`))})`;
  const edges = await source.executeRaw<{ derived_table: string; derived_id: string; input_table: string; input_id: string; source_id: string | null; created_at: string; derived: unknown; input: unknown }>(
    `SELECT d.derived_table, d.derived_id, d.input_table, d.input_id, d.source_id, d.created_at::text AS created_at, (${endpoint('derived')})::text AS derived, (${endpoint('input')})::text AS input
       FROM derivation_inputs d WHERE 'takes' IN (d.derived_table, d.input_table) AND ${takeKept('derived')} AND ${takeKept('input')}`);

  const resolve = async (table: string, id: string, raw: unknown): Promise<string | null> => {
    if (table !== 'pages' && table !== 'timeline_entries') return id;
    const ref = raw == null ? null : parsed<EndpointRef>(raw);
    const pageId = ref && pageIds.get(JSON.stringify(ref.slice(0, 2)));
    if (!ref || pageId == null) return null;
    if (table === 'pages') return String(pageId);
    const [entry] = await tx.executeRaw<{ id: string }>(
      `SELECT id::text AS id FROM timeline_entries WHERE page_id = $1 AND date = $2::text::date AND md5(summary) = md5($3) AND source = $4 LIMIT 1`, [pageId, ref[2], ref[3], ref[4]]);
    return entry?.id ?? null;
  };
  let copied = 0;
  for (const edge of edges) {
    const derived = await resolve(edge.derived_table, edge.derived_id, edge.derived);
    const input = await resolve(edge.input_table, edge.input_id, edge.input);
    if (derived == null || input == null) continue;
    await tx.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id, source_id, created_at)
      VALUES ($1, $2, $3, $4, $5, $6::text::timestamptz) ON CONFLICT DO NOTHING`, [edge.derived_table, derived, edge.input_table, input, edge.source_id, edge.created_at]);
    copied++;
  }
  return copied;
}

/**
 * A take that is owner-only on the source stays owner-only on the target. The source decides, because the target lacks
 * the page marks and most of the lineage that says so; a take whose page is still owner-only over there needs no mark.
 */
async function copyOwnerOnlyMarks(source: BrainEngine, tx: BrainEngine): Promise<void> {
  const [schema] = await source.executeRaw<{ present: boolean }>("SELECT to_regprocedure('gbrain_owner_only_lineage(text,bigint)') IS NOT NULL AS present");
  if (!schema?.present) return;
  const [brain] = await source.executeRaw<{ held: boolean }>('SELECT gbrain_owner_only_lineage() AS held');
  if (!brain?.held) return;
  const rows = await source.executeRaw<{ id: string; own: boolean }>(
    `SELECT id::text AS id, own FROM (
       SELECT t.id, gbrain_owner_only_lineage('takes', t.id) AS own, gbrain_owner_only_lineage('pages', t.page_id) AS page
         FROM takes t JOIN pages p ON p.id = t.page_id AND p.deleted_at IS NULL) q WHERE own OR page`);
  await tx.executeRaw('SELECT gbrain_owner_only_hold()');
  await tx.executeRaw(
    `INSERT INTO owner_only_marks (row_table, row_id)
     SELECT 'takes', t.id::text FROM jsonb_to_recordset($1::text::jsonb) AS r(id bigint, own boolean) JOIN takes t ON t.id = r.id
      WHERE r.own OR NOT gbrain_owner_only_lineage('pages', t.page_id)
     ON CONFLICT (row_table, row_id) DO NOTHING`, [JSON.stringify(rows)]);
}

/** Prints the row that stopped the takes copy, sets the exit verdict and returns how many failed (0 or 1). */
export function reportTakesFailure(result: MigrateTakesResult): number {
  for (const f of result.failed) {
    console.error(`\nNo takes were copied: the target refused ${f.row} (${f.code}): ${f.reason}`);
    console.error('The active engine was NOT switched. Fix that row on the current brain, then re-run `gbrain migrate`; takes are copied again from the start.');
    setCliExitVerdict(1);
  }
  return result.failed.length;
}

export function takesSummary(result: MigrateTakesResult): string {
  const notes = [
    result.failed.length > 0 ? 'FAILED, none copied' : '',
    result.linked > 0 ? `with ${result.linked} linked row(s)` : '',
    result.on_deleted_pages > 0 ? `${result.on_deleted_pages} on deleted pages not copied` : '',
    result.embeddings_dropped > 0 ? `${result.embeddings_dropped} embedding(s) dropped, so run a re-embed on the target` : '',
  ].filter(Boolean).join('; ');
  return notes ? `${result.copied} (${notes})` : String(result.copied);
}
