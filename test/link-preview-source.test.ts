import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#12860: add_link dryRun validates reserved MANAGED_LINK_SOURCES', () => {
  test('dryRun rejects reconciliation-managed link_source with invalid_params while allowing custom link_source', async () => {
    const run = async (link_source: string) => {
      try {
        await operationsByName.add_link.handler(
          { engine, dryRun: true, remote: false, config: {}, logger: console } as unknown as OperationContext,
          { from: 'notes/quartz', to: 'notes/opal', link_source },
        );
        return 'ok';
      } catch (err) {
        return (err as { code?: string }).code ?? 'error';
      }
    };
    expect(await run('markdown')).toBe('invalid_params');
    expect(await run('manual')).toBe('ok');
    expect(await run('citation-graph')).toBe('ok');
  });
});
