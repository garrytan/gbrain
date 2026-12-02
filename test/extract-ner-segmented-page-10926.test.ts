/**
 * #10926: extract-ner must skip a page stored in segments (getPage refuses it
 * with page_body_segmented) instead of dying; other pages still get links.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { extractNerLinks } from '../src/core/extract-ner.ts';
import type { BrainEngine } from '../src/core/engine.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 240_000);

afterAll(async () => {
  await engine.disconnect();
});

async function put(slug: string, type: string, title: string, body: string): Promise<void> {
  await engine.putPage(slug, {
    type: type as never, title, compiled_truth: body, timeline: '', frontmatter: {},
    effective_date: new Date('2026-04-20T00:00:00.000Z'),
  });
}

test('a segmented page is skipped and later pages are still linked', async () => {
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
  let outcome: { result?: { created: number }; error?: string } = {};
  try {
    outcome = { result: await extractNerLinks(wrapped) };
  } catch (e) {
    outcome = { error: e instanceof Error ? e.message : String(e) };
  }
  expect(outcome.error).toBeUndefined();
  const rows = await engine.executeRaw<{ to_slug: string }>(
    `SELECT t.slug AS to_slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.slug = 'people/dana-example'`);
  expect(rows.map((r) => r.to_slug)).toEqual(['companies/acme-example']);
});
