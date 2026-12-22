import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { timelineOperations } from '../src/core/ops/timeline.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('notes/regatta', { type: 'note', title: 'Regatta', compiled_truth: 'Calendar' });
  await engine.addTimelineEntry('notes/regatta', { date: '2026-03-01', summary: 'Training' });
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11549: get_timeline rejects empty string window dates', () => {
  test('explicit empty string for after, before, since, or until throws invalid_params', async () => {
    const op = timelineOperations.find(o => o.name === 'get_timeline')!;
    const ctx = { engine, remote: false, sourceId: 'default' } as unknown as OperationContext;
    for (const field of ['after', 'before', 'since', 'until'] as const) {
      let code: string | undefined;
      try {
        await op.handler(ctx, { slug: 'notes/regatta', [field]: '' });
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe('invalid_params');
    }
    const ok = (await op.handler(ctx, { slug: 'notes/regatta', after: '2026-01-01' })) as unknown[];
    expect(ok.length).toBe(1);
  });
});
