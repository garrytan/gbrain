import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { prepareMarkdownChunks } from '../src/core/markdown-chunks.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

async function page(slug: string, body: string): Promise<void> {
  await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: body });
  await installFixtureChunks(engine, slug, await prepareMarkdownChunks({ compiled_truth: body, timeline: '' }));
}

describe('keyword search inside spaceless scripts (#11599)', () => {
  test('Thai word inside a sentence finds the page', async () => {
    await page('notes/plan', 'สัปดาห์หน้าเราจะประชุมเรื่องแผนโครงการ');
    const rows = await engine.searchKeyword('ประชุม');
    expect(rows.map((r) => r.slug)).toEqual(['notes/plan']);
  });

  test('Khmer word inside a sentence finds the page', async () => {
    await page('notes/km', 'យើងនឹងប្រជុំអំពីផែនការគម្រោងសប្តាហ៍ក្រោយ');
    const rows = await engine.searchKeyword('ផែនការ');
    expect(rows.map((r) => r.slug)).toEqual(['notes/km']);
  });
});
