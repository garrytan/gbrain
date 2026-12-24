/** The kept copies of deleted pages (core/persistence/kept-pages.ts) in the page-by-page engine copy; graduation carries the two tables as they are. */
import type { BrainEngine } from '../core/engine.ts';
import { countKeptPages } from '../core/persistence/kept-pages.ts';

const BATCH = 50;

/**
 * Copies the source's kept copies into the target, whose own emptyRefilledTables has cleared, and returns how many there are.
 * Pages get new ids on the target, so a copy forgets every page id and what its rows were made from. A page that was made
 * from others comes back closed; a take or timeline entry that was, or that belongs to an event page, stays in its copy.
 */
export async function copyMigrationKeptPages(source: BrainEngine, target: BrainEngine): Promise<number> {
  if (!await countKeptPages(source)) return 0;
  const made = (row: string) => `EXISTS (SELECT 1 FROM kept_page_rows d WHERE d.tbl = 'derivation_inputs' AND ${row})`;
  const kept = await source.executeRaw<{ row: string }>(`SELECT (to_jsonb(k) || jsonb_build_object('page_id', 0, 'closed', k.closed OR made.made, 'limited', k.limited OR made.made))::text AS row
    FROM kept_pages k CROSS JOIN LATERAL (SELECT ${made("d.kept_id = k.id AND d.data->>'derived_table' = 'pages'")} AS made) made ORDER BY k.id`);
  // A row made only from its own page is as open as that page.
  const data = `r.data || CASE r.tbl WHEN 'links' THEN '{"from_page_id": null, "to_page_id": null, "origin_page_id": null}'::jsonb WHEN 'link_transitions' THEN '{"from_page_id": null, "to_page_id": null, "origin_page_id": null}'::jsonb
      WHEN 'timeline_entries' THEN '{"event_page_id": null}'::jsonb WHEN 'erased_claims' THEN '{"page": null}'::jsonb WHEN 'now_at' THEN '{"page": null}'::jsonb ELSE '{}'::jsonb END
    || CASE WHEN r.data->>'event_page_id' IS NOT NULL AND r.tbl = 'timeline_entries' OR r.tbl IN ('takes', 'timeline_entries')
      AND ${made("d.kept_id = r.kept_id AND d.data->>'derived_table' = r.tbl AND d.data->>'derived_id' = r.data->>'id' AND NOT (d.data->>'input_table' = 'pages' AND d.data->>'input_id' = r.data->>'page_id')")}
      THEN '{"kept_hidden": true}'::jsonb ELSE '{}'::jsonb END`;
  await target.transaction(async tx => {
    for (const { row } of kept) await tx.executeRaw('INSERT INTO kept_pages SELECT r.* FROM jsonb_populate_record(NULL::kept_pages, $1::text::jsonb) r', [row]);
    for (let after = 0; ;) {
      const rows = await source.executeRaw<{ id: number; row: string }>(`SELECT r.id, (to_jsonb(r) || jsonb_build_object('data', ${data}))::text AS row FROM kept_page_rows r WHERE r.id > $1 AND r.tbl NOT IN ('derivation_inputs', 'erased_refs') ORDER BY r.id LIMIT ${BATCH}`, [after]);
      for (const { row } of rows) await tx.executeRaw('INSERT INTO kept_page_rows SELECT r.* FROM jsonb_populate_record(NULL::kept_page_rows, $1::text::jsonb) r', [row]);
      if (rows.length < BATCH) break;
      after = Number(rows.at(-1)!.id);
    }
    for (const table of ['kept_pages', 'kept_page_rows']) await tx.executeRaw(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT COALESCE(max(id), 0) + 1 FROM ${table}), false)`);
  });
  return kept.length;
}
