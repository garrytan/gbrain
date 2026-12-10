import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;
const from = 'amber-sample';
const to = 'ochre-sample';
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  for (const slug of [from, to]) {
    await engine.putPage(slug, { title: slug, type: 'note', compiled_truth: 'A sample pigment.', timeline: '' });
  }
  await engine.addLink(from, to, '', 'mentions', 'manual');
});
afterAll(async () => { await engine.disconnect(); });

test('an empty selector cannot widen a typed edge read or removal', async () => {
  const ctx = { engine, remote: false, sourceId: 'default', config: {}, transport: 'cli' } as unknown as OperationContext;
  const run = (op: string, params: Record<string, unknown>) => operationsByName[op]!.handler(ctx, params);
  const read = () => run('get_links', { slug: from, link_type: 'mentions' }) as Promise<unknown[]>;
  expect((await read()).length).toBe(1);
  for (const [op, params] of [
    ['get_links', { slug: from, link_type: '' }],
    ['remove_link', { from, to, link_type: '' }],
    ['remove_link', { from, to, link_source: '' }],
  ] as const) {
    let code: string | undefined;
    try { await run(op, params); } catch (error) { code = (error as { code: string }).code; }
    expect(code).toBe('invalid_params');
  }
  expect((await read()).length).toBe(1);
});
