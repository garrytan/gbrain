/**
 * #3683: the empty-fence guard's early return skipped the facts.fence rollup, so doctor extract_health and extract
 * status could not see a phase that held pages. Since GBRA-190 G4 a held page is skipped while the others reconcile, so
 * a held run and a healthy run each book one completed round and no halt. Reads the stored rollup row on a real brain.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE sources SET local_path = '/tmp/gbrain-extract-facts-rollup-test' WHERE id = 'default'`);
  await engine.putPage('people/alice', {
    title: 'people/alice', type: 'person', timeline: '', frontmatter: {},
    compiled_truth: `# Page

## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | A1 | fact | 1.0 | world | medium | 2026-01-01 |  | s |  |
<!--- gbrain:facts:end -->
`,
  });
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM facts');
  await engine.executeRaw('DELETE FROM extract_rollup_7d');
});

describe('extract_facts rollup telemetry (#3683)', () => {
  const rollups = () => engine.executeRaw<{ source_id: string; rounds: number; halts: number }>(
    `SELECT source_id, round_completed_count::int AS rounds, halt_count::int AS halts FROM extract_rollup_7d WHERE kind = 'facts.fence'`);
  const holdPage = () => engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence)
    VALUES ('default', 'people/alice', 'legacy claim', 'fact', 'private', 'medium', now(), 'mcp:put_page', 1.0)`);

  test('a run whose guard holds a page, and a healthy run, each book one completed round and no halt', async () => {
    expect((await runExtractFacts(engine, { slugs: ['people/alice'] })).guardTriggered).toBe(false);
    expect(await rollups()).toEqual([{ source_id: 'default', rounds: 1, halts: 0 }]);
    await holdPage();
    expect((await runExtractFacts(engine, { slugs: ['people/alice'] })).guardTriggered).toBe(true);
    expect(await rollups()).toEqual([{ source_id: 'default', rounds: 2, halts: 0 }]);
  });

  test('a dry run books nothing', async () => {
    await holdPage();
    expect((await runExtractFacts(engine, { slugs: ['people/alice'], dryRun: true })).guardTriggered).toBe(true);
    expect(await rollups()).toEqual([]);
  });
});
