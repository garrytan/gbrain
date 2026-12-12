/**
 * SQL of failback's copy-back and loss list (src/core/engine-swap/failback-copy.ts, failback-read.ts). The copy
 * writes the Rust engine's rows into the old primary through these statements; each takes the executor it runs on
 * (the graduation transaction handle, or the primary itself for the schema probes) and binds every value.
 *
 * The only spliced text is a table name from `UPSERT_TABLES`, a cast from `CAST_SQL`, and double-quoted column names
 * (`quoteIdentifier`, a vetted builder), all closed or constant. The statement text and bind order are the donor's.
 */
import type { BrainEngine } from '../engine.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import { joinFragments, renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export type FailbackExec = Pick<BrainEngine, 'executeRaw'>;

/** The tables `upsertRowsById` writes: the closed set of table names it may splice. */
const UPSERT_TABLES = { takes: 'takes', files: 'files', facts: 'facts', open_loops: 'open_loops' } as const;
export type UpsertTable = keyof typeof UPSERT_TABLES;

/** The casts a bound value takes in an upsert: JSON text to jsonb, vector text to the primary's vector type. */
const CAST_SQL = { jsonb: '::text::jsonb', vector: '::text::vector', halfvec: '::text::halfvec' } as const;
export type UpsertCast = keyof typeof CAST_SQL;

const EMBEDDING_UDT_SQL = `SELECT udt_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = 'embedding'`;

/** The `udt_name` of `table.embedding` on the executor's schema, or undefined when the column is absent. */
export async function embeddingColumnUdt(exec: FailbackExec, table: string): Promise<string | undefined> {
  const [row] = await exec.executeRaw<{ udt_name: string }>(EMBEDDING_UDT_SQL, [table]);
  return row?.udt_name;
}

const LIVE_PAGE_ID_SQL = 'SELECT id FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL';

/** The id of the live page, or null when there is none. */
export async function livePageId(exec: FailbackExec, slug: string, sourceId: string): Promise<number | null> {
  const [row] = await exec.executeRaw<{ id: number }>(LIVE_PAGE_ID_SQL, [slug, sourceId]);
  return row ? Number(row.id) : null;
}

/**
 * Upserts rows by id with the listed columns (values already in column order, each row as long as `cols`), then moves
 * the id sequence above them (never back below ids it already issued). `casts` names the cast of a column's bound value.
 */
export async function upsertRowsById(
  exec: FailbackExec, table: UpsertTable, cols: readonly string[], rows: unknown[][], casts: Record<string, UpsertCast> = {},
): Promise<void> {
  if (!rows.length) return;
  if (!Object.hasOwn(UPSERT_TABLES, table)) throw new Error(`failback copy: ${String(table)} is not an upsert table`);
  const name = UPSERT_TABLES[table];
  const columns = joinFragments(cols.map(c => sqlFragment`${trustedSql(quoteIdentifier(c))}`), ', ');
  const updates = joinFragments(
    cols.filter(c => c !== 'id').map(c => sqlFragment`${trustedSql(quoteIdentifier(c))} = EXCLUDED.${trustedSql(quoteIdentifier(c))}`), ', ');
  for (const row of rows) {
    const values = joinFragments(cols.map((c, i) => {
      const cast = casts[c];
      if (cast !== undefined && !Object.hasOwn(CAST_SQL, cast)) throw new Error(`failback copy: ${String(cast)} is not an upsert cast`);
      return cast === undefined ? sqlFragment`${row[i]}` : sqlFragment`${row[i]}${trustedSql(CAST_SQL[cast])}`;
    }), ', ');
    const { text, params } = renderFragment(
      sqlFragment`INSERT INTO ${trustedSql(name)} (${columns}) VALUES (${values}) ON CONFLICT (id) DO UPDATE SET ${updates}`);
    await exec.executeRaw(text, params);
  }
  // Only forward: a sequence that already issued ids above the surviving rows keeps its value. A setval does not roll back
  // with the transaction, so a rewind here would outlive a failed replay and hand the same ids out twice
  // (the swap's allocator advance keeps the greater mark the same way, engine-swap/verify.ts).
  // The position comes from the sequence itself (last_value and is_called; pg_sequence_last_value is NULL while is_called is
  // false, which would read an uncalled sequence at 100 as never used). The next id it issues is last_value, or last_value + 1
  // once called; it is moved only when a surviving id reaches that, and then with the three-argument setval so the next id is
  // max(id) + 1 and an uncalled sequence above the rows stays exactly where it was.
  await exec.executeRaw(`DO $failback_seq$ DECLARE s regclass := pg_get_serial_sequence('${name}', 'id')::regclass; lv bigint; ic boolean; m bigint;
    BEGIN
      EXECUTE format('SELECT last_value, is_called FROM %s', s) INTO lv, ic;
      SELECT COALESCE(MAX(id), 0) INTO m FROM ${name};
      IF m > lv OR (m = lv AND NOT ic) THEN PERFORM setval(s, m, true); END IF;
    END $failback_seq$`);
}

const DELETE_TAGS_SQL = 'DELETE FROM tags WHERE page_id = $1';
const DELETE_TIMELINE_SQL = 'DELETE FROM timeline_entries WHERE page_id = $1';
const DELETE_RAW_DATA_SQL = 'DELETE FROM raw_data WHERE page_id = $1';
const DELETE_LINKS_FROM_SQL = 'DELETE FROM links WHERE from_page_id = $1';

export async function deleteTagsOfPage(exec: FailbackExec, pageId: number): Promise<void> {
  await exec.executeRaw(DELETE_TAGS_SQL, [pageId]);
}

export async function deleteTimelineOfPage(exec: FailbackExec, pageId: number): Promise<void> {
  await exec.executeRaw(DELETE_TIMELINE_SQL, [pageId]);
}

export async function deleteRawDataOfPage(exec: FailbackExec, pageId: number): Promise<void> {
  await exec.executeRaw(DELETE_RAW_DATA_SQL, [pageId]);
}

export async function deleteLinksFromPage(exec: FailbackExec, pageId: number): Promise<void> {
  await exec.executeRaw(DELETE_LINKS_FROM_SQL, [pageId]);
}

const SET_RAW_DATA_FETCHED_AT_SQL = 'UPDATE raw_data SET fetched_at = $1::timestamptz WHERE page_id = $2 AND source = $3';

export async function setRawDataFetchedAt(exec: FailbackExec, fetchedAt: unknown, pageId: number, source: unknown): Promise<void> {
  await exec.executeRaw(SET_RAW_DATA_FETCHED_AT_SQL, [fetchedAt, pageId, source]);
}

const DELETE_TAKES_NOT_IN_SQL = 'DELETE FROM takes WHERE page_id = $1 AND NOT (id = ANY($2::bigint[]))';
const SET_TAKE_SUPERSEDED_BY_SQL = 'UPDATE takes SET superseded_by = $1 WHERE id = $2';
const DELETE_FILES_NOT_IN_SQL = 'DELETE FROM files WHERE page_id = $1 AND NOT (id = ANY($2::bigint[]))';

/** Deletes the page's takes whose id is not in `keep`. */
export async function deleteTakesNotIn(exec: FailbackExec, pageId: number, keep: number[]): Promise<void> {
  await exec.executeRaw(DELETE_TAKES_NOT_IN_SQL, [pageId, keep]);
}

export async function setTakeSupersededBy(exec: FailbackExec, supersededBy: unknown, id: unknown): Promise<void> {
  await exec.executeRaw(SET_TAKE_SUPERSEDED_BY_SQL, [supersededBy, id]);
}

/** Deletes the page's files whose id is not in `keep`. */
export async function deleteFilesNotIn(exec: FailbackExec, pageId: number, keep: number[]): Promise<void> {
  await exec.executeRaw(DELETE_FILES_NOT_IN_SQL, [pageId, keep]);
}

/** The columns of a source row the copy writes, in the donor's bind order. */
export interface FailbackSourceRow {
  id: string; name: unknown; local_path: unknown; last_commit: unknown; last_sync_at: unknown; config: string | null;
  created_at: unknown; contextual_retrieval_mode: unknown; trust_frontmatter_overrides: unknown; archived: unknown;
}

const UPSERT_SOURCE_SQL = `INSERT INTO sources (id, name, local_path, last_commit, last_sync_at, config, created_at, contextual_retrieval_mode, trust_frontmatter_overrides, archived)
          VALUES ($1, $2, $3, $4, $5::timestamptz, $6::text::jsonb, COALESCE($7::timestamptz, now()), $8, COALESCE($9, false), COALESCE($10, false))
          ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, local_path = EXCLUDED.local_path, last_commit = EXCLUDED.last_commit, last_sync_at = EXCLUDED.last_sync_at,
            config = EXCLUDED.config, contextual_retrieval_mode = EXCLUDED.contextual_retrieval_mode, trust_frontmatter_overrides = EXCLUDED.trust_frontmatter_overrides,
            archived = EXCLUDED.archived, created_at = EXCLUDED.created_at`;

export async function upsertSourceRow(exec: FailbackExec, s: FailbackSourceRow): Promise<void> {
  await exec.executeRaw(UPSERT_SOURCE_SQL, [s.id, s.name, s.local_path, s.last_commit, s.last_sync_at, s.config, s.created_at,
    s.contextual_retrieval_mode, s.trust_frontmatter_overrides, s.archived]);
}

const SET_PAGE_TIMESTAMPS_SQL = `UPDATE pages SET created_at = COALESCE($1::timestamptz, created_at), updated_at = COALESCE($2::timestamptz, updated_at),
        ingested_at = $3::timestamptz WHERE slug = $4 AND source_id = $5 AND deleted_at IS NULL`;

/** Sets the page's timestamps (a null created_at or updated_at keeps the current one). */
export async function setPageTimestamps(
  exec: FailbackExec, t: { created_at: unknown; updated_at: unknown; ingested_at: unknown }, slug: string, sourceId: string,
): Promise<void> {
  await exec.executeRaw(SET_PAGE_TIMESTAMPS_SQL, [t.created_at, t.updated_at, t.ingested_at, slug, sourceId]);
}

const SET_PAGE_DELETED_AT_SQL = 'UPDATE pages SET deleted_at = $1::timestamptz WHERE slug = $2 AND source_id = $3';

/**
 * Soft-deletes the page at the instant the Rust engine recorded (`softDeletePage` stamps now(), which would not be the delete the
 * Rust engine made). Soft delete sets nothing else on the row. The copy runs it last: every other write finds the page by its
 * live row, and a put sets deleted_at back to NULL.
 */
export async function setPageDeletedAt(exec: FailbackExec, deletedAt: unknown, slug: string, sourceId: string): Promise<void> {
  await exec.executeRaw(SET_PAGE_DELETED_AT_SQL, [deletedAt, slug, sourceId]);
}

const DELETE_FACTS_BY_ID_SQL = 'DELETE FROM facts WHERE id = ANY($1::bigint[])';
const SET_FACT_SUPERSEDED_BY_SQL = 'UPDATE facts SET superseded_by = $1 WHERE id = $2';
const OPEN_LOOP_COLUMNS_SQL = `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'open_loops' ORDER BY ordinal_position`;
const DELETE_OPEN_LOOPS_BY_ID_SQL = 'DELETE FROM open_loops WHERE id = ANY($1::bigint[])';

export async function deleteFactsById(exec: FailbackExec, ids: number[]): Promise<void> {
  await exec.executeRaw(DELETE_FACTS_BY_ID_SQL, [ids]);
}

export async function setFactSupersededBy(exec: FailbackExec, supersededBy: unknown, id: number): Promise<void> {
  await exec.executeRaw(SET_FACT_SUPERSEDED_BY_SQL, [supersededBy, id]);
}

/** The columns of `open_loops` on the executor's schema, in table order. */
export async function listOpenLoopColumns(exec: FailbackExec): Promise<Array<{ column_name: string; data_type: string }>> {
  return exec.executeRaw<{ column_name: string; data_type: string }>(OPEN_LOOP_COLUMNS_SQL);
}

export async function deleteOpenLoopsById(exec: FailbackExec, ids: number[]): Promise<void> {
  await exec.executeRaw(DELETE_OPEN_LOOPS_BY_ID_SQL, [ids]);
}

const SCHEMA_COLUMNS_SQL = `SELECT c.table_name, c.column_name FROM information_schema.columns c
       JOIN pg_class k ON k.relname = c.table_name JOIN pg_namespace n ON n.oid = k.relnamespace AND n.nspname = c.table_schema
      WHERE c.table_schema = current_schema() AND k.relkind IN ('r','p') AND NOT k.relispartition
      ORDER BY c.table_name, c.ordinal_position`;

/** Every column of every ordinary or partitioned (non-partition) table of the executor's schema, in table and column order. */
export async function listSchemaColumns(exec: FailbackExec): Promise<Array<{ table_name: string; column_name: string }>> {
  return exec.executeRaw<{ table_name: string; column_name: string }>(SCHEMA_COLUMNS_SQL);
}
