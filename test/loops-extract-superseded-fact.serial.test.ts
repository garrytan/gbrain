/**
 * #12895: when loops_extract re-reads a changed thread, the commitment loop it
 * closes as superseded retires its commitment fact (the #5869 rule), so recall
 * stops returning the corrected promise without an operator repair.
 *
 * Serial: the chat transport is the gateway's process-global seam.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { withEnv } from './helpers/with-env.ts';
import { createConnectorFixture, googleConfig } from './helpers/connector-fixture.ts';

const fixture = createConnectorFixture();
const { engines, env, source } = fixture;
const usage = { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 };
beforeAll(fixture.setup, 120_000);
afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await fixture.teardown(); });

function answer(commitments: Array<{ text: string; quote: string }>) {
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({ commitments: commitments.map((c) => ({ ...c, direction: 'owed_by_me', counterparty_name: 'people/alice-example', counterparty_email: '', due_iso: null })), decisions_pending: [] }),
    blocks: [], stopReason: 'end', usage, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' }));
}

async function activeFacts(engine: BrainEngine, sourceId: string): Promise<number> {
  const [row] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM facts f JOIN open_loops l ON l.fact_id=f.id WHERE l.source_id=$1 AND f.expired_at IS NULL`, [sourceId]);
  return Number(row.n);
}

describe('#12895 superseded loop close retires its commitment fact', () => {
  test('an edited commitment leaves one active fact, and a withdrawal leaves none', async () => withEnv(env, async () => {
    for (const engine of engines) {
      configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
      const f = await source(engine, googleConfig);
      await engine.setConfig('loops.extraction_enabled', 'true');
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      const put = async (slug: string, type: string, body: string, frontmatter?: Record<string, unknown>) => {
        const page = await engine.putPage(slug, { title: slug, type, compiled_truth: body, ...(frontmatter ? { frontmatter } : {}) }, { sourceId: f.id });
        const [{ local_path: root }] = await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id=$1', [f.id]);
        if (root) { mkdirSync(join(root, slug, '..'), { recursive: true }); writeFileSync(join(root, `${slug}.md`), serializePageToMarkdown(page, [])); }
      };
      const fm = { thread_id: 'example', from: 'sender@example.invalid' };
      await put('people/alice-example', 'person', '# Alice Example');

      await put('emails/example', 'email', 'I will deliver the sample on 2026-12-24.', fm);
      answer([{ text: 'Deliver the sample on 2026-12-24', quote: 'I will deliver the sample on 2026-12-24.' }]);
      await runLoopsExtract(engine, { slug: 'emails/example', sourceId: f.id });
      expect(await activeFacts(engine, f.id)).toBe(1);

      await put('emails/example', 'email', 'I will deliver the sample on 2026-12-28.', fm);
      answer([{ text: 'Deliver the sample on 2026-12-28', quote: 'I will deliver the sample on 2026-12-28.' }]);
      await runLoopsExtract(engine, { slug: 'emails/example', sourceId: f.id });
      expect(await activeFacts(engine, f.id)).toBe(1);

      await put('emails/example', 'email', 'I retract the prior commitment. No delivery is planned.', fm);
      answer([]);
      await runLoopsExtract(engine, { slug: 'emails/example', sourceId: f.id });
      expect(await activeFacts(engine, f.id)).toBe(0);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      await disposePersistenceConsumer(engine);
    }
  }), 120_000);
});
