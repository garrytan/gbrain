import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { timelineOperations } from '../src/core/ops/timeline.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('explicit empty window dates are invalid_params, not a dropped filter', async () => {
  const slug = 'notes/regatta';
  await engine.putPage(slug, { type: 'note', title: 'Regatta', compiled_truth: 'Calendar' });
  await engine.addTimelineEntry(slug, { date: '2026-03-01', summary: 'Training' });
  const read = timelineOperations.find(op => op.name === 'get_timeline')!.handler;
  const ctx = { engine, remote: false, sourceId: 'default', config: {} } as unknown as Parameters<typeof read>[0];
  const params = { slug, since: '2026-04-03' };
  expect(await read(ctx, params)).toEqual([]);
  for (const name of ['after', 'before', 'since', 'until']) {
    let code: unknown;
    let result: unknown;
    try {
      result = await read(ctx, { ...params, [name]: '' });
    } catch (error) {
      code = (error as { code?: string }).code;
    }
    expect({ name, code, returned: result === undefined }).toEqual({ name, code: 'invalid_params', returned: true });
  }
});
