import { expect, test, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractTimelineFromDB } from '../src/commands/extract-timeline-db.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('a database timeline preview omits rows already stored', async () => {
  await engine.executeRaw(
    "INSERT INTO pages(source_id, slug, type, title, compiled_truth, timeline, frontmatter) " +
    "VALUES ('default', 'people/grower', 'person', 'Grower', 'Season', $1, '{}')",
    ['## Timeline\n- **2025-05-04** | Planted seeds'],
  );
  const extract = (dryRun: boolean) => extractTimelineFromDB(engine, { dryRun, jsonMode: false, quiet: true });
  const before = await extract(true);
  const first = await extract(false);
  const preview = await extract(true);
  const repeat = await extract(false);
  expect(before.created).toBe(1);
  expect(first.created).toBe(1);
  expect(preview.created).toBe(repeat.created);
  expect(preview.created).toBe(0);
});
