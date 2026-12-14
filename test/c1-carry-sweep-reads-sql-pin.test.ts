/**
 * The maintenance sweep's typed page reads (src/core/engine-sql/sweep-reads.ts) send Postgres the statement text and
 * binds core/sweep.ts and link-reconciliation.ts lookupRefsForSlugs sent through `executeRaw` before they were members
 * (carry d07a1f1224). A drift here changes a query plan or a result on Postgres alone, which PGLite parity cannot see.
 *
 * Protects: each member's recorded text and params equal the old raw statement byte for byte: the facts-fence scan
 * binds the marker pattern between the cutoff and the scan cap; the stale-page scan binds the exclusions as one array
 * last; the deferred read binds its slugs as one array and sends nothing for none; the page-ref read sends one IN list
 * of at most 200 placeholders per chunk and nothing for no slugs. Fails when a member reorders a clause, renumbers a
 * placeholder, changes the chunk size or binds a value differently. No database: the engine runs on the recording fake.
 */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

function recordingEngine(rows: unknown[] = []) {
  const fake = makeFakeSql(() => rows as never);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  return { engine, statements: () => fake.statements().map(s => ({ text: s.text, params: s.params })) };
}

const FENCE_TEXT = `SELECT slug FROM (
             SELECT id, slug, compiled_truth, body_storage, updated_at FROM pages
              WHERE source_id = $1
                AND deleted_at IS NULL
                AND updated_at >= $2::timestamptz
              ORDER BY updated_at DESC
              LIMIT $4
           ) AS recent
            WHERE compiled_truth LIKE $3
               OR (body_storage = 'segmented' AND EXISTS (SELECT 1 FROM page_body_manifest m
                     WHERE m.page_id = recent.id AND m.gen_to IS NULL AND m.staging_id IS NULL AND m.facts_slots <> '[]'::jsonb))
            ORDER BY updated_at DESC
            LIMIT $5`;

const STALE_TEXT = `SELECT p.slug, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS read_at,
            to_char(p.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso,
            p.body_storage, p.body_bytes, s.config->>'kind' AS source_kind
       FROM pages p LEFT JOIN sources s ON s.id = p.source_id
      WHERE p.source_id = $1
        AND p.deleted_at IS NULL
        AND p.updated_at >= $2::timestamptz
        AND (p.links_extracted_at IS NULL OR p.updated_at > p.links_extracted_at)
        AND NOT (p.slug = ANY($4::text[]))
      ORDER BY p.updated_at DESC
      LIMIT $3`;

const DEFERRED_TEXT = `SELECT slug, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at_iso
       FROM pages
      WHERE source_id = $1
        AND deleted_at IS NULL
        AND updated_at >= $2::timestamptz
        AND (links_extracted_at IS NULL OR updated_at > links_extracted_at)
        AND slug = ANY($3::text[])`;

const placeholders = (n: number) => Array.from({ length: n }, (_, j) => `$${j + 1}`).join(', ');
const REFS_TEXT = (n: number) => `SELECT slug, source_id, type, knowledge_revision FROM pages
        WHERE deleted_at IS NULL AND slug IN (${placeholders(n)})`;

test('listFactsFencePages sends the old facts-fence scan and returns the slugs', async () => {
  const { engine, statements } = recordingEngine([{ slug: 'notes/a' }]);
  const slugs = await engine.listFactsFencePages({ sourceId: 'src-a', since: '2026-01-01T00:00:00.000Z', scanCap: 5000, limit: 8 });
  expect(slugs).toEqual(['notes/a']);
  expect(statements()).toEqual([{ text: FENCE_TEXT, params: ['src-a', '2026-01-01T00:00:00.000Z', '%gbrain:facts:begin%', 5000, 8] }]);
});

test('listSweepStalePages sends the old stale-page scan and reads body_bytes as a number', async () => {
  const row = { slug: 'notes/a', read_at: 'r', updated_at_iso: 'u', body_storage: 'segmented', body_bytes: '42', source_kind: 'published-works' };
  const { engine, statements } = recordingEngine([row]);
  const rows = await engine.listSweepStalePages({ sourceId: 'src-a', since: '2026-01-01T00:00:00.000Z', limit: 8, exclude: ['notes/b'] });
  expect(rows).toEqual([{ ...row, body_bytes: 42 }]);
  expect(statements()).toEqual([{ text: STALE_TEXT, params: ['src-a', '2026-01-01T00:00:00.000Z', 8, ['notes/b']] }]);
});

test('listSweepDeferredPages sends the old deferred read, and nothing for no slugs', async () => {
  const { engine, statements } = recordingEngine();
  expect(await engine.listSweepDeferredPages({ sourceId: 'src-a', since: '2026-01-01T00:00:00.000Z', slugs: [] })).toEqual([]);
  expect(statements()).toEqual([]);
  await engine.listSweepDeferredPages({ sourceId: 'src-a', since: '2026-01-01T00:00:00.000Z', slugs: ['notes/a', 'notes/b'] });
  expect(statements()).toEqual([{ text: DEFERRED_TEXT, params: ['src-a', '2026-01-01T00:00:00.000Z', ['notes/a', 'notes/b']] }]);
});

test('listPageRefsForSlugs sends the old IN list 200 slugs to a statement, and nothing for no slugs', async () => {
  const { engine, statements } = recordingEngine();
  expect(await engine.listPageRefsForSlugs([])).toEqual([]);
  expect(statements()).toEqual([]);
  const slugs = Array.from({ length: 201 }, (_, i) => `notes/x-${i}`);
  await engine.listPageRefsForSlugs(slugs);
  expect(statements()).toEqual([
    { text: REFS_TEXT(200), params: slugs.slice(0, 200) },
    { text: REFS_TEXT(1), params: slugs.slice(200) },
  ]);
});
