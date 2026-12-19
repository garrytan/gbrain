/**
 * The deleted-page fact-expiry pre-pass of extract_facts honors the abort
 * signal, so a cancelled or out-of-budget run cannot replay every soft-deleted
 * page ahead of the passes behind it (#12833). Real PGLite, no provider calls.
 */
import { test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { renderFactsTable } from '../src/core/facts-fence.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('an aborted run expires no facts of soft-deleted pages', async () => {
  const slug = 'people/jo-example';
  const fence = renderFactsTable([{ rowNum: 1, claim: 'Runs the example lab', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', active: true }] as never);
  await engine.putPage(slug, { title: 'Jo', type: 'person', compiled_truth: `Profile\n\n${fence}`, frontmatter: {}, timeline: '' });
  await engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
    VALUES ('default', $1, 'Runs the example lab', 'fact', 'world', 'test', 1, $1)`, [slug]);
  await engine.softDeletePage(slug, { sourceId: 'default' });

  const controller = new AbortController();
  controller.abort();
  let outcome: { expired?: number; error?: string };
  try {
    const result = await runExtractFacts(engine, { sourceId: 'default', slugs: [], signal: controller.signal });
    outcome = { expired: result.factsExpiredForDeletedPages };
  } catch (error) {
    outcome = { error: String(error) };
  }
  const active = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL`, [slug]);
  expect(outcome.error).toBeUndefined();
  expect(outcome.expired).toBe(0);
  expect(active[0].n).toBe(1);
});
