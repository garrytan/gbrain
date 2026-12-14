/**
 * Byte identity (EMBER-journal-4-12 item 2): `replaceWantedLinks` (src/core/wanted-links-store.ts) used to run its
 * DELETE and INSERT through `executeRawJsonb`; it now calls the `replaceWantedLinkRows` engine member, whose SQL engines
 * run src/core/engine-sql/wanted-links.ts. The two literals below are frozen verbatim from wanted-links-store.ts at
 * 825391f261, the last commit that ran them. Each test fails on a build whose member sends PGLite or Postgres a
 * statement text or a parameter list other than the removed call sites sent.
 * Regression it catches: an edit to the moved SQL that changes what SQL brains run for a wanted-link write.
 */
import { describe, expect, test } from 'bun:test';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { replaceWantedLinkRows } from '../src/core/engine-sql/wanted-links.ts';
import { executeRawJsonb } from '../src/core/sql-query.ts';

const REMOVED_DELETE = `DELETE FROM wanted_links w
      WHERE w.origin_page_id = $1
        AND w.producer IN (SELECT jsonb_array_elements_text(($2::jsonb)->'producers'))
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(($2::jsonb)->'rows')
          AS v(producer text, ref_kind text, target_source_id text, target_ref text)
          WHERE v.producer = w.producer AND v.ref_kind = w.ref_kind
            AND v.target_source_id = w.target_source_id AND v.target_ref = w.target_ref)`;
const REMOVED_INSERT = `INSERT INTO wanted_links
      (origin_page_id, source_id, producer, ref_kind, target_source_id, target_ref, link_type, context, checked_at)
    SELECT $1, $2, v.producer, v.ref_kind, v.target_source_id, v.target_ref, v.link_type, v.context,
      CASE WHEN v.ref_kind = 'slug' AND EXISTS (SELECT 1 FROM pages t WHERE t.source_id = v.target_source_id
        AND t.deleted_at IS NULL AND t.slug = v.target_ref)
      THEN '-infinity'::timestamptz WHEN v.ref_kind = 'name' THEN $3::timestamptz ELSE now() END
    FROM jsonb_to_recordset(($4::jsonb)->'rows')
      AS v(producer text, ref_kind text, target_source_id text, target_ref text, link_type text, context text)
    ON CONFLICT ON CONSTRAINT wanted_links_reference_unique DO UPDATE
      SET link_type = EXCLUDED.link_type, context = EXCLUDED.context, checked_at = EXCLUDED.checked_at
    RETURNING id`;

type Call = { sql: string; params: unknown[] };
function recorder(rowsBack: number): { exec: SqlExecutor; calls: Call[] } {
  const calls: Call[] = [];
  const exec = {
    executeRaw: async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return sql.startsWith('INSERT') ? Array.from({ length: rowsBack }, (_, i) => ({ id: i + 1 })) : [];
    },
  } as unknown as SqlExecutor;
  return { exec, calls };
}

const origin = { pageId: 42, sourceId: 'default' };
const rows = [
  { producer: 'body' as const, ref_kind: 'slug' as const, target_source_id: 'default', target_ref: 'people/alice-example', link_type: 'mentions', context: 'ctx' },
  { producer: 'body' as const, ref_kind: 'name' as const, target_source_id: 'default', target_ref: 'Acme Example', link_type: 'mentions', context: 'ctx 2' },
];

/** What the removed call sites sent for the same input, through the same `executeRawJsonb`. */
async function removedCalls(producers: string[], wanted: typeof rows, readAt?: string): Promise<Call[]> {
  const { exec, calls } = recorder(wanted.length);
  await executeRawJsonb(exec, REMOVED_DELETE, [origin.pageId], [{ rows: wanted, producers }]);
  if (wanted.length) await executeRawJsonb(exec, REMOVED_INSERT, [origin.pageId, origin.sourceId, readAt ?? null], [{ rows: wanted }]);
  return calls;
}

describe('replaceWantedLinkRows sends the removed wanted-links-store statements byte for byte', () => {
  test('rows with a readAt: the DELETE then the INSERT, same text and parameters, returns the rows written', async () => {
    const { exec, calls } = recorder(rows.length);
    const n = await replaceWantedLinkRows(exec, origin, { rows, producers: ['body'], readAt: '2026-01-02T03:04:05.678Z' });
    expect(n).toBe(2);
    expect(calls).toEqual(await removedCalls(['body'], rows, '2026-01-02T03:04:05.678Z'));
    expect(calls.map(c => c.sql)).toEqual([REMOVED_DELETE, REMOVED_INSERT]);
  });

  test('rows without a readAt bind null as $3, as the removed INSERT did', async () => {
    const { exec, calls } = recorder(rows.length);
    await replaceWantedLinkRows(exec, origin, { rows, producers: ['body', 'frontmatter'] });
    expect(calls).toEqual(await removedCalls(['body', 'frontmatter'], rows));
    expect(calls[1]!.params.slice(0, 3)).toEqual([42, 'default', null]);
  });

  test('no rows: only the DELETE, and 0, as the removed call site returned', async () => {
    const { exec, calls } = recorder(0);
    expect(await replaceWantedLinkRows(exec, origin, { rows: [], producers: ['body'] })).toBe(0);
    expect(calls).toEqual(await removedCalls(['body'], []));
    expect(calls.length).toBe(1);
  });

  test('no producers: nothing runs (the caller returns before the member, wanted-links-store.ts)', async () => {
    const { exec, calls } = recorder(0);
    expect(await replaceWantedLinkRows(exec, origin, { rows, producers: [] })).toBe(0);
    expect(calls).toEqual([]);
  });
});
