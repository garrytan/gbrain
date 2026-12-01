/**
 * #10839: synthesize_people prices a custom model with the brain's pricing.overrides instead of stopping with no_pricing.
 * Seams: chat transport; PGLite.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { recordPeopleLabelConsent, synthesizePeopleCyclePhase } from '../src/core/people/synthesize.ts';

const MODEL = 'litellm:custom-label-model';
let engine: PGLiteEngine;
let calls = 0;
const answer = JSON.stringify({ label: 'person', aliases: [] });

beforeAll(async () => {
  configureGateway({ env: { ANTHROPIC_API_KEY: 'sk-test-people' } });
  __setChatTransportForTests(async opts => {
    calls++;
    return { text: answer, blocks: [{ type: 'text', text: answer }], stopReason: 'end', model: opts.model ?? MODEL, providerId: 'litellm',
      usage: { input_tokens: 100, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await engine.disconnect(); });

test('a custom model priced in pricing.overrides is labelled, not stopped with no_pricing', async () => {
  for (const [i, n] of [12, 12, 8, 8, 2].entries()) {
    await engine.executeRaw(`INSERT INTO facts(source_id,entity_slug,fact,kind,source,visibility,confidence,source_markdown_slug,created_at)
      VALUES('default','alice-example',$1,'fact','cli:extract-conversation-facts','private',0.9,$2,$3::timestamptz)`,
    [`alice-example note ${i}`, `conversations/day-${n}/chat-example`, new Date(Date.now() - n * 86_400_000).toISOString()]);
  }
  await engine.setConfig('cycle.synthesize_people.model', MODEL);
  await engine.setConfig('pricing.overrides', JSON.stringify({ [MODEL]: { input: 1, output: 1 } }));
  await engine.setConfig('cycle.synthesize_people.enabled', 'true');
  await recordPeopleLabelConsent(engine);
  const result = await synthesizePeopleCyclePhase(engine, false);
  expect(result.details?.stopped).toBeUndefined();
  expect(result.details).toMatchObject({ labelled: 1 });
  expect(calls).toBe(1);
});
