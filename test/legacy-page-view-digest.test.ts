import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { readPageViewDigest, segmentedReadDocument, writePageViewDigest } from '../src/core/page-window/segmented.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { publishSegmentedPage, segmentText } from './helpers/page-body-fixtures.ts';
import { testBackends } from './helpers/test-backends.ts';

const REVISION = 'legacy-page-view-digest';

async function digestDocument(engine: BrainEngine) {
  const { pageId } = await publishSegmentedPage(engine, 'notes/digest-boundary', [segmentText('digest boundary body\n')], { chunkTexts: true });
  await engine.sealSegmentedPage(pageId, { timelineLead: '' });
  return segmentedReadDocument(engine, await openSegmentedBody(engine, { pageId }));
}

for (const backend of testBackends()) {
  describe(`page-view digest boundaries (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    });
    afterAll(async () => { await close(); });

    test('the historical read and write cache boundaries retain SQL behavior', async () => {
      const doc = await digestDocument(engine);
      const digest = { total_bytes: doc.total, total_lines: await doc.totalLines(), sha256: 'a'.repeat(64) };
      await writePageViewDigest(doc, REVISION, 'read', 'remote', digest);
      expect(await readPageViewDigest(doc, REVISION, 'read', 'remote')).toEqual(digest);
    });
  });
}

