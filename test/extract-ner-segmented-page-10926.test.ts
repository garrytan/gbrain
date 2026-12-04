/**
 * #10926: extract-ner skips pages whose body is stored in segments
 * (page_body_segmented) and reports skipped_segmented, while continuing to
 * extract later pages and still propagating every other error.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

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

describe('extractNerLinks segmented-page handling (#10926)', () => {
  test('skips a page_body_segmented page, reports skipped_segmented, and links later pages', async () => {
    await put('companies/acme-example', 'company', 'Acme Example', 'Acme Example builds widgets.');
    await put('notes/aaa-segmented', 'note', 'Segmented', 'Acme Example is mentioned here.');
    await put('people/dana-example', 'person', 'Dana Example', 'Dana Example works at Acme Example.');

    const wrapped = Object.create(engine) as BrainEngine;
    wrapped.getPage = async (slug, opts) => {
      if (slug === 'notes/aaa-segmented') {
        throw new OperationError('page_body_segmented', 'page stores its body in segments', 'read it by block');
      }
      return engine.getPage(slug, opts);
    };

    const dry = await extractNerLinks(wrapped, { dryRun: true });
    expect(dry.skipped_segmented).toBe(1);
    expect(dry.created).toBeGreaterThan(0);

    const beforeRows = await engine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/dana-example'`,
    );
    expect(beforeRows).toEqual([]);

    const res = await extractNerLinks(wrapped);
    expect(res.skipped_segmented).toBe(1);
    expect(res.created).toBeGreaterThan(0);

    const rows = await engine.executeRaw<{ to_slug: string }>(
      `SELECT t.slug AS to_slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/dana-example'`,
    );
    expect(rows.map(r => r.to_slug)).toEqual(['companies/acme-example']);
  });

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
      if (slug === 'notes/aaa-segmented') {
        throw new OperationError('content_rejected', 'corrupt page payload', 'inspect page');
      }
      return engine.getPage(slug, opts);
    };
    await expect(extractNerLinks(contentWrapped, { dryRun: true })).rejects.toMatchObject({ code: 'content_rejected' });

    const dbWrapped = Object.create(engine) as BrainEngine;
    dbWrapped.getPage = async (slug, opts) => {
      if (slug === 'notes/aaa-segmented') {
        throw Object.assign(new Error('permission denied for table pages'), { code: '42501' });
      }
      return engine.getPage(slug, opts);
    };
    await expect(extractNerLinks(dbWrapped, { dryRun: true })).rejects.toThrow(/permission denied/);
  });
});
