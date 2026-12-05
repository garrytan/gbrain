/**
 * Migration 0.32.2 verify on a segmented canonical page (#10996).
 *
 * Protects: verify reads a segmented page's whole body through the bounded
 * segment reader and compares its facts fence to the index like an inline page.
 * Fails when: verify reports `page_body_segmented` for a segmented page whose
 * fence matches its index rows, or accepts a segmented page missing an indexed row.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { __testing } from '../src/commands/migrations/v0_32_2.ts';
import type { OrchestratorOpts } from '../src/commands/migrations/types.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createSegmentedPage } from './helpers/segmented-page.ts';

const OPTS: OrchestratorOpts = { yes: true, dryRun: false, noAutopilotInstall: true };
const FENCE = `<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | Founded Acme | fact | 1 | private | medium | 2020-01-01 |  | test |  |
<!--- gbrain:facts:end -->
`;

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
});
afterAll(async () => { await engine.disconnect(); });

async function seedFact(slug: string, rowNum: number) {
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, valid_from, source, confidence, row_num, source_markdown_slug)
     VALUES ('default', $1, 'Founded Acme', 'fact', 'private', 'medium', now(), 'mcp:put_page', 1.0, $2, $1)`, [slug, rowNum]);
}

test('segmented page with a matching fence verifies; a missing indexed row still fails', async () => {
  await createSegmentedPage(engine, { slug: 'people/seg-ok', truth: `# Alice\n\n${FENCE}` });
  await seedFact('people/seg-ok', 1);
  const ok = await __testing.phaseCVerify(engine, OPTS);
  expect(ok).toMatchObject({ status: 'complete', detail: 'pages_checked=1' });

  await seedFact('people/seg-ok', 2);
  const drift = await __testing.phaseCVerify(engine, OPTS);
  expect(drift.status).toBe('failed');
  expect(drift.detail).toContain('not in fence: 2');
});
