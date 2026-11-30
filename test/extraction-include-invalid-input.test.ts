import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;
const extractionPending = operationsByName['extraction_pending']!;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

function ctx(): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
    dryRun: false,
    remote: true,
    sourceId: 'default',
  } as OperationContext;
}

test('extraction_pending rejects a non-string, non-array include', async () => {
  let caught: unknown;
  let result: unknown;
  try {
    result = await extractionPending.handler(ctx(), { include: 17 });
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeDefined();
  expect((caught as { code?: string }).code).toBe('invalid_params');
  expect(result).toBeUndefined();
});

test('omitting include still returns the default lists', async () => {
  const result = (await extractionPending.handler(ctx(), {})) as Record<string, unknown>;
  expect(result.pending).toBeDefined();
  expect(result.unattributed).toBeDefined();
  expect(result.possible_duplicates).toBeUndefined();
});
