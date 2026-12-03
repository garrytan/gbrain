/** A page write has no speaker turns: a model-guessed `attributed_to: user` must not reach the facts table. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runFactsBackstop, type FactsBackstopCtx } from '../src/core/facts/backstop.ts';
import { __setChatTransportForTests, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { __resetFactsQueueForTests } from '../src/core/facts/queue.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
});
afterAll(async () => {
  __setChatTransportForTests(null);
  resetGateway();
  __resetFactsQueueForTests();
  await engine.disconnect();
});

test('page-write facts are never labelled user', async () => {
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({ facts: [{ fact: 'The test run had 412 passed and 3 failed', kind: 'fact', entity: null, confidence: 1, notability: 'high', attributed_to: 'user' }] }),
    blocks: [], stopReason: 'end', model: 'test:stub', providerId: 'test',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
  }));
  const ctx: FactsBackstopCtx = { engine, sourceId: 'default', sessionId: null, source: 'mcp:put_page', mode: 'inline', visibility: 'world' };
  const body = 'Test run: 412 passed, 3 failed. Report covers the latest changes in the suite. '.repeat(3);
  const r = await runFactsBackstop({ slug: 'notes/agent-report-example', type: 'note', compiled_truth: body, frontmatter: {} }, ctx);
  expect(r.mode).toBe('inline');
  const rows = await engine.executeRaw<{ attributed_to: string | null }>('SELECT attributed_to FROM facts');
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.filter(x => x.attributed_to === 'user').length).toBe(0);
});
