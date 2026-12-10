import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { loopsOperations } from '../src/core/ops/loops.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('an impossible reference day is refused before ranking open loops', async () => {
  const ctx = { engine, config: {}, remote: false, transport: 'cli', sourceId: 'default' } as unknown as OperationContext;
  const read = (as_of: string) => loopsOperations[0]!.handler(ctx, { as_of }) as Promise<{ as_of: string }>;
  expect((await read('2024-02-29T23:30:00-02:00')).as_of).toBe('2024-03-01T01:30:00.000Z');
  let refused: string | undefined;
  let accepted: string | undefined;
  try { accepted = (await read('2027-02-29T12:00:00Z')).as_of; } catch (error) { refused = (error as { code: string }).code; }
  expect(accepted).toBeUndefined();
  expect(refused).toBe('invalid_params');
});
