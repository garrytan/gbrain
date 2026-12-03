/** #10993 — `extract --stale --limit N` must bound the pages processed, and reject invalid values. */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { runExtract } from '../src/commands/extract.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30_000);
afterAll(async () => { await engine.disconnect(); }, 30_000);
beforeEach(async () => {
  await resetPgliteState(engine);
  for (let i = 0; i < 5; i++) {
    await engine.executeRaw(
      `INSERT INTO pages (slug, source_id, type, title, compiled_truth, timeline)
       VALUES ($1, 'default', 'note', $1, 'Plain page.', '')`, [`notes/p${i}`]);
  }
});

async function stampedCount(): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    'SELECT count(*)::int AS n FROM pages WHERE links_extracted_at IS NOT NULL');
  return row!.n;
}

describe('extract --stale --limit', () => {
  test('processes at most the requested number of pages', async () => {
    const out = console.log;
    console.log = () => {};
    try { await runExtract(engine, ['--stale', '--limit', '2']); } finally { console.log = out; }
    expect(await stampedCount()).toBe(2);
  });

  test('rejects a non-positive limit explicitly', async () => {
    let err: unknown;
    try { await runExtract(engine, ['--stale', '--limit', '0']); } catch (e) { err = e; }
    expect(String((err as Error)?.message ?? err)).toContain('--limit');
    expect(await stampedCount()).toBe(0);
  });
});
