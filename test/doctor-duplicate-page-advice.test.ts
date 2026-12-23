/**
 * `content_hash_duplicates` names a delete command only for a top-level page that holds nothing its copy in a folder does
 * not hold. The advice is followed literally by people and agents, and the purge 72 hours later is final, so a page with
 * its own file, inbound links, timeline, facts, attachments or history is listed for a person to decide. PGLite, and an
 * isolated Postgres database when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { checkContentHashDuplicates } from '../src/commands/doctor/checks/extraction-sync.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function repo(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-dup-advice-'));
  dirs.push(dir);
  for (const file of files) { mkdirSync(dirname(join(dir, file)), { recursive: true }); writeFileSync(join(dir, file), 'Ship the importer in spring.\n'); }
  return dir;
}

for (const kind of testBackends()) describe(`delete advice for duplicate pages (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); });
  beforeEach(async () => {
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw('DELETE FROM slug_aliases');
    await engine.executeRaw('DELETE FROM pages');
    await engine.executeRaw(`DELETE FROM sources WHERE id <> 'default'`);
    await engine.executeRaw(`UPDATE sources SET local_path = NULL WHERE id = 'default'`);
  });

  const page = (slug: string, hash = 'same', sourceId = 'default', sourcePath: string | null = null) => engine.executeRaw(
    `INSERT INTO pages (slug, source_id, type, page_kind, title, compiled_truth, timeline, frontmatter, content_hash, source_path)
     VALUES ($1, $2, 'note', 'markdown', $1, 'Ship the importer in spring.', '', '{}'::jsonb, $3, $4)`, [slug, sourceId, hash, sourcePath]);
  const id = async (slug: string) => (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id;
  const advice = async () => {
    const check = await checkContentHashDuplicates(engine);
    expect(check.status).toBe('warn');
    return { message: String(check.message), details: check.details as Record<string, unknown> };
  };

  test('two pages whose names have nothing in common are listed without a command', async () => {
    await page('roadmap');
    await page('archive/plan-2025');
    const { message, details } = await advice();
    expect(message).not.toContain('gbrain delete');
    expect(message).toContain('roadmap == archive/plan-2025');
    expect(details).toMatchObject({ pair_count: 0, distinct_slug_group_count: 1 });
  });

  test('a wrong-root import with nothing of its own keeps the command', async () => {
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repo(['people/alice-example.md'])]);
    await page('people/alice-example', 'same', 'default', 'people/alice-example.md');
    await page('alice-example', 'same', 'default', 'alice-example.md');
    const { message, details } = await advice();
    expect(message).toContain('alice-example <-> people/alice-example');
    expect(message).toContain('Fix: GBRAIN_SOURCE=default gbrain delete <bare-slug> --force for each pair.');
    expect(details).toMatchObject({ pair_count: 1, undecided_pair_count: 0 });
  });

  test('the rows both pages derive from the same body do not block the command', async () => {
    await page('people/alice-example');
    await page('alice-example');
    await page('companies/acme-example', 'acme');
    for (const slug of ['people/alice-example', 'alice-example']) {
      await engine.addLinksBatch([{ from_slug: slug, to_slug: 'companies/acme-example', link_type: 'mentions', link_source: 'markdown' }]);
      await engine.addTimelineEntry(slug, { date: '2026-03-01', source: 'notes', summary: 'Joined', detail: '' });
      await engine.addTag(slug, 'founder');
    }
    expect((await advice()).message).toContain('gbrain delete <bare-slug> --force');
  });

  const holds: Array<[string, () => Promise<unknown>]> = [
    ['a file of its own', () => engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repo(['roadmap.md', 'archive/roadmap.md'])])],
    ['files that cannot be checked here', () => engine.executeRaw(`UPDATE sources SET local_path = '/nonexistent/example-brain' WHERE id = 'default'`)],
    ['a link to it', () => engine.addLinksBatch([{ from_slug: 'notes/a', to_slug: 'roadmap', link_type: 'references', link_source: 'manual' }])],
    ['a link a person added on it', () => engine.addLinksBatch([{ from_slug: 'roadmap', to_slug: 'notes/a', link_type: 'references', link_source: 'manual' }])],
    ['a timeline entry', () => engine.addTimelineEntry('roadmap', { date: '2026-03-01', source: 'meeting', summary: 'Importer approved', detail: '' })],
    ['a tag', () => engine.addTag('roadmap', 'keep')],
    ['raw data', () => engine.putRawData('roadmap', 'example', { a: 1 })],
    ['an earlier version', () => engine.createVersion('roadmap')],
    ['a fact about it', () => engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, source) VALUES ('default', 'roadmap', 'The roadmap was approved', 'fact', 'example')`)],
    ['a take', async () => engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder) VALUES ($1, 1, 'It ships in spring', 'take', 'world')`, [await id('roadmap')])],
    ['an attachment', async () => engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, mime_type, size_bytes, content_hash) VALUES ('default', 'roadmap', $1, 'a.pdf', 'example/a.pdf', 'application/pdf', 1, 'x')`, [await id('roadmap')])],
    ['an older name that leads to it', () => engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ('default', 'plan', 'roadmap')`)],
  ];
  for (const [what, add] of holds) test(`a top-level page with ${what} is left to the person`, async () => {
    await page('roadmap');
    await page('archive/roadmap');
    await page('notes/a', 'other');
    await add();
    const { message, details } = await advice();
    expect(message).not.toContain('gbrain delete');
    expect(message).toContain('roadmap <-> archive/roadmap');
    expect(details).toMatchObject({ pair_count: 1, undecided_pair_count: 1, sample_pairs: [] });
  });

  test('a safe pair keeps its command and a pair that would lose something is listed apart', async () => {
    await page('people/alice-example', 'a');
    await page('alice-example', 'a');
    await page('roadmap', 'b');
    await page('archive/roadmap', 'b');
    await engine.addTimelineEntry('roadmap', { date: '2026-03-01', source: 'meeting', summary: 'Importer approved', detail: '' });
    const { message, details } = await advice();
    const [removable, undecided] = [message.slice(0, message.indexOf('Fix: ')), message.slice(message.indexOf('Fix: '))];
    expect(removable).toContain('alice-example <-> people/alice-example');
    expect(removable).not.toContain('roadmap');
    expect(undecided).toContain('roadmap <-> archive/roadmap');
    expect(details).toMatchObject({ pair_count: 2, undecided_pair_count: 1, sample_pairs: ['alice-example <-> people/alice-example'] });
  });

  test('pairs in several sources say which source each one is in', async () => {
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('acme-wiki', 'acme-wiki')`);
    await page('people/alice-example', 'a', 'acme-wiki');
    await page('alice-example', 'a', 'acme-wiki');
    await page('people/bob-example', 'b');
    await page('bob-example', 'b');
    const { message } = await advice();
    expect(message).toContain('alice-example <-> people/alice-example (source acme-wiki)');
    expect(message).toContain('bob-example <-> people/bob-example (source default)');
  });
});
