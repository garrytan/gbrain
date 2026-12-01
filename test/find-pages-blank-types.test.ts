import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { findPagesOperations } from '../src/core/ops/find-pages.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

let engine: PGLiteEngine;
const find = findPagesOperations[0]!;
const ctx = () => ({
  engine,
  config: {} as any,
  logger: { info() {}, warn() {}, error() {} },
  dryRun: false,
  remote: false,
  sourceId: '__all__',
} as OperationContext);
const params = { pattern: 'fixture/synthetic-probe*' };

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
  await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('synthetic-source', 'synthetic-source')");
  await engine.putPage('fixture/synthetic-probe-note', {
    title: 'Synthetic Probe Note', type: 'note', compiled_truth: 'A synthetic note.',
  } as any, { sourceId: 'synthetic-source' });
  await engine.putPage('fixture/synthetic-probe-person', {
    title: 'Synthetic Probe Person', type: 'person', compiled_truth: 'A synthetic person.',
  } as any, { sourceId: 'synthetic-source' });
});

afterAll(async () => {
  await engine.disconnect();
});

test('a blank explicit type selector is rejected; omitting types stays unfiltered', async () => {
  const control = await find.handler(ctx(), params) as { pages: Array<{ type: string }> };
  expect(control.pages.map(page => page.type).sort()).toEqual(['note', 'person']);

  const outcome = await Promise.resolve()
    .then(() => find.handler(ctx(), { ...params, types: [''] }))
    .then(value => ({ value }), error => ({ error }));
  expect(outcome).toHaveProperty('error');
});
