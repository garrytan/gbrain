/**
 * `content_hash_duplicates` never tells anyone to delete a page. A note copied into an archive folder has the same text as
 * the original, but not its links, timeline, facts, takes or history, and people and agents follow doctor's commands
 * literally: the purge 72 hours after the delete is final. PGLite, and an isolated Postgres database when DATABASE_URL is
 * set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkContentHashDuplicates } from '../src/commands/doctor/checks/extraction-sync.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const kind of testBackends()) describe(`advice for duplicate pages (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM pages');
    for (const slug of ['roadmap', 'notes/a']) await engine.executeRaw(
      `INSERT INTO pages (slug, type, page_kind, title, compiled_truth, content_hash) VALUES ($1, 'note', 'markdown', $1, 'Ship the importer in spring.', $1)`, [slug]);
    await engine.addLinksBatch([{ from_slug: 'notes/a', to_slug: 'roadmap', link_type: 'references', link_source: 'manual' }]);
    await engine.addTimelineEntry('roadmap', { date: '2026-03-01', source: 'meeting', summary: 'Importer approved', detail: '' });
  });

  for (const [what, copy, listed] of [
    ['with an unrelated name', 'archive/plan-2025', 'roadmap == archive/plan-2025'],
    ['with the same name', 'archive/roadmap', 'roadmap <-> archive/roadmap'],
  ] as const) test(`a copy in a folder ${what} is listed without a delete command`, async () => {
    await engine.executeRaw(
      `INSERT INTO pages (slug, type, page_kind, title, compiled_truth, content_hash) VALUES ($1, 'note', 'markdown', $1, 'Ship the importer in spring.', 'roadmap')`, [copy]);
    const check = await checkContentHashDuplicates(engine);
    expect(check.status).toBe('warn');
    expect(check.message).toContain(listed);
    expect(JSON.stringify(check)).not.toMatch(/gbrain (delete|pages)|--force|--purge/);
  });
});
