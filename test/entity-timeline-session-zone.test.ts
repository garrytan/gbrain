/**
 * entity_timeline after/before and find_anomalies day windows are UTC days whatever the session TimeZone is.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { localCtx, newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

const ENTITY = 'people/dana-example';
let engine: PGLiteEngine;
let sourceId: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  sourceId = await newSource(engine);
  await putPage(engine, sourceId, ENTITY, page('person', 'Dana example', 'Dana example is a person.'));
  for (const [text, at] of [['deposit', '2026-06-17T00:00:00Z'], ['contract', '2026-06-18T00:00:00Z'], ['furniture', '2026-06-19T00:00:00Z']] as const) {
    await engine.executeRaw(
      `INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from)
       VALUES ($1, $2, $3, 'fact', 'test', 'world', 1, $4::timestamptz)`, [sourceId, ENTITY, `Dana ${text}.`, at]);
  }
  for (const [i, at] of ['2026-12-16T03:00:00Z', '2026-12-16T12:00:00Z', '2026-12-15T20:00:00Z', '2026-12-14T12:00:00Z'].entries()) {
    await putPage(engine, sourceId, `meetings/m${i}`, page('meeting', `Meeting ${i}`, `Meeting ${i} notes.`));
    await engine.executeRaw(`UPDATE pages SET updated_at = $1::timestamptz WHERE source_id = $2 AND slug = $3`, [at, sourceId, `meetings/m${i}`]);
  }
}, 120_000);

afterAll(async () => {
  await engine?.disconnect();
}, 60_000);

async function inZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
  await engine.executeRaw(`SET TIME ZONE '${zone}'`);
  try { return await fn(); } finally { await engine.executeRaw(`SET TIME ZONE 'UTC'`); }
}

describe('session time zone does not move UTC day bounds', () => {
  test('entity_timeline after=before selects the facts of that UTC day', async () => {
    const day = async () => {
      const view = await operationsByName.entity_timeline!.handler(localCtx(engine, sourceId), { slug: ENTITY, after: '2026-06-18', before: '2026-06-18' }) as Record<string, any>;
      return view.events.map((e: { text: string }) => e.text);
    };
    const utc = await inZone('UTC', day);
    expect(utc).toEqual(['Dana contract.']);
    expect(await inZone('America/Los_Angeles', day)).toEqual(utc);
    expect(await inZone('Asia/Tokyo', day)).toEqual(utc);
  });

  test('find_anomalies counts the UTC day for the window', async () => {
    const count = async () => {
      const rows = await engine.findAnomalies({ since: '2026-12-16', lookback_days: 14, sigma: 0 } as any);
      return rows.filter(r => r.cohort_value === 'meeting').map(r => r.count);
    };
    const utc = await inZone('UTC', count);
    expect(utc).toEqual([2]);
    expect(await inZone('America/Los_Angeles', count)).toEqual(utc);
    expect(await inZone('Asia/Tokyo', count)).toEqual(utc);
  });
});
