/**
 * Which entity a query names, and whether it asks about now
 * (search/entity-anchor.ts): deterministic, read by fact relevance, slot
 * history and the evidence trim. PGLite, no network.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { asksForCurrentState, namedEntity } from '../src/core/search/entity-anchor.ts';
import type { SearchResult } from '../src/core/types.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

let engine: PGLiteEngine;
let sourceId: string;
const Q = 'Which city does acme-example build widgets in now?';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  sourceId = await newSource(engine);
  await putPage(engine, sourceId, 'companies/acme-example', page('company', 'acme-example', 'acme-example builds widgets in Lisbon.'));
  await putPage(engine, sourceId, 'companies/beta-example', page('company', 'beta-example', 'beta-example builds widgets in Porto.'));
  await putPage(engine, sourceId, 'companies/acme-example-labs', page('company', 'acme-example labs', 'acme-example labs builds gadgets.', 'date: 2026-01-01\n'));
  for (let i = 1; i <= 8; i++) {
    const day = String(i).padStart(2, '0');
    await putPage(engine, sourceId, `notes/acme-update-${i}`, page('note', `update ${i}`, `As of 2026-03-${day}, acme-example builds widgets in City${i}. Widgets and cities and widgets.`, `date: 2026-03-${day}\n`));
  }
  await putPage(engine, sourceId, 'notes/acme-update-9', page('note', 'update 9', 'As of 2026-03-20, acme-example builds widgets in Secretville.', 'date: 2026-03-20\nvisibility: private\n'));
  for (let i = 1; i <= 12; i++) await putPage(engine, sourceId, `notes/widget-chatter-${i}`, page('note', `chatter ${i}`, `Which city builds widgets now? Widgets widgets widgets city ${i}.`));
}, 120_000);

afterAll(async () => { await engine?.disconnect(); }, 60_000);

const query = async (params: Record<string, unknown>) => await handleToolCall(engine, 'query', { query: Q, expand: false, use_cache: false, source_id: sourceId, ...params }) as SearchResult[];

describe('detection', () => {
  test('current-state cues', () => {
    for (const q of ['Where is acme-example based now?', 'What is the latest on acme-example?', 'Who currently leads acme-example?', 'Is acme-example still in Lisbon?']) expect(asksForCurrentState(q)).toBe(true);
    for (const q of ['Where was acme-example founded?', 'acme-example widgets', 'Nowhere near acme-example']) expect(asksForCurrentState(q)).toBe(false);
  });

  test('exactly one named entity page; a title inside a longer matched title is the same mention', async () => {
    expect((await namedEntity(engine, Q, { sourceId }))?.slug).toBe('companies/acme-example');
    expect((await namedEntity(engine, 'What does acme-example labs build now?', { sourceId }))?.slug).toBe('companies/acme-example-labs');
    expect(await namedEntity(engine, 'Do acme-example and beta-example build widgets now?', { sourceId })).toBeNull();
    expect(await namedEntity(engine, 'Which city builds widgets now?', { sourceId })).toBeNull();
  });
});
