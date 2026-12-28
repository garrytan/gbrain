/**
 * #10486: discoverExtractablePages interleaves newest and oldest eligible pages
 * via two bounded LIMIT subqueries (no full-table ROW_NUMBER window scan, no compiled_truth select).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const LONG_BODY = 'A sufficiently long meeting note about quarterly product planning and engineering priorities. '.repeat(8);

for (const backend of testBackends()) describe(`extract-atoms oldest interleaving (${backend}, #10486)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 180_000);

  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages');
  });

  async function seedPages(count: number) {
    const base = Date.UTC(2026, 0, 1);
    for (let i = 1; i <= count; i++) {
      const slug = `meetings/m-${String(i).padStart(2, '0')}`;
      await engine.putPage(slug, { type: 'meeting', title: `Meeting ${i}`, compiled_truth: `# Meeting ${i}\n\n${LONG_BODY} Item ${i}.`, timeline: '', frontmatter: {} });
      const ts = new Date(base + i * 3_600_000).toISOString();
      await engine.executeRaw('UPDATE pages SET updated_at = $1::timestamptz WHERE source_id = $2 AND slug = $3', [ts, 'default', slug]);
    }
  }

  test('interleaves newest and oldest pages for even and odd limits so oldest backlog is not starved', async () => {
    await seedPages(10);
    const even = await discoverExtractablePages(engine, 'default', undefined, 4);
    expect(even.map(p => p.slug)).toEqual(['meetings/m-10', 'meetings/m-01', 'meetings/m-09', 'meetings/m-02']);

    const odd = await discoverExtractablePages(engine, 'default', undefined, 5);
    expect(odd.map(p => p.slug)).toEqual(['meetings/m-10', 'meetings/m-01', 'meetings/m-09', 'meetings/m-02', 'meetings/m-08']);

    const single = await discoverExtractablePages(engine, 'default', undefined, 1);
    expect(single.map(p => p.slug)).toEqual(['meetings/m-10']);
  }, 60_000);

  test('deduplicates cleanly when total eligible pages are fewer than limit', async () => {
    await seedPages(3);
    const found = await discoverExtractablePages(engine, 'default', undefined, 10);
    expect(found.map(p => p.slug)).toEqual(['meetings/m-03', 'meetings/m-01', 'meetings/m-02']);
  }, 60_000);

  test('discovery SQL uses bounded LIMIT subqueries without full-table ROW_NUMBER or compiled_truth projection', async () => {
    await seedPages(4);
    let capturedSql = '';
    const spy = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') return Reflect.get(target, prop, receiver);
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes('FROM pages p') && sql.includes('ORDER BY p.updated_at DESC')) capturedSql = sql;
          return target.executeRaw(sql, params);
        };
      },
    }) as unknown as BrainEngine;
    await discoverExtractablePages(spy, 'default', undefined, 4);
    expect(capturedSql).toContain('ORDER BY p.updated_at DESC');
    expect(capturedSql).toContain('ORDER BY p.updated_at ASC');
    expect(capturedSql).not.toMatch(/ROW_NUMBER\s*\(/i);
    for (const part of capturedSql.split(/\bFROM pages\b/i).slice(0, -1)) {
      const selectClause = part.slice(part.lastIndexOf('SELECT'));
      expect(selectClause).not.toMatch(/\bcompiled_truth\b/i);
    }
  }, 60_000);
});
