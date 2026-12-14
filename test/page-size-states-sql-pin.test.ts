/**
 * The size-state read a sync takes (src/core/page-embedding-budget.ts readPageSizeStates, from commands/sync/full.ts
 * and sync/finalize.ts, and sizeStateField on a write receipt) reaches pages and page_embedding_budget through the
 * typed member readPageSizeRows (engine-sql/sources.ts). On PGLite and Postgres that member sends the statements and
 * binds the helper sent through `executeRaw` before it was a member, with one named change: rows come in slug byte
 * order (`ORDER BY p.slug COLLATE "C"`, the order the Rust store scans in) where the old statement used the database
 * collation. A drift here changes a query plan, a row order or a result on one engine alone, which parity cannot see.
 *
 * Protects: both statement variants (every page of the source, and only the listed slugs) equal the old raw statements
 * byte for byte apart from that collation, with the same binds, and an empty slug list sends nothing. Fails when the
 * member reorders a clause, drops or changes the collation, renumbers a placeholder, changes whitespace or binds a
 * value differently. On Postgres a request already cancelled sends nothing, as `executeRaw` refused it. Postgres runs
 * on the recording fake (no database); PGLite runs a real engine with its handle's `query` recorded.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { readPageSizeStates, sizeStateField } from '../src/core/page-embedding-budget.ts';
import { PAGE_INLINE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

const BYTES = `(CASE WHEN p.body_storage = 'segmented' THEN p.body_bytes ELSE octet_length(p.compiled_truth) + octet_length(COALESCE(p.timeline, '')) END)`;
const old = (slugs: boolean) => `SELECT p.slug, ${BYTES}::bigint AS bytes, p.body_storage = 'segmented' AS segmented, p.frontmatter, b.state, b.reason
       FROM pages p LEFT JOIN page_embedding_budget b ON b.page_id = p.id
      WHERE p.source_id = $1 AND p.deleted_at IS NULL${slugs ? ' AND p.slug = ANY($3::text[])' : ''}
        AND (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip' OR ${BYTES} > $2 OR p.body_storage = 'segmented' OR b.page_id IS NOT NULL) ORDER BY p.slug`;
/** The old statement with its one named change: the slug order in bytes, not the database collation. */
const sent = (slugs: boolean) => `${old(slugs)} COLLATE "C"`;
const NEW_ALL = sent(false);
const NEW_SLUGS = sent(true);
const NEW = new Set([NEW_ALL, NEW_SLUGS]);

const SEQUENCE = [
  { text: NEW_ALL, params: ['default', PAGE_INLINE_MAX_BYTES] },
  { text: NEW_SLUGS, params: ['default', PAGE_INLINE_MAX_BYTES, ['notes/a', 'notes/b']] },
  { text: NEW_SLUGS, params: ['default', PAGE_INLINE_MAX_BYTES, ['notes/skip']] },
];

/** A full sync's read, an incremental sync's read, an empty incremental list, and one write receipt's read. */
async function round(engine: BrainEngine): Promise<void> {
  await readPageSizeStates(engine, 'default', null);
  await readPageSizeStates(engine, 'default', ['notes/a', 'notes/b']);
  await readPageSizeStates(engine, 'default', []);
  await sizeStateField(engine, 'default', 'notes/skip', { compiled_truth: 'x', frontmatter: { embed_skip: true } });
}

let pglite: PGLiteEngine;
beforeAll(async () => {
  pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
}, 120_000);
afterAll(async () => { await pglite.disconnect(); });

test('the two size-state statements differ from the old text only in the slug collation', () => {
  expect(old(false)).not.toContain('COLLATE');
  expect(NEW_ALL.replace(' COLLATE "C"', '')).toBe(old(false));
  expect(NEW_SLUGS.replace(' COLLATE "C"', '')).toBe(old(true));
});

test('Postgres: the size-state reads send the old statements with the old binds and byte slug order', async () => {
  const fake = makeFakeSql(() => []);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  await round(engine);
  expect(fake.statements().filter(s => NEW.has(s.text)).map(s => ({ text: s.text, params: s.params }))).toEqual(SEQUENCE);
  expect(fake.statements().filter(s => s.text.includes('page_embedding_budget b') && !NEW.has(s.text))).toEqual([]);
});

test('Postgres: a request already cancelled sends no size-state read', async () => {
  const fake = makeFakeSql(() => []);
  const engine = new PostgresEngine();
  (engine as unknown as { _sql: unknown })._sql = fake.sql;
  const controller = new AbortController();
  controller.abort();
  await expect(withRequestSignal(controller.signal, () => readPageSizeStates(engine, 'default', null))).rejects.toMatchObject({ name: 'AbortError' });
  expect(fake.statements().filter(s => s.text.includes('page_embedding_budget b'))).toEqual([]);
});

test('PGLite: the size-state reads send the old statements with the old binds and byte slug order', async () => {
  // Recorded at the PGLite handle, under both the engine's executeRaw and its engine-sql executor.
  const recorded: Array<{ text: string; params: unknown[] }> = [];
  const db = (pglite as unknown as { db: Record<string, unknown> & { query: (text: string, params?: unknown[]) => Promise<unknown> } }).db;
  const query = db.query;
  db.query = (text: string, params?: unknown[]) => {
    if (text.includes('page_embedding_budget b')) recorded.push({ text, params: params ?? [] });
    return query.call(db, text, params);
  };
  try { await round(pglite); } finally { db.query = query; }
  expect(recorded).toEqual(SEQUENCE);
}, 60_000);
