/** `search.mcp_keyword_only` set to any spelling of true keeps the query text of `search` off the embedding provider. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';

let engine: PGLiteEngine;
let sent = 0;
beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'example-not-a-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => { sent++; return { embeddings: values.map(() => new Array(1536).fill(0.01)), usage: { tokens: 1 } }; }) as never);
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine?.disconnect(); });

test.each([['true', 0], ['yes', 0], ['on', 0], ['1', 0], ['TRUE', 0], ['false', 1], ['no', 1]])('%s: %i calls to the provider', async (value, calls) => {
  await engine.setConfig('search.mcp_keyword_only', value);
  sent = 0;
  const ctx = { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: true, sourceId: 'default' } as unknown as OperationContext;
  await operationsByName.search!.handler(ctx, { query: `zebra telescope ${value}` });
  expect(sent).toBe(calls);
}, 60_000);
