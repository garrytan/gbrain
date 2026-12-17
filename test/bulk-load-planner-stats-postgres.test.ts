/**
 * On Postgres a new brain's tables grow from empty while the import's prepared
 * statements keep the plans they got when the tables were empty. Bulk import
 * and the stale link drain must ANALYZE as the tables grow (before the pass
 * ends), a bounded number of times, and leave an established brain alone.
 * Autovacuum is off on the tables under test so only the code under test
 * analyzes them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { __testing } from '../src/core/planner-stats.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const PAGES = 700;
const run = process.env.DATABASE_URL ? describe : describe.skip;

run('planner statistics during a bulk load (postgres)', () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let dir: string;

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine;
    close = pg.close;
    for (const table of ['pages', 'content_chunks', 'tags', 'links', 'link_relationships', 'link_transitions', 'timeline_entries', 'wanted_links', 'page_write_guards', 'page_aliases']) {
      await engine.executeRaw(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
    }
    dir = mkdtempSync(join(tmpdir(), 'gbrain-bulk-stats-'));
    mkdirSync(join(dir, 'notes'));
    const filler = Array.from({ length: 60 }, (_, i) => `Sentence ${i} of an ordinary paragraph about the quarterly plan.`).join(' ');
    for (let i = 0; i < PAGES; i++) {
      const related = [1, 7, 31, 101].map(step => `[[notes/page-${(i + step) % PAGES}]]`).join(' and ');
      writeFileSync(join(dir, 'notes', `page-${i}.md`), `---\ntitle: Page ${i}\ntype: note\ntags: [bulk, t${i % 5}]\n---\n# Page ${i}\n\n${filler}\n\nRelated: ${related}\n`);
    }
  }, 180_000);
  afterAll(async () => {
    __testing.hooks.onAnalyzed = undefined;
    if (dir) rmSync(dir, { recursive: true, force: true });
    await close?.();
  });

  async function analyzedDuring(fn: () => Promise<unknown>): Promise<string[]> {
    const tables: string[] = [];
    __testing.hooks.onAnalyzed = async (_engine, event) => { tables.push(event.table); };
    try { await fn(); } finally { __testing.hooks.onAnalyzed = undefined; }
    return tables;
  }
  const estimatedRows = async (table: string) => Number((await engine.executeRaw<{ n: number }>(
    'SELECT reltuples::float8 AS n FROM pg_class WHERE oid = to_regclass($1)', [table]))[0]!.n);

  test('import analyzes pages while the files are still going in', async () => {
    let seen = 0;
    let estimateMidway = -1;
    const tables = await analyzedDuring(() => withEnv({ GBRAIN_HOME: dir }, () => runImport(engine, [dir, '--no-embed', '--allow-noncanonical-root'], {
      noExtract: true,
      onFileResult: async () => {
        if (++seen === PAGES - 50) estimateMidway = await estimatedRows('pages');
      },
    } as never)));
    expect(seen).toBe(PAGES);
    expect(estimateMidway).toBeGreaterThan(PAGES / 8);
    const pageAnalyzes = tables.filter(t => t === 'pages').length;
    expect(pageAnalyzes).toBeGreaterThanOrEqual(1);
    expect(pageAnalyzes).toBeLessThanOrEqual(PAGES / 100);
  }, 300_000);

  test('the stale link drain analyzes links as they fill', async () => {
    expect(await estimatedRows('links')).toBeLessThanOrEqual(0);
    const tables = await analyzedDuring(() => extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true, mentions: false }));
    expect(tables).toContain('links');
    expect(await estimatedRows('links')).toBeGreaterThan(0);
  }, 300_000);

  test('planner.auto_analyze=false: no ANALYZE', async () => {
    await engine.executeRaw('UPDATE pages SET links_extracted_at = NULL');
    const tables = await withEnv({ GBRAIN_PLANNER_AUTO_ANALYZE: 'false' }, () =>
      analyzedDuring(() => extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, catchUp: true, mentions: false })));
    expect(tables).toEqual([]);
  }, 300_000);
});
