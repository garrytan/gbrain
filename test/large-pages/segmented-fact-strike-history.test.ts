import { afterAll, beforeAll, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { forgetFactInFence } from '../../src/core/facts/forget.ts';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { materializeSegmentedBody } from '../../src/core/page-body/ingest.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { segmentedPageRow } from '../helpers/segmented-page-checks.ts';
import { emptyHome, withEnv } from '../helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from '../helpers/write-attribution.ts';

const home = emptyHome();
let engine: PGLiteEngine;

beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await registerLocalWriter(engine, 'cli');
  await engine.setConfig('pages.segmented_storage', 'on');
}), 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

for (const action of ['forget', 'supersede'] as const) {
  test(`${action} saves the segmented fence's previous generation once`, async () => withEnv({ GBRAIN_HOME: home }, async () => {
    const slug = `notes/${action}-history`;
    const claim = `A preference for the ${action} case`;
    const fence = renderFactsTable([{ rowNum: 1, claim, active: true, kind: 'preference', source: 'test', visibility: 'world', confidence: 1, notability: 'medium' }]);
    const content = `# Seating\n\n## Facts\n\n${fence}\n\n` + 'Seat assignments for the next session.\n'.repeat(28_000);
    await importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default' });
    const before = await segmentedPageRow(engine, slug);
    expect(before.body_storage).toBe('segmented');
    expect(await engine.getVersions(slug)).toHaveLength(0);

    const result = await withCoordinatedWrite(engine, ['default'], async () => {
      const { ids } = await engine.insertFacts([{ fact: claim, source: 'test', entity_slug: slug, visibility: 'world', source_markdown_slug: slug, row_num: 1 }], { source_id: 'default' });
      return forgetFactInFence(engine, ids[0]!, action === 'supersede' ? { supersededBy: { rowNum: null } } : {});
    }, TEST_WRITE_ATTRIBUTION);

    expect(result).toMatchObject({ ok: true, path: 'legacy_db' });
    const after = await segmentedPageRow(engine, slug);
    expect(after.body_generation).toBe(before.body_generation + 1);
    expect(after.knowledge_revision).not.toBe(before.knowledge_revision);
    expect((await materializeSegmentedBody(engine, before.id, 'default')).compiled_truth.includes(`~~${claim}~~`)).toBe(true);
    const versions = await engine.getVersions(slug, { sourceId: 'default', includeBody: false });
    expect(versions).toHaveLength(1);
    expect(versions[0]).toMatchObject({ knowledge_revision: before.knowledge_revision, body_generation: before.body_generation, content_hash: before.content_hash });
    const saved = await materializeSegmentedBody(engine, before.id, 'default', { generation: before.body_generation });
    expect(saved.compiled_truth.includes(fence)).toBe(true);
  }), 120_000);
}
