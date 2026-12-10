import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runSegmentedBackstop } from '../src/core/facts/backstop-segments.ts';
import { segmentPage } from './helpers/segmented-chunks-fixture.ts';
import { PAID_MODEL } from './helpers/conversation-facts-incremental-cases.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('a window aborted mid-extraction stays replayable; a clean empty replay settles it once', async () => {
  const { pageId } = await segmentPage(engine, 'copper-ledger', { generation: 1,
    occurrences: [{ id: 1, byteStart: 0, genFrom: 1, chunks: [{ text: 'Copper was recorded in the ledger.' }] }] });
  const base = { engine, page: { id: pageId, body_storage: 'segmented' as const }, model: PAID_MODEL, observation: null };
  const cancel = new AbortController();
  // The pipeline returns zero inserts (no skipped_reason) when cancelled mid-flight.
  await runSegmentedBackstop({ ...base, signal: cancel.signal, extract: async () => { cancel.abort(); return { inserted: 0 }; } });
  const [stored] = await engine.readSegmentDerivations(pageId, { kind: 'facts_backstop' });
  expect(stored?.state).toBe('partial');
  let calls = 0;
  const replay = () => runSegmentedBackstop({ ...base, extract: async () => { calls++; return { inserted: 0 }; } });
  await replay();
  expect(calls).toBe(1);
  await replay();
  expect(calls).toBe(1);
});
