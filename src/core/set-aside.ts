/**
 * `gbrain_repair.set_aside`: the rows a repair of a main table (table-rules.ts) could not leave in their table, as JSON, with
 * the reason. Nobody but the database's owner can read it. It is outside the schema the table inventories cover, so what an
 * ordered purge, a removed source and a move to another engine have to do with it stands here (purged claims: kept-claims.ts).
 */
import type { BrainEngine } from './engine.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;
/** Its name in a purge's receipt. */
export const SET_ASIDE = 'gbrain_repair.set_aside';
const PRIVATE_ROLES = ['anon', 'authenticated', 'service_role'];
/** The fields that hold a page's number, the row's own page first. */
const PAGE_FIELDS = ['page_id', 'event_page_id', 'from_page_id', 'to_page_id', 'origin_page_id', 'synthesis_page_id', 'take_page_id'];

export async function openSetAside(tx: BrainEngine): Promise<void> {
  await tx.executeRaw('CREATE SCHEMA IF NOT EXISTS gbrain_repair');
  await tx.executeRaw(`CREATE TABLE IF NOT EXISTS gbrain_repair.set_aside (id bigserial PRIMARY KEY, set_aside_at timestamptz NOT NULL DEFAULT now(), table_name text NOT NULL, why text NOT NULL, row_data jsonb NOT NULL, source_id text, copied_by text)`);
  await tx.executeRaw('ALTER TABLE gbrain_repair.set_aside ENABLE ROW LEVEL SECURITY');
  const roles = await tx.executeRaw<{ name: string }>('SELECT quote_ident(rolname) AS name FROM pg_roles WHERE rolname = ANY($1::text[])', [PRIVATE_ROLES]);
  for (const name of ['PUBLIC', ...roles.map(role => role.name)]) {
    await tx.executeRaw(`REVOKE ALL ON SCHEMA gbrain_repair FROM ${name}`);
    await tx.executeRaw(`REVOKE ALL ON gbrain_repair.set_aside FROM ${name}`);
  }
}

/** Notes the source of every row this transaction set aside, where the row or a page it names still tells. */
export async function nameSetAsideSources(tx: Sql): Promise<void> {
  await tx.executeRaw(`UPDATE gbrain_repair.set_aside s SET source_id = COALESCE(s.row_data->>'source_id', (SELECT p.source_id FROM unnest($1::text[]) WITH ORDINALITY AS f(name, n)
      JOIN pages p ON p.id = CASE WHEN s.row_data->>f.name ~ '^[0-9]{1,9}$' THEN (s.row_data->>f.name)::integer END ORDER BY f.n LIMIT 1))
    WHERE s.set_aside_at = now() AND s.source_id IS NULL`, [PAGE_FIELDS]);
}

export async function hasSetAside(engine: Sql): Promise<boolean> {
  const [there] = await engine.executeRaw<{ there: boolean }>(`SELECT to_regclass('gbrain_repair.set_aside') IS NOT NULL AND has_schema_privilege(to_regnamespace('gbrain_repair'), 'USAGE') AS there`);
  return there?.there === true;
}

/** How many rows earlier repairs put there. */
export async function setAsideRows(engine: Sql): Promise<number> {
  return await hasSetAside(engine) ? Number((await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM gbrain_repair.set_aside'))[0]?.n ?? 0) : 0;
}

/** The rows that belong to one of the pages `$2`, for source `$1`. A row whose source nobody knows is any source's. */
export const SET_ASIDE_OF_PAGES_SQL = `FROM gbrain_repair.set_aside s WHERE (s.source_id IS NULL OR s.source_id = $1) AND EXISTS (SELECT 1 FROM unnest(ARRAY[${PAGE_FIELDS.map(name => `'${name}'`).join(', ')}]) AS f WHERE s.row_data->>f = ANY($2::text[]))`;

/** An ordered purge of pages takes their rows from here too. */
export async function dropSetAsideOfPages(tx: Sql, sourceId: string, pageIds: readonly number[]): Promise<number> {
  return pageIds.length && await hasSetAside(tx) ? (await tx.executeRaw(`DELETE ${SET_ASIDE_OF_PAGES_SQL} RETURNING 1`, [sourceId, pageIds.map(String)])).length : 0;
}

/** A removed source takes its rows along. */
export async function dropSetAsideOfSource(tx: Sql, sourceId: string): Promise<void> {
  if (await hasSetAside(tx)) await tx.executeRaw('DELETE FROM gbrain_repair.set_aside WHERE source_id = $1', [sourceId]);
}

/**
 * Carries the rows to the brain a migration builds. They get new numbers there, because that brain may hold rows of its own,
 * and a repeated copy of one run replaces the first.
 */
export async function copySetAsideRows(source: BrainEngine, target: BrainEngine, runId: string): Promise<number> {
  const total = await setAsideRows(source);
  if (!total) return 0;
  await target.transaction(async tx => {
    await openSetAside(tx);
    await tx.executeRaw('DELETE FROM gbrain_repair.set_aside WHERE copied_by = $1', [runId]);
    let copied = 0;
    for (let after = '0'; ;) {
      const batch = await source.executeRaw<{ id: string }>(`SELECT s.id::text AS id, s.set_aside_at::text AS at, s.table_name, s.why, s.row_data::text AS data, s.source_id
        FROM gbrain_repair.set_aside s WHERE s.id > $1::text::bigint ORDER BY s.id LIMIT 200`, [after]);
      if (!batch.length) break;
      await tx.executeRaw(`INSERT INTO gbrain_repair.set_aside (set_aside_at, table_name, why, row_data, source_id, copied_by)
        SELECT r."at"::timestamptz, r.table_name, r.why, r.data::jsonb, r.source_id, $2 FROM jsonb_to_recordset($1::text::jsonb) AS r("at" text, table_name text, why text, data text, source_id text)`, [JSON.stringify(batch), runId]);
      copied += batch.length;
      after = batch[batch.length - 1]!.id;
    }
    if (copied !== total) throw new Error(`gbrain_repair.set_aside holds ${total} row(s), but ${copied} were copied`);
  });
  return total;
}
