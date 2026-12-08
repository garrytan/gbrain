/** Repeated remote cards share only a count proved current by the embedded database, never by a timer/status row. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';

let engine: PGLiteEngine;
let countReads = 0;
let restoreQuery: (() => void) | undefined;
beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  const root = engine.db;
  const rootQuery = root.query;
  root.query = ((sql: string, ...args: unknown[]) => {
    if (sql.includes('SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state')) countReads++;
    return rootQuery.call(root, sql, ...args as []);
  }) as typeof root.query;
  restoreQuery = () => { root.query = rootQuery; };
  const transaction = engine.transaction.bind(engine);
  engine.transaction = (fn, opts) => transaction(async tx => {
    const db = (tx as PGLiteEngine).db;
    const query = db.query;
    db.query = ((sql: string, ...args: unknown[]) => {
      if (sql.includes('SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state')) countReads++;
      return query.call(db, sql, ...args as []);
    }) as typeof db.query;
    try { return await fn(tx); } finally { db.query = query; }
  }, opts);
  await engine.putPage('notes/one', { type: 'note', title: 'One', compiled_truth: 'one', frontmatter: {} });
}, 120_000);
afterAll(async () => { restoreQuery?.(); await engine.disconnect(); });
const due = () => engine.countPagesDueForMentions({ sourceId: 'default', mentionVersion: 7, excludePrivate: true });

test('unchanged remote reads do not scan the source twice', async () => {
  const before = countReads;
  expect(await due()).toBe(1); expect(await due()).toBe(1);
  expect(countReads - before).toBe(1);
});

test('a raw privacy change without a status-row change immediately invalidates the count', async () => {
  await engine.executeRaw("UPDATE pages SET frontmatter = '{\"visibility\":\"private\"}' WHERE slug='notes/one'");
  expect(await due()).toBe(0);
  await engine.executeRaw("UPDATE pages SET frontmatter = '{}' WHERE slug='notes/one'");
  expect(await due()).toBe(1);
});

test('caller grants never share a count, even at the same database snapshot', async () => {
  await engine.executeRaw("UPDATE pages SET frontmatter = '{\"visibility\":\"private\"}' WHERE slug='notes/one'");
  expect(await withCallerAccess({ hidePrivate: false }, due)).toBe(1);
  expect(await withCallerAccess({ hidePrivate: true }, due)).toBe(0);
});

test('uncommitted changes and rollback never reuse or publish a cached count', async () => {
  expect(await due()).toBe(0);
  await expect(engine.transaction(async tx => {
    await tx.executeRaw("UPDATE pages SET frontmatter = '{}' WHERE slug='notes/one'");
    expect(await tx.countPagesDueForMentions({ sourceId: 'default', mentionVersion: 7, excludePrivate: true })).toBe(1);
    throw new Error('rollback');
  })).rejects.toThrow('rollback');
  expect(await due()).toBe(0);
});

test('a new page and a mention-state write invalidate the same snapshot count', async () => {
  await engine.putPage('notes/two', { type: 'note', title: 'Two', compiled_truth: 'two', frontmatter: {} });
  expect(await due()).toBe(1);
  await engine.executeRaw(`INSERT INTO page_mention_state(page_id, source_id, mention_revision, mention_version)
    SELECT id, source_id, knowledge_revision, 7 FROM pages WHERE slug='notes/two'`);
  expect(await due()).toBe(0);
  await engine.softDeletePage('notes/two', { sourceId: 'default' });
  expect(await due()).toBe(0);
});

test('query versions do not share a count', async () => {
  // notes/one is private, notes/two is deleted: use a new public page processed by version 7 only.
  await engine.putPage('notes/three', { type: 'note', title: 'Three', compiled_truth: 'three', frontmatter: {} });
  await engine.executeRaw(`INSERT INTO page_mention_state(page_id, source_id, mention_revision, mention_version)
    SELECT id, source_id, knowledge_revision, 7 FROM pages WHERE slug='notes/three'`);
  expect(await due()).toBe(0);
  expect(await engine.countPagesDueForMentions({ sourceId: 'default', mentionVersion: 8, excludePrivate: true })).toBe(1);
  expect(await due()).toBe(0);
});

test('non-superuser reads bypass snapshot reuse (their RLS policies may depend on time or session settings)', async () => {
  await engine.executeRaw('CREATE ROLE mention_count_reader');
  await engine.executeRaw('GRANT USAGE ON SCHEMA public TO mention_count_reader');
  await engine.executeRaw('GRANT SELECT ON ALL TABLES IN SCHEMA public TO mention_count_reader');
  await engine.executeRaw('SET ROLE mention_count_reader');
  try {
    const before = countReads;
    const first = await due(); expect(await due()).toBe(first);
    expect(countReads - before).toBe(2);
  } finally { await engine.executeRaw('RESET ROLE'); }
});


test('changing a private lineage origin invalidates the count without touching the derived page', async () => {
  await engine.putPage('notes/origin', { type: 'note', title: 'Origin', compiled_truth: 'origin', frontmatter: {} });
  await engine.putPage('notes/derived', { type: 'note', title: 'Derived', compiled_truth: 'derived', frontmatter: { derived_from: ['notes/origin'] } });
  expect(await due()).toBe(2);
  await engine.executeRaw("UPDATE pages SET frontmatter = '{\"visibility\":\"private\"}' WHERE slug='notes/origin'");
  expect(await due()).toBe(0);
  await engine.executeRaw("UPDATE pages SET frontmatter = '{}' WHERE slug='notes/origin'");
  expect(await due()).toBe(2);
});
