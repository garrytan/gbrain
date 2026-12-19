import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('link preview checks managed provenance before looking up endpoints', async () => {
  const run = (dryRun: boolean, link_source: string) => operationsByName.add_link.handler(
    { engine, dryRun, remote: false, config: {}, logger: console } as unknown as OperationContext,
    { from: 'notes/quartz', to: 'notes/opal', link_source },
  ).then(value => value, error => error);
  expect(await run(true, 'manual')).toMatchObject({ dry_run: true });
  expect(await run(false, 'frontmatter')).toMatchObject({ code: 'invalid_params' });
  expect(await run(true, 'frontmatter')).toMatchObject({ code: 'invalid_params' });
  expect(await run(true, '  mentions  ')).toMatchObject({ code: 'invalid_params' });
});
