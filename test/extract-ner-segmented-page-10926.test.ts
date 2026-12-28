/**
 * #10926: extract-ner skips real segmented pages (body_storage='segmented', whose
 * compiled_truth/timeline getters throw page_body_segmented) and surfaces
 * skipped_segmented in both extractNerLinks and CLI --json output, while continuing
 * to link later pages and still propagating every non-segmented error.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import { runExtract } from '../src/commands/extract.ts';
import type { BrainEngine } from '../src/core/engine.ts';

const MB = 1024 * 1024;
let engine: PGLiteEngine;

async function put(slug: string, type: string, title: string, body: string): Promise<void> {
  await engine.putPage(slug, {
    type: type as never,
    title,
    compiled_truth: body,
    timeline: '',
    frontmatter: {},
    effective_date: new Date('2026-04-20T00:00:00.000Z'),
  });
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.setConfig('pages.segmented_storage', 'on');
  await put('companies/acme-example', 'company', 'Acme Example', 'Acme Example builds widgets.');
  const bigBody = Array.from({ length: Math.ceil((1.4 * MB) / 36) }, (_, i) => `Session line ${String(i).padStart(7, '0')}: Acme Example.`).join('\n');
  const imported = await importFromContent(
    engine,
    'notes/aaa-segmented',
    `---\ntitle: Big Segmented Note\ntype: note\n---\n${bigBody}\n`,
    { sourceId: 'default', noEmbed: true },
  );
  if (imported.status !== 'imported') throw new Error(`seed import failed: ${imported.status}`);
  await put('people/dana-example', 'person', 'Dana Example', 'Dana Example works at Acme Example.');
}, 120_000);

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM links');
});

afterAll(async () => {
  await engine.disconnect();
});

describe('extractNerLinks segmented-page handling (#10926)', () => {
  test('skips a real segmented page (body_storage=segmented), reports skipped_segmented in API and CLI --json, and links later pages', async () => {
    const segRows = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE body_storage='segmented'`);
    expect(segRows.map(r => r.slug)).toEqual(['notes/aaa-segmented']);

    const dry = await extractNerLinks(engine, { dryRun: true });
    expect(dry.skipped_segmented).toBe(1);
    expect(dry.created).toBeGreaterThan(0);

    const beforeRows = await engine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/dana-example'`,
    );
    expect(beforeRows).toEqual([]);

    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try {
      await runExtract(engine, ['links', '--source', 'db', '--ner', '--json']);
    } finally {
      spy.mockRestore();
    }
    const cliJson = JSON.parse(lines.join('\n')) as { links_created: number; skipped_segmented?: number };
    expect(cliJson.skipped_segmented).toBe(1);
    expect(cliJson.links_created).toBeGreaterThan(0);

    const rows = await engine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/dana-example'`,
    );
    expect(rows.map(r => r.to_slug)).toEqual(['companies/acme-example']);
  }, 120_000);

  test('all-segmented walk completes cleanly with accurate skipped_segmented count', async () => {
    const wrapped = Object.create(engine) as BrainEngine;
    wrapped.getPage = async () => {
      throw new OperationError('page_body_segmented', 'page stores its body in segments', 'read it by block');
    };
    const res = await extractNerLinks(wrapped, { dryRun: true });
    expect(res.pages).toBe(0);
    expect(res.created).toBe(0);
    expect(res.skipped_segmented).toBe(3);
  });

  test('non-segmented content errors and infrastructure errors still propagate', async () => {
    const contentWrapped = Object.create(engine) as BrainEngine;
    contentWrapped.getPage = async (slug, opts) => {
      if (slug === 'people/dana-example') {
        throw new OperationError('content_rejected', 'corrupt page payload', 'inspect page');
      }
      return engine.getPage(slug, opts);
    };
    await expect(extractNerLinks(contentWrapped, { dryRun: true })).rejects.toMatchObject({ code: 'content_rejected' });

    const dbWrapped = Object.create(engine) as BrainEngine;
    dbWrapped.getPage = async (slug, opts) => {
      if (slug === 'people/dana-example') {
        throw Object.assign(new Error('permission denied for table pages'), { code: '42501' });
      }
      return engine.getPage(slug, opts);
    };
    await expect(extractNerLinks(dbWrapped, { dryRun: true })).rejects.toThrow(/permission denied/);
  });
});
