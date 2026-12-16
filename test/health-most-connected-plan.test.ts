/**
 * getHealth ranks the five most connected entity pages over every link. Whether
 * a link's other endpoint is live is a join to `pages`; as a scalar subquery it
 * is one primary-key probe per link and direction, the bulk of `advisor`'s reads.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { getHealth } from '../src/core/engine-sql/health.ts';

setDefaultTimeout(120_000);
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const [slug, type] of [
    ['people/alice-example', 'person'], ['people/bob-example', 'person'], ['companies/acme-example', 'company'],
    ['notes/live', 'note'], ['notes/gone', 'note'],
  ]) await engine.putPage(slug!, { type, title: slug!, compiled_truth: 'x', timeline: '' } as never);
  const link = (from: string, to: string, type: string) => engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type) SELECT f.id, t.id, $3 FROM pages f, pages t WHERE f.slug = $1 AND t.slug = $2`, [from, to, type]);
  await link('people/alice-example', 'companies/acme-example', 'works_at');
  await link('people/alice-example', 'people/bob-example', 'knows');
  await link('people/alice-example', 'notes/gone', 'mentions_a');
  await link('notes/live', 'companies/acme-example', 'cites');
  await link('notes/live', 'companies/acme-example', 'cites_again');
  await link('notes/gone', 'companies/acme-example', 'cites');
  await link('people/bob-example', 'people/bob-example', 'self');
  await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'notes/gone'`);
});
afterAll(async () => { await engine.disconnect(); });

describe('getHealth most_connected', () => {
  test('counts live endpoints only, a self link once, and probes no page per link', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const e = engine as unknown as { getHealth: typeof engine.getHealth; db: { query: (...a: unknown[]) => Promise<unknown> } };
    const db = e.db, real = db.query.bind(db);
    db.query = (async (sql: unknown, params?: unknown, ...rest: unknown[]) => {
      if (typeof sql === 'string' && /endpoints AS \(/.test(sql)) statements.push({ sql, params: (params as unknown[]) ?? [] });
      return real(sql, params, ...rest);
    }) as typeof db.query;
    let health: Awaited<ReturnType<typeof getHealth>>;
    try { health = await engine.getHealth(); } finally { db.query = real as typeof db.query; }

    expect(health.most_connected).toEqual([
      { slug: 'companies/acme-example', link_count: 3 },
      { slug: 'people/alice-example', link_count: 2 },
      { slug: 'people/bob-example', link_count: 2 },
    ]);
    expect(statements).toHaveLength(1);
    const rows = await engine.executeRaw<Record<string, string>>(`EXPLAIN ${statements[0]!.sql}`, statements[0]!.params);
    expect(rows.map(r => r['QUERY PLAN']).join('\n')).not.toContain('SubPlan');
  });
});
