/**
 * worldLinkContexts checks a remote reader's link contexts against the stored rows with one read
 * (readLinkContextMatches). Each ask names both endpoints and the type, but the read joined `links` on the
 * from page and filtered the rest, so for asks from a hub the plan read every outbound link of the hub once
 * per ask. On a 20,000-page brain a remote get_links on a page with 2,027 outbound links read 3.1M buffers,
 * and entity and context_pack 11.1M. The lookup now goes by both endpoints and the type, one ask at a time.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const NOTES = 3000, HUB_OUT = 1500;

for (const backend of testBackends()) describe(`[${backend}] readLinkContextMatches on a hub`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    if (backend === 'pglite') { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); engine = e; }
    else { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engine = pg.engine; close = pg.close; }
    await engine.executeRaw(`INSERT INTO pages (slug, type, title, compiled_truth) VALUES ('people/alice-example', 'person', 'Alice Example', 'Alice.')`);
    await engine.executeRaw(`INSERT INTO pages (slug, type, title, compiled_truth) SELECT 'notes/n-' || g, 'note', 'Note ' || g, 'Note.' FROM generate_series(1, ${NOTES}) g`);
    // The hub links to half the notes; every note links to ten others, so pages average about ten links each way.
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
      SELECT h.id, n.id, 'mentions_note', 'Alice wrote ' || n.slug, 'frontmatter' FROM pages h JOIN pages n ON n.slug = ANY(ARRAY(SELECT 'notes/n-' || g FROM generate_series(1, ${HUB_OUT}) g))
       WHERE h.slug = 'people/alice-example'`);
    await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
      SELECT a.id, b.id, 'related', 'see also', 'frontmatter' FROM generate_series(1, ${NOTES}) g CROSS JOIN generate_series(1, 10) k
        JOIN pages a ON a.slug = 'notes/n-' || g JOIN pages b ON b.slug = 'notes/n-' || (((g + k * 37) % ${NOTES}) + 1)`);
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE links');
  }, 180_000);
  afterAll(async () => { await engine.disconnect(); await close?.(); });

  /** Runs `fn`, capturing the text and parameters of the context-match statement it sends. */
  async function captured<T>(fn: () => Promise<T>): Promise<{ result: T; statement: { sql: string; params: unknown[] } }> {
    const seen: Array<{ sql: string; params: unknown[] }> = [];
    const keep = (sql: unknown, params: unknown) => { if (typeof sql === 'string' && sql.includes('u(i, fs, fslug, ts, tslug, lt, ctx)')) seen.push({ sql, params: (params as unknown[]) ?? [] }); };
    if (backend === 'pglite') {
      const db = (engine as unknown as { db: { query: (...a: unknown[]) => Promise<unknown> } }).db, query = db.query.bind(db);
      db.query = (async (sql: unknown, params?: unknown, ...rest: unknown[]) => { keep(sql, params); return query(sql, params, ...rest); }) as typeof db.query;
      try { return { result: await fn(), statement: seen[0]! }; } finally { db.query = query; }
    }
    const proto = Object.getPrototypeOf(engine) as { runUnsafe: (...a: unknown[]) => Promise<unknown> };
    const original = proto.runUnsafe;
    const spy = spyOn(proto, 'runUnsafe').mockImplementation(async function (this: unknown, ...args: unknown[]) { keep(args[1], args[2]); return original.apply(this, args); } as never);
    try { return { result: await fn(), statement: seen[0]! }; } finally { spy.mockRestore(); }
  }

  test("each ask's row, read by both endpoints: never the hub's outbound links once per ask", async () => {
    const asks = Array.from({ length: 10 }, (_, k) => ({ i: k + 1, fromSourceId: 'default', fromSlug: 'people/alice-example', toSourceId: 'default',
      toSlug: `notes/n-${k * 97 + 1}`, linkType: 'mentions_note', context: `Alice wrote notes/n-${k * 97 + 1}` }));
    const { result: found, statement } = await captured(() => engine.readLinkContextMatches(asks));
    expect(found.map(m => m.i).sort((a, b) => a - b)).toEqual(asks.map(a => a.i));
    expect(found.every(m => m.context === asks[m.i - 1]!.context)).toBe(true);
    expect(statement).toBeDefined();
    const plan = (await engine.executeRaw<Record<string, string>>(`EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) ${statement.sql}`, statement.params as never))
      .map(r => r['QUERY PLAN']).join('\n');
    // Rows the links scans produce and the rows the plan then throws away, over all loops.
    const read = [...plan.matchAll(/on links l\b[^\n]*\(actual rows=(\d+) loops=(\d+)\)/g)].reduce((n, m) => n + Number(m[1]) * Number(m[2]), 0);
    const discarded = [...plan.matchAll(/Rows Removed by (?:Filter|Join Filter): (\d+)/g)].reduce((n, m) => n + Number(m[1]), 0);
    expect(read).toBeLessThanOrEqual(asks.length * 11);
    expect(discarded).toBeLessThan(HUB_OUT);
  });
});
