/**
 * `gbrain_repair.set_aside`: the rows a repair of a main table (table-rules.ts) could not leave in their table, as JSON, with
 * the reason. Nobody but the database's owner can read it. It is outside the schema the table inventories cover, so what an
 * ordered purge, a removed source and a move to another engine have to do with it stands here (purged claims: kept-claims.ts).
 * `page_ids` are the pages a row belongs to that existed when it was set aside, live or as a kept copy. Once one of them
 * is in neither place any more, an order erased it and the row goes too. A row whose page was gone before has none.
 * A copy forgets its page's number when it moves to another engine; its own number, which it keeps, then stands there as a negative one.
 * `source_ids` are the sources those pages are in, or were in last; without a page, the one the row itself names.
 */
import type { BrainEngine } from './engine.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;
/** Its name in a purge's receipt. */
export const SET_ASIDE = 'gbrain_repair.set_aside';
const PRIVATE_ROLES = ['anon', 'authenticated', 'service_role'];
/** The fields that hold a page's number. */
const PAGE_FIELDS = ['page_id', 'event_page_id', 'from_page_id', 'to_page_id', 'origin_page_id', 'synthesis_page_id', 'take_page_id'];
const PAGE_THERE = (id: string) => `(EXISTS (SELECT 1 FROM pages p WHERE p.id = ${id}) OR EXISTS (SELECT 1 FROM kept_pages k WHERE k.page_id = ${id} AND ${id} <> 0) OR EXISTS (SELECT 1 FROM kept_pages k WHERE k.id = -(${id})))`;
/** The sources of the row `s`, if it belongs to these pages. */
const SOURCES = (pages: string) => `ARRAY(SELECT DISTINCT x.source_id FROM (SELECT COALESCE((SELECT p.source_id FROM pages p WHERE p.id = n.id),
    (SELECT k.source_id FROM kept_pages k WHERE k.page_id = n.id AND n.id <> 0 OR k.id = -n.id ORDER BY k.id DESC LIMIT 1)) AS source_id FROM unnest(${pages}) AS n(id)
  UNION ALL SELECT s.row_data->>'source_id' WHERE ${pages} = '{}') x WHERE x.source_id IS NOT NULL ORDER BY 1)`;

export async function openSetAside(tx: BrainEngine): Promise<void> {
  await tx.executeRaw('CREATE SCHEMA IF NOT EXISTS gbrain_repair');
  await tx.executeRaw(`CREATE TABLE IF NOT EXISTS gbrain_repair.set_aside (id bigserial PRIMARY KEY, set_aside_at timestamptz NOT NULL DEFAULT now(), table_name text NOT NULL, why text NOT NULL, row_data jsonb NOT NULL, source_ids text[] NOT NULL DEFAULT '{}', page_ids bigint[] NOT NULL DEFAULT '{}', copied_by text)`);
  await tx.executeRaw('CREATE INDEX IF NOT EXISTS idx_set_aside_pages ON gbrain_repair.set_aside USING gin (page_ids)');
  await tx.executeRaw('ALTER TABLE gbrain_repair.set_aside ENABLE ROW LEVEL SECURITY');
  const roles = await tx.executeRaw<{ name: string }>('SELECT quote_ident(rolname) AS name FROM pg_roles WHERE rolname = ANY($1::text[])', [PRIVATE_ROLES]);
  for (const name of ['PUBLIC', ...roles.map(role => role.name)]) {
    await tx.executeRaw(`REVOKE ALL ON SCHEMA gbrain_repair FROM ${name}`);
    await tx.executeRaw(`REVOKE ALL ON gbrain_repair.set_aside FROM ${name}`);
  }
}

/** Notes the pages and the source of every row this transaction set aside, where they can still be told. */
export async function nameSetAsidePages(tx: Sql): Promise<void> {
  await tx.executeRaw(`UPDATE gbrain_repair.set_aside s SET page_ids = ARRAY(SELECT DISTINCT n.id FROM unnest($1::text[]) AS f(name)
      CROSS JOIN LATERAL (SELECT CASE WHEN s.row_data->>f.name ~ '^[0-9]{1,18}$' THEN (s.row_data->>f.name)::bigint END AS id) n WHERE ${PAGE_THERE('n.id')}) WHERE s.set_aside_at = now()`, [PAGE_FIELDS]);
  await tx.executeRaw(`UPDATE gbrain_repair.set_aside s SET source_ids = ${SOURCES('s.page_ids')} WHERE s.set_aside_at = now()`);
}

/** `closed`: it is there, and this database role may not change it. Asked in the catalog, because naming a table in a closed schema is an error that ends the transaction. */
export async function setAsideAccess(engine: Sql): Promise<'none' | 'closed' | 'open'> {
  const [found] = await engine.executeRaw<{ open: boolean }>(`SELECT has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') AND has_table_privilege(c.oid, 'UPDATE') AND has_table_privilege(c.oid, 'DELETE') AND NOT row_security_active(c.oid) AS open
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'gbrain_repair' AND c.relname = 'set_aside'`);
  return !found ? 'none' : found.open ? 'open' : 'closed';
}
export const hasSetAside = async (engine: Sql): Promise<boolean> => await setAsideAccess(engine) === 'open';

/** How many rows earlier repairs put there. */
export async function setAsideRows(engine: Sql): Promise<number> {
  return await hasSetAside(engine) ? Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM gbrain_repair.set_aside'))[0]?.n ?? 0) : 0;
}

const PAGE_ERASED = `EXISTS (SELECT 1 FROM unnest(s.page_ids) AS n(id) WHERE NOT ${PAGE_THERE('n.id')})`;
/** The rows of those of the pages `$1` that are gone, also from the copies. */
export const SET_ASIDE_OF_ERASED_SQL = `FROM gbrain_repair.set_aside s WHERE s.page_ids && $1::bigint[] AND ${PAGE_ERASED}`;

/** The sources of these pages' rows, worked out again: a page moved, came back from a copy, or has one place less. */
const sourcesAgain = (tx: Sql, pageIds: readonly number[]) => tx.executeRaw(`UPDATE gbrain_repair.set_aside s SET source_ids = ${SOURCES('s.page_ids')} WHERE s.page_ids && $1::bigint[]`, [[...pageIds]]);

/** Called after every step that erases these pages, or copies of them, for good. */
export async function dropSetAsideOfErased(tx: Sql, pageIds: readonly number[]): Promise<number> {
  if (!pageIds.length || !await hasSetAside(tx)) return 0;
  const gone = (await tx.executeRaw(`DELETE ${SET_ASIDE_OF_ERASED_SQL} RETURNING 1`, [[...pageIds]])).length;
  await sourcesAgain(tx, pageIds);
  return gone;
}

/**
 * A page brought back from its copy has a new number. Where its old one is still there (the page was brought back before, or
 * has another copy), each of the two gets the row, so that erasing one leaves it to the other.
 */
export async function renumberSetAside(tx: Sql, kept: { id: number; page_id: number }, to: number): Promise<void> {
  if (!await hasSetAside(tx)) return;
  const renumbered = 'array_replace(s.page_ids, $1::bigint, $2::bigint)', rows = 's.page_ids && ARRAY[$1::bigint]';
  const renumber = `UPDATE gbrain_repair.set_aside s SET page_ids = ${renumbered} WHERE ${rows}`;
  await tx.executeRaw(renumber, [-kept.id, to]);
  if (kept.page_id && kept.page_id !== to) {
    const [{ there }] = await tx.executeRaw<{ there: boolean }>(`SELECT ${PAGE_THERE('$1::bigint')} AS there`, [kept.page_id]) as [{ there: boolean }];
    await tx.executeRaw(there ? `INSERT INTO gbrain_repair.set_aside (set_aside_at, table_name, why, row_data, copied_by, page_ids)
      SELECT s.set_aside_at, s.table_name, s.why, s.row_data, s.copied_by, ${renumbered} FROM gbrain_repair.set_aside s WHERE ${rows} ORDER BY s.id` : renumber, [kept.page_id, to]);
  }
  await sourcesAgain(tx, [kept.page_id, to]);
}

/** The rows `s` of a source, for the claims purged in it, and those nobody knows the source of. */
export const setAsideOfSourceSql = (source: string) => `(${source} = ANY(s.source_ids) OR s.source_ids = '{}')`;

/** Called once a page is in another source: its rows are of that one now. */
export async function moveSetAside(tx: Sql, pageId: number): Promise<void> {
  if (await hasSetAside(tx)) await sourcesAgain(tx, [pageId]);
}

/** Called once a source and its pages are gone: it takes its rows along, also those that belong to a page of another source too, as their links do. */
export async function dropSetAsideOfSource(tx: Sql, sourceId: string): Promise<void> {
  if (await hasSetAside(tx)) await tx.executeRaw(`DELETE FROM gbrain_repair.set_aside s WHERE $1 = ANY(s.source_ids) OR ${PAGE_ERASED}`, [sourceId]);
}

/**
 * Carries the rows to the brain a migration builds. They get new numbers there, because that brain may hold rows of its own,
 * and a repeated copy of one run replaces the first. A page is found there by its name, because it can have a new number,
 * and a copy by its own number: a row whose page is there only as copies is written once for each of them.
 */
export async function copySetAsideRows(source: BrainEngine, target: BrainEngine, runId: string): Promise<number> {
  const total = await setAsideRows(source);
  if (!total) return 0;
  await target.transaction(async tx => {
    await openSetAside(tx);
    await tx.executeRaw('DELETE FROM gbrain_repair.set_aside WHERE copied_by = $1', [runId]);
    let copied = 0;
    for (let after = '0'; ;) {
      const batch = await source.executeRaw<{ id: string; pages: string[] }>(`SELECT s.id::text AS id, s.set_aside_at::text AS at, s.table_name, s.why, s.row_data::text AS data, s.source_ids,
          ARRAY(SELECT CASE WHEN p.id IS NOT NULL THEN jsonb_build_array(jsonb_build_object('id', p.id, 'source_id', p.source_id, 'slug', p.slug))
            ELSE COALESCE((SELECT jsonb_agg(jsonb_build_object('id', -k.id, 'source_id', k.source_id) ORDER BY k.id) FROM kept_pages k WHERE k.page_id = n.id AND n.id <> 0), jsonb_build_array(jsonb_build_object('id', n.id, 'source_id', (SELECT k.source_id FROM kept_pages k WHERE k.id = -n.id)))) END FROM unnest(s.page_ids) AS n(id) LEFT JOIN pages p ON p.id = n.id)::text[] AS pages
        FROM gbrain_repair.set_aside s WHERE s.id > $1::text::bigint ORDER BY s.id LIMIT 200`, [after]);
      if (!batch.length) break;
      const rows = batch.flatMap(({ pages, ...row }) => pages.reduce<unknown[][]>((sets, names) => sets.flatMap(set => (JSON.parse(names) as unknown[]).map(name => [...set, name])), [[]]).map(names => ({ ...row, pages: names })));
      await tx.executeRaw(`INSERT INTO gbrain_repair.set_aside (set_aside_at, table_name, why, row_data, source_ids, page_ids, copied_by)
        SELECT r."at"::timestamptz, r.table_name, r.why, r.data::jsonb, CASE WHEN r.pages = '[]' THEN r.source_ids ELSE ARRAY(SELECT DISTINCT o.page->>'source_id' FROM jsonb_array_elements(r.pages) AS o(page) WHERE o.page->>'source_id' IS NOT NULL ORDER BY 1) END,
          ARRAY(SELECT COALESCE(p.id, (o.page->>'id')::bigint) FROM jsonb_array_elements(r.pages) AS o(page) LEFT JOIN pages p ON p.source_id = o.page->>'source_id' AND p.slug = o.page->>'slug'), $2 FROM jsonb_to_recordset($1::text::jsonb) AS r("at" text, table_name text, why text, data text, source_ids text[], pages jsonb)`, [JSON.stringify(rows), runId]);
      copied += batch.length;
      after = batch[batch.length - 1]!.id;
    }
    if (copied !== total) throw new Error(`gbrain_repair.set_aside holds ${total} row(s), but ${copied} were copied`);
  });
  return total;
}
