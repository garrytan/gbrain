import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { openSegmentedBody } from '../src/core/page-body/read-range.ts';
import { readPageViewDigest, SegmentedDocument, segmentedReadDocument, writePageViewDigest } from '../src/core/page-window/segmented.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { publishSegmentedPage, segmentText } from './helpers/page-body-fixtures.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';

const REVISION = 'legacy-page-view-digest';

async function digestDocument(engine: BrainEngine) {
  const { pageId } = await publishSegmentedPage(engine, 'notes/digest-boundary', [segmentText('digest boundary body\n')], { chunkTexts: true });
  await engine.sealSegmentedPage(pageId, { timelineLead: '' });
  return segmentedReadDocument(engine, await openSegmentedBody(engine, { pageId }));
}

async function expectNamedRefusal(run: () => Promise<unknown>, member: string): Promise<void> {
  let error: { code?: unknown; reason?: unknown; detail?: unknown } | undefined;
  try { await run(); } catch (caught) { error = caught as typeof error; }
  expect(error).toMatchObject({
    code: 'engine_capability_missing',
    reason: 'raw_sql',
    detail: `member=${member} capability=raw_sql outcome=none written=nothing`,
  });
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

if (rustArmRequested()) describe('page-view digest boundaries (rust)', () => {
  let engine: BrainEngine;
  let dir: string;

  beforeAll(async () => {
    const brain = await openRustBrain();
    engine = brain.engine;
    dir = brain.dir;
  });
  afterAll(async () => { await engine.disconnect(); removeBrainDir(dir); });

  test('the historical read and write cache boundaries refuse by their exact names', async () => {
    // The regular segmented get path reaches an older raw-SQL page-body read first. A real document keeps this test
    // at the actual cache boundaries so the two named losses remain independently observable without a bypass.
    const doc = new SegmentedDocument(engine, { pageId: 1 } as never, 0, [], async () => Buffer.alloc(0));
    await expectNamedRefusal(() => readPageViewDigest(doc, REVISION, 'read', 'remote'), 'readPageViewDigest');
    await expectNamedRefusal(() => writePageViewDigest(doc, REVISION, 'read', 'remote', { total_bytes: doc.total, total_lines: 1, sha256: null }), 'writePageViewDigest');
  });
});
