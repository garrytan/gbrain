/**
 * The `embed --stale` pending-projection reads (src/core/embedding-readiness.ts) reach the pages through typed members
 * (src/core/engine-sql/embedding-readiness-reads.ts): countArchivedEmbeddingWork, countEmbedPendingProjections,
 * listEmbedPendingProjections, listEmbedProjectionRepairPages and readPageIsSegmented. On PGLite and Postgres those
 * members send the statements and binds embedding-readiness.ts sent through `executeRaw` before they were members. A
 * drift here changes a query plan or a result on one engine alone, which parity cannot see.
 *
 * Protects: every statement equals the one the old code built for the same options, byte for byte (the `OLD_*`
 * builders below are the old code's text, copied verbatim), with the same binds, and prepareEmbeddingProjections sends
 * them in the old order. Fails when a member reorders a clause, renumbers a placeholder, changes whitespace, drops the
 * `activeSourcesOnly` splice or the stale rule, or binds a value differently. Postgres runs on the recording fake (no
 * database); PGLite runs a real engine with its engine-sql executor's statements recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { countArchivedEmbeddingWork, listPendingProjectionPages, prepareEmbeddingProjections } from '../src/core/embedding-readiness.ts';
import { QUARANTINE_FILTER_FRAGMENT } from '../src/core/quarantine.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

// ---- The old code's statements, verbatim (embedding-readiness.ts before the members). ----
const SEGMENTED_BODY = `(p.body_storage = 'segmented' AND p.body_bytes > 0)`;
const quote = (column: string) => `"${column.replace(/"/g, '""')}"`;

function OLD_ARCHIVED(column: string | null) {
  const vector = column === null ? 'NULL::vector' : `c.${quote(column)}`;
  return `SELECT count(*)::int AS n FROM pages p
    JOIN sources s ON s.id=p.source_id WHERE s.archived AND p.deleted_at IS NULL
      AND NOT (COALESCE(p.frontmatter,'{}'::jsonb) ? 'embed_skip')
      AND ($1::text IS NULL OR p.source_id=$1)
      AND (($4::boolean AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision)
        OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id=p.id AND (${vector} IS NULL
          OR c.embedded_text_hash <> md5(c.chunk_text)
          OR ($2::text IS NOT NULL AND (p.embedding_signature <> $2 OR ($3::boolean AND p.embedding_signature IS NULL)))))
        OR ((p.compiled_truth <> '' OR p.timeline <> '' OR ${SEGMENTED_BODY}) AND ${QUARANTINE_FILTER_FRAGMENT}
          AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id=p.id)))`;
}

type OldScope = { sourceId?: string; existingChunksOnly?: boolean; activeSourcesOnly?: boolean; stale?: { signature?: string; includeNullSignature?: boolean } };
function OLD_WHERE(opts: OldScope, column: string) {
  const params: unknown[] = [opts.sourceId ?? null, opts.existingChunksOnly ?? false];
  let eligible = '';
  if (opts.stale) {
    params.push(opts.stale.signature ?? null, opts.stale.includeNullSignature ?? false);
    eligible = `AND (${SEGMENTED_BODY} OR EXISTS(SELECT 1 FROM content_chunks c WHERE c.page_id=p.id AND (
      c.${quote(column)} IS NULL OR c.embedded_text_hash <> md5(c.chunk_text)
      OR ($3::text IS NOT NULL AND (p.embedding_signature <> $3 OR ($4::boolean AND p.embedding_signature IS NULL))))))`;
  }
  const where = `p.deleted_at IS NULL
    AND NOT (COALESCE(p.frontmatter,'{}'::jsonb) ? 'embed_skip')
    AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
    AND ($1::text IS NULL OR p.source_id=$1)
    ${opts.activeSourcesOnly ? 'AND NOT s.archived' : ''}
    AND (NOT $2::boolean OR ${SEGMENTED_BODY} OR EXISTS(SELECT 1 FROM content_chunks c WHERE c.page_id=p.id)) ${eligible}`;
  return { where, params };
}
function OLD_COUNT(opts: OldScope, column = 'embedding') {
  const { where, params } = OLD_WHERE(opts, column);
  return { text: `SELECT count(*)::int AS n FROM pages p
      JOIN sources s ON s.id=p.source_id WHERE ${where}`, params };
}
function OLD_LIST(opts: OldScope, limit: number, column = 'embedding') {
  const { where, params } = OLD_WHERE(opts, column);
  return { text: `SELECT p.source_id,p.slug,p.page_kind FROM pages p
    JOIN sources s ON s.id=p.source_id WHERE ${where} AND NOT s.archived ORDER BY p.id LIMIT $${params.length + 1}`, params: [...params, limit] };
}
function OLD_REPAIR(opts: OldScope, afterPageId: number, limit: number, column = 'embedding') {
  const { where, params } = OLD_WHERE(opts, column);
  return { text: `SELECT p.slug,p.source_id,p.id FROM pages p
      JOIN sources s ON s.id=p.source_id WHERE ${where} AND NOT s.archived AND p.id>$${params.length + 1}
        AND (p.page_kind IN ('markdown','code') OR p.body_storage='segmented')
      ORDER BY p.id LIMIT $${params.length + 2}`, params: [...params, afterPageId, limit] };
}
const OLD_SEGMENTED = `SELECT 1 FROM pages WHERE id=$1 AND body_storage='segmented'`;

const SCOPES: OldScope[] = [
  {},
  { sourceId: 'notes', existingChunksOnly: true, activeSourcesOnly: true },
  { stale: {} },
  { sourceId: 'notes', activeSourcesOnly: true, stale: { signature: 'sig-a', includeNullSignature: true } },
];
const withColumn = (scope: OldScope, column: string) =>
  ({ ...scope, ...(scope.stale ? { stale: { ...scope.stale, column } } : {}) }) as Parameters<PostgresEngine['countEmbedPendingProjections']>[0];

test('Postgres: each member sends its old statement with the old binds', async () => {
  const fake = makeFakeSql(stmt => (stmt.text.startsWith('SELECT count(*)::int AS n') ? [{ n: 3 }] : stmt.text === OLD_SEGMENTED ? [{ '?column?': 1 }] : []));
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const expected: Array<{ text: string; params: unknown[] }> = [];
  for (const column of ['embedding', 'embedding_alt'] as const) {
    for (const scope of SCOPES) {
      expect(await engine.countEmbedPendingProjections(withColumn(scope, column))).toBe(3);
      await engine.listEmbedPendingProjections(withColumn(scope, column), 7);
      await engine.listEmbedProjectionRepairPages(withColumn(scope, column), 41, 100);
      expected.push(OLD_COUNT(scope, column), OLD_LIST(scope, 7, column), OLD_REPAIR(scope, 41, 100, column));
    }
  }
  expect(await engine.countArchivedEmbeddingWork({ column: 'embedding' })).toBe(3);
  await engine.countArchivedEmbeddingWork({ sourceId: 'notes', signature: 'sig-a', includeNullSignature: true, includeUnsealed: true, column: null });
  expected.push({ text: OLD_ARCHIVED('embedding'), params: [null, null, false, false] }, { text: OLD_ARCHIVED(null), params: ['notes', 'sig-a', true, true] });
  expect(await engine.readPageIsSegmented(12)).toBe(true);
  expected.push({ text: OLD_SEGMENTED, params: [12] });
  expect(fake.statements().map(s => ({ text: s.text, params: s.params }))).toEqual(expected);
});

let pglite: PGLiteEngine;
const sent: Array<{ text: string; params: unknown[] }> = [];
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
  // Record every statement the engine-sql executor runs (the typed members run there, not through `executeRaw`).
  const getter = Object.getOwnPropertyDescriptor(PGLiteEngine.prototype, 'engineSql')!.get!;
  Object.defineProperty(pglite, 'engineSql', {
    configurable: true,
    get() {
      const exec = getter.call(this) as { executeRaw: (text: string, params?: unknown[]) => Promise<unknown[]> };
      return new Proxy(exec, {
        get(target, prop, receiver) {
          if (prop === 'executeRaw') return (text: string, params: unknown[] = []) => { sent.push({ text, params }); return target.executeRaw(text, params); };
          return Reflect.get(target, prop, receiver);
        },
      });
    },
  });
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

/** The statements PGLite ran since `from` that the old code sent (count, list, repair, segmented, archived). */
function sentSince(from: number, old: ReadonlySet<string>) {
  return sent.slice(from).filter(s => old.has(s.text));
}

test('PGLite: each member sends its old statement with the old binds', async () => {
  const from = sent.length;
  const expected: Array<{ text: string; params: unknown[] }> = [];
  for (const scope of SCOPES) {
    expect(await pglite.countEmbedPendingProjections(withColumn(scope, 'embedding'))).toBe(0);
    expect(await pglite.listEmbedPendingProjections(withColumn(scope, 'embedding'), 7)).toEqual([]);
    expect(await pglite.listEmbedProjectionRepairPages(withColumn(scope, 'embedding'), 41, 100)).toEqual([]);
    expected.push(OLD_COUNT(scope), OLD_LIST(scope, 7), OLD_REPAIR(scope, 41, 100));
  }
  expect(await pglite.countArchivedEmbeddingWork({ sourceId: 'notes', signature: 'sig-a', includeNullSignature: true, includeUnsealed: true, column: 'embedding' })).toBe(0);
  expect(await pglite.countArchivedEmbeddingWork({ column: null })).toBe(0);
  expected.push({ text: OLD_ARCHIVED('embedding'), params: ['notes', 'sig-a', true, true] }, { text: OLD_ARCHIVED(null), params: [null, null, false, false] });
  expect(await pglite.readPageIsSegmented(12)).toBe(false);
  expected.push({ text: OLD_SEGMENTED, params: [12] });
  expect(sentSince(from, new Set(expected.map(e => e.text)))).toEqual(expected);
}, 60_000);

test('PGLite: the embedding-readiness callers send the old statements in the old order', async () => {
  const opts: OldScope = { sourceId: 'default', activeSourcesOnly: true, stale: { signature: 'sig-a' } };
  const old = [OLD_COUNT(opts), OLD_LIST(opts, 1000), { text: OLD_ARCHIVED('embedding'), params: ['default', 'sig-a', false, false] }];
  const from = sent.length;
  expect(await prepareEmbeddingProjections(pglite, { ...opts, repair: true })).toEqual({ rebuilt: 0, blocked: 0 });
  expect(await listPendingProjectionPages(pglite, opts)).toEqual([]);
  expect(await countArchivedEmbeddingWork(pglite, { sourceId: 'default', signature: 'sig-a' })).toBe(0);
  // countBlocked once (nothing blocked, so no repair walk), then the list, then the archived count.
  expect(sentSince(from, new Set(old.map(e => e.text)))).toEqual(old);
}, 60_000);
