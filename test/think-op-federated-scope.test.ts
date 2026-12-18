/**
 * `synthesize` and the `think` tool read the same sources as `search` and the `think` CLI.
 *
 * Protects: an unqualified stdio-shaped call (remote, no source grant, the transport's federated set
 * `['default', 'wiki']`) gathers a page of the federated source `wiki`, through the `synthesize` verb and through the
 * `think` tool; a call with no federated set still reads its resolved source alone; a grant keeps its own sources.
 * Regression it catches: both operations scoped the gather with `sourceScopeOpts`, the resolved source only, so a stdio
 * agent's synthesize never saw a federated source that its `search`, `recall` and `context_pack` read and that the
 * `think` CLI gathers (#3242, #4652).
 * Seams: `dispatchToolCall` with a stdio-shaped context, the gateway's chat test transport recording the prompt,
 * keyword-only search on PGLite.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { thinkSourceScopeOpts } from '../src/core/ops/context.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';

const QUESTION = 'Who runs the Marrowind integration?';
const prompts: string[] = [];
let engine: PGLiteEngine;

beforeAll(async () => {
  __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
  __setChatTransportForTests(async (opts) => {
    prompts.push(JSON.stringify(opts.messages));
    return {
      text: JSON.stringify({ answer: 'Zoe Example runs it [people/zoe-example].', citations: [{ page_slug: 'people/zoe-example', row_num: null, citation_index: 1 }], gaps: [] }),
      blocks: [], stopReason: 'end', model: 'anthropic:claude-haiku-4-5-20251001', providerId: 'anthropic',
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
    } as unknown as ChatResult;
  });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('wiki', 'wiki', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
  for (const [slug, sourceId, body] of [
    ['people/zoe-example', 'wiki', 'Zoe Example runs the Marrowind integration.'],
    ['people/dan-example', 'default', 'Dan Example reviews the Marrowind budget.'],
  ] as const) {
    const imported = await importFromContent(engine, slug, `---\ntitle: ${slug}\ntype: person\n---\n\n${body}\n`, { noEmbed: true, sourceId });
    expect(imported.status).toBe('imported');
  }
}, 60_000);

afterAll(async () => {
  __setChatTransportForTests(null);
  __setEmbedTransportForTests(null);
  await engine.disconnect();
});

/** The page slugs in the prompt of one stdio-shaped call. */
async function pagesInPrompt(op: 'synthesize' | 'think', extra: Record<string, unknown>): Promise<string[]> {
  prompts.length = 0;
  const out = await withEnv({ ANTHROPIC_API_KEY: 'sk-test-hermetic' }, () => dispatchToolCall(engine, op, { question: QUESTION }, {
    remote: true, transport: 'stdio', sourceId: 'default', takesHoldersAllowList: ['world'], ...extra,
  } as never));
  expect({ op, isError: out.isError === true }).toEqual({ op, isError: false });
  return [...new Set((prompts.join('\n').match(/<page slug=\\"[^\\"]+\\"/g) ?? []).map((m) => m.slice(13, -2)))].sort();
}

describe('an unqualified call reads the transport federated set', () => {
  test('synthesize gathers the federated source', async () => {
    expect(await pagesInPrompt('synthesize', { localFederatedSourceIds: ['default', 'wiki'] })).toContain('people/zoe-example');
  });

  test('the think tool gathers it too', async () => {
    expect(await pagesInPrompt('think', { localFederatedSourceIds: ['default', 'wiki'] })).toContain('people/zoe-example');
  });

  test('without a federated set the call reads its resolved source alone', async () => {
    const pages = await pagesInPrompt('synthesize', {});
    expect(pages).toContain('people/dan-example');
    expect(pages).not.toContain('people/zoe-example');
  });
});

describe('thinkSourceScopeOpts', () => {
  const ctx = (c: Record<string, unknown>) => c as unknown as OperationContext;
  test('widens like search and keeps the resolved source as the run\'s own', () => {
    expect(thinkSourceScopeOpts(ctx({ remote: true, sourceId: 'default', localFederatedSourceIds: ['default', 'wiki'] })))
      .toEqual({ sourceId: 'default', allowedSources: ['default', 'wiki'] });
    expect(thinkSourceScopeOpts(ctx({ remote: true, sourceId: 'default' }))).toEqual({ sourceId: 'default' });
  });

  test('a grant and the local __all__ keep their scope', () => {
    expect(thinkSourceScopeOpts(ctx({ remote: true, sourceId: 'default', auth: { allowedSources: ['wiki'] }, localFederatedSourceIds: ['default', 'wiki'] })))
      .toEqual({ allowedSources: ['wiki'] });
    expect(thinkSourceScopeOpts(ctx({ remote: false, sourceId: '__all__', localFederatedSourceIds: ['default', 'wiki'] }))).toEqual({});
  });
});
