/**
 * enrich does not write a reply the model never finished (stopReason length/refusal/content_filter).
 * Goes through runEnrichCore with the gateway's chat transport (defaultSynthesize).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { runEnrichCore } from '../../src/commands/enrich.ts';
import { __setChatTransportForTests, resetGateway, type ChatResult } from '../../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  __setChatTransportForTests(null);
  resetGateway();
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

const SLUG = 'people/alice-example';
const STUB = 'Stub page.';
const opts = { sourceId: 'default', types: ['person'] as never[], order: 'inbound-links' as const, thinThreshold: 400, model: 'anthropic:claude-haiku-4-5', workers: 1 };

async function seed(): Promise<void> {
  await engine.putPage(SLUG, { type: 'person' as never, title: 'Alice Example', compiled_truth: STUB, timeline: '', frontmatter: {} });
  await engine.executeRaw(
    `INSERT INTO facts (source_id, entity_slug, fact, visibility, source, valid_from)
     VALUES ('default', $1, 'Alice Example founded Acme Example and leads its widget team in the northern office', 'world', 'test', now())`,
    [SLUG],
  );
  const context = 'Alice Example presented the widget design system at the summit and agreed to run the pilot with fund-a next spring.';
  await engine.putPage('meetings/summit', { type: 'note' as never, title: 'Summit', compiled_truth: context.repeat(4), timeline: '', frontmatter: {} });
  await engine.addLink('meetings/summit', SLUG, context);
}

function replyWith(text: string, stopReason: ChatResult['stopReason']): void {
  __setChatTransportForTests(async () => ({
    text, blocks: [{ type: 'text', text }], stopReason,
    usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'test:model', providerId: 'test',
  }));
}

const body = async () => (await engine.getPage(SLUG, { sourceId: 'default' }))!.compiled_truth;

describe('enrich and a reply that stopped early', () => {
  for (const stopReason of ['length', 'refusal', 'content_filter'] as const) {
    test(`stopReason=${stopReason}: the page is left as it was and reported failed`, async () => {
      await seed();
      replyWith('## Overview\nAlice Example founded Acme Example and then', stopReason);
      const result = await runEnrichCore(engine, opts);
      expect(await body()).toBe(STUB);
      expect(result.pages_enriched).toBe(0);
      expect(result.pages_failed).toBe(1);
      expect(result.first_failure).toContain(`stopReason=${stopReason}`);
    });
  }

  test('the page is not checkpointed: the next run with a finished reply writes it', async () => {
    await seed();
    replyWith('## Overview\nAlice Example founded Acme Example and then', 'length');
    await runEnrichCore(engine, opts);
    replyWith('## Overview\nAlice Example founded Acme Example. [Source: meetings/summit]', 'end');
    const result = await runEnrichCore(engine, opts);
    expect(result.pages_enriched).toBe(1);
    expect(await body()).toContain('founded Acme Example. [Source: meetings/summit]');
  });
});
