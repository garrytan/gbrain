/** The kept copies of deleted pages (core/persistence/kept-pages.ts) in the page-by-page engine copy; graduation carries the two tables as they are. */
import type { BrainEngine } from '../core/engine.ts';
import { countKeptPages } from '../core/persistence/kept-pages.ts';

const BATCH = 50;

/**
 * Replaces the target's copies with the source's and returns how many there are. Pages get new ids on the target, so a copy
 * forgets its page's id and what the page was made from, and a page that was made from others comes back closed.
 */
export async function copyMigrationKeptPages(source: BrainEngine, target: BrainEngine): Promise<number> {
  await target.executeRaw('DELETE FROM kept_pages');
  if (!await countKeptPages(source)) return 0;
  const kept = await source.executeRaw<{ row: string }>(`SELECT (to_jsonb(k) || jsonb_build_object('page_id', 0, 'closed', k.closed OR made.made, 'limited', k.limited OR made.made))::text AS row
    FROM kept_pages k CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM kept_page_rows r WHERE r.kept_id = k.id AND r.tbl = 'derivation_inputs') AS made) made ORDER BY k.id`);
  await target.transaction(async tx => {
    for (const { row } of kept) await tx.executeRaw('INSERT INTO kept_pages SELECT r.* FROM jsonb_populate_record(NULL::kept_pages, $1::text::jsonb) r', [row]);
    for (let after = 0; ;) {
      const rows = await source.executeRaw<{ id: number; row: string }>(`SELECT id, to_jsonb(r)::text AS row FROM kept_page_rows r WHERE id > $1 AND tbl <> 'derivation_inputs' ORDER BY id LIMIT ${BATCH}`, [after]);
      for (const { row } of rows) await tx.executeRaw('INSERT INTO kept_page_rows SELECT r.* FROM jsonb_populate_record(NULL::kept_page_rows, $1::text::jsonb) r', [row]);
      if (rows.length < BATCH) break;
      after = Number(rows.at(-1)!.id);
    }
    for (const table of ['kept_pages', 'kept_page_rows']) await tx.executeRaw(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), (SELECT COALESCE(max(id), 0) + 1 FROM ${table}), false)`);
  });
  return kept.length;
}
