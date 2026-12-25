/**
 * listPages keyset predicate must be a row comparison so Postgres can use an
 * index range on updated_at (an OR form scans from the start of the index).
 * Also pins paging across tied timestamps and microsecond cursors.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (let i = 1; i <= 6; i++) {
    await engine.putPage(`notes/k-${i}`, { type: 'note', title: `K${i}`, compiled_truth: 'b', timeline: '' });
  }
  await engine.executeRaw(
    `UPDATE pages SET updated_at = CASE WHEN slug IN ('notes/k-1','notes/k-2','notes/k-3') THEN '2026-08-10T12:00:00.000123Z'::timestamptz ELSE '2026-08-10T12:00:00.000456Z'::timestamptz END`,
  );
}, 60_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
});

describe('listPages keyset predicate', () => {
  test('uses a row comparison, not an OR predicate', async () => {
    const seen: string[] = [];
    const db = engine.db as any;
    const origQuery = db.query.bind(db);
    db.query = (sql: string, ...rest: unknown[]) => {
      seen.push(String(sql));
      return origQuery(sql, ...rest);
    };
    try {
      await engine.listPages({
        sort: 'updated_asc',
        updatedAfterKeyset: { updatedAt: '2026-08-10T12:00:00.000123Z', slug: 'notes/k-2' },
      });
    } finally {
      db.query = origQuery;
    }
    const sql = seen.find(s => s.includes('FROM pages p'));
    expect(sql).toBeDefined();
    expect(sql!).toContain('(p.updated_at, p.slug) >');
    expect(sql!).not.toContain('p.updated_at > $');
  });

  test('pages across ties and microsecond cursors match the full listing', async () => {
    const all = await engine.listPages({ sort: 'updated_asc', limit: 100 });
    const paged: string[] = [];
    let cursor: { updatedAt: string; slug: string } | undefined;
    for (let i = 0; i < 20; i++) {
      const page = await engine.listPages({ sort: 'updated_asc', limit: 2, updatedAfterKeyset: cursor });
      if (page.length === 0) break;
      paged.push(...page.map(p => p.slug));
      const last = page[page.length - 1] as any;
      cursor = { updatedAt: last.updated_at_iso, slug: last.slug };
    }
    expect(paged).toEqual(all.map(p => p.slug));
  });
});
