import { COPIED, KEPT_WITH_PAGE, KEPT_WITH_ROW } from '../../src/core/brain-copy/tables.ts';
import type { BrainEngine } from '../../src/core/engine.ts';

/** `undo` is null for a row that was deleted. */
export interface AnyChange { table: string; what: string; undo: (() => Promise<unknown>) | null }

/** Changes or deletes some row of any table that a copy has, or hides one until it's made again. The same seed on the same brain does the same. */
export async function changesOfAnyRow(engine: BrainEngine, seed: number): Promise<{ below: (n: number) => number; change: () => Promise<AnyChange> }> {
  let state = seed;
  const below = (n: number) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
  // A text that is stored in pieces is damaged without one of them, and then nothing can be read.
  const tables = [...COPIED, ...Object.keys(KEPT_WITH_PAGE), ...KEPT_WITH_ROW].filter(t => t !== 'page_segment_texts' && t !== 'page_body_manifest');
  const columns = await engine.executeRaw<{ t: string; c: string; type: string }>(`SELECT c.relname AS t, a.attname AS c, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = '' ORDER BY 1, a.attnum`, [tables]);
  // A row that is changed gets another place, and whoever wants to undo an older change looks for it there.
  const moved = new Map<string, string>();
  const change = async (): Promise<AnyChange> => {
    for (;;) {
      if (below(8) === 0) {
        const of = ['pages', 'facts', 'takes', 'timeline_entries'][below(4)]!;
        const [row] = await engine.executeRaw<{ id: string }>(`INSERT INTO needs_rederive (derived_table, derived_id, reason) SELECT $1, id::text, 'test' FROM "${of}" t ORDER BY md5(id::text || $2) LIMIT 1 ON CONFLICT DO NOTHING RETURNING derived_id AS id`, [of, String(below(1 << 20))]);
        if (row) return { table: 'needs_rederive', what: `${of} ${row.id} is to be made again`, undo: () => engine.executeRaw('DELETE FROM needs_rederive WHERE (derived_table, derived_id) = ($1, $2)', [of, row.id]) };
      }
      const table = tables[below(tables.length)]!, its = columns.filter(c => c.t === table), { c, type } = its[below(its.length)]!, order = String(below(1 << 20));
      const [row] = await engine.executeRaw<{ at: string; was: string | null; other: string | null }>(`SELECT ctid::text AS at, "${c}"::text AS was, (SELECT "${c}"::text FROM "${table}" o WHERE o."${c}" IS DISTINCT FROM t."${c}" ORDER BY md5(to_jsonb(o)::text || $1) LIMIT 1) AS other
        FROM "${table}" t ORDER BY md5(to_jsonb(t)::text || $1) LIMIT 1`, [order]);
      if (!row) continue;
      const other = row.other ?? (type === 'boolean' ? String(row.was !== 'true') : type === 'jsonb' ? '{"visibility": "private"}' : /^(text|character)/.test(type) ? `${row.was ?? ''}x` : /^timestamp|^date/.test(type) ? '2026-03-04' : /int|numeric|real|double/.test(type) ? '7' : null);
      const set = async (at: string, value: string | null) => {
        let from = at;
        while (moved.has(`${table} ${from}`)) from = moved.get(`${table} ${from}`)!;
        const rows = await engine.executeRaw<{ at: string }>(`UPDATE "${table}" SET "${c}" = $2::text::${type} WHERE ctid = $1::tid RETURNING ctid::text AS at`, [from, value]);
        if (rows[0]) { moved.set(`${table} ${from}`, rows[0].at); moved.delete(`${table} ${rows[0].at}`); }
        return rows;
      };
      const isDeleted = below(8) === 0 && table !== 'sources';
      // Many are against a rule of the table.
      const [again] = await (isDeleted ? engine.executeRaw<{ at: string }>(`DELETE FROM "${table}" WHERE ctid = $1::tid RETURNING ctid::text AS at`, [row.at]) : set(row.at, other)).catch(() => []);
      if (again) return { table, what: isDeleted ? 'deleted' : `${c} = ${other}`, undo: isDeleted ? null : () => set(again.at, row.was) };
    }
  };
  return { below, change };
}
