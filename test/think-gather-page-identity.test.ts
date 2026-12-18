/**
 * think's gather compares gathered pages in two places: when it merges the hybrid hits with a window's dated floor,
 * and when it decides whether the anchor page still has to be added. A federated gather spans sources, and two
 * sources can hold pages with the same slug (#6723: (source_id, slug) is a page's identity).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: a page is the same page only when its source and slug match. A dated page of another source that
 *     shares a hit's slug still joins the window's evidence, and the anchor page (resolved in the home source) is
 *     added unless that very page is already gathered.
 *  2. Regression: both checks compared slugs alone. With a window, the floor's in-window page of the second source was
 *     dropped as a duplicate of the first source's hit; with `anchor`, a same-slug hit of the second source stood in
 *     for the home anchor page, whose text never reached the prompt. Fails on master.
 *  3. Existing coverage: think-temporal-window and the anchor tests in think-pipeline use one source.
 *  4. Seam: `runThink` with a prompt-capturing stub client on a PGLite brain with two sources.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

const WIKI = 'gk-wiki';
let engine: PGLiteEngine;

function capture(): { client: ThinkLLMClient; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    client: {
      create: async (params) => {
        prompts.push(String(params.messages[0]!.content));
        return {
          id: 'stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [{ type: 'text', text: JSON.stringify({ answer: 'stubbed answer', citations: [], gaps: [] }) }],
        } as never;
      },
    },
  };
}

async function page(sourceId: string, slug: string, frontmatter: string, body: string): Promise<void> {
  const imported = await importFromContent(engine, slug, `---\n${frontmatter}\n---\n\n${body}\n`, { noEmbed: true, sourceId });
  expect(imported.status).toBe('imported');
}

const think = (question: string, client: ThinkLLMClient, anchor?: string) =>
  runThink(engine, { question, client, remote: false, sourceId: 'default', allowedSources: ['default', WIKI], ...(anchor ? { anchor } : {}) });

beforeAll(async () => {
  __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, 'Wiki') ON CONFLICT (id) DO NOTHING`, [WIKI]);
  // Same slug, both dated in September 2026; only the home page matches the question's words.
  await page('default', 'meetings/ops-review', 'title: Ops review\ntype: meeting\ndate: "2026-09-10T09:00:00Z"',
    'The team approved the Halvorsen budget for the next quarter.');
  await page(WIKI, 'meetings/ops-review', 'title: Ops review\ntype: meeting\ndate: "2026-09-12T09:00:00Z"',
    'Procurement walked through vendor scorecards and travel policy changes.');
  // Same slug; the home page is the anchor, only the wiki page matches the question's words.
  await page('default', 'people/alice-example', 'title: Alice Example\ntype: person', 'Alice Example leads the Quillfeather account at home.');
  await page(WIKI, 'people/alice-example', 'title: Alice Example\ntype: person', 'Wiki notes on Alice Example and the Marrowind integration.');
}, 60_000);

afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

describe('think gathers pages by source and slug', () => {
  test('a window keeps the in-window page of another source that shares a hit\'s slug', async () => {
    const { client, prompts } = capture();
    const result = await think('What did the ops review say about the Halvorsen budget in September 2026?', client);
    expect(result.window_source).toBe('question');
    expect((result.feedback_evidence ?? []).map((e) => `${e.source_id}:${e.slug}`).sort())
      .toEqual(['default:meetings/ops-review', `${WIKI}:meetings/ops-review`]);
    expect(prompts[0]).toContain('vendor scorecards');
  });

  test('the home anchor page reaches the prompt when another source\'s same-slug page is a hit', async () => {
    const { client, prompts } = capture();
    const result = await think('Marrowind integration', client, 'people/alice-example');
    expect(result.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
    expect((result.feedback_evidence ?? []).map((e) => `${e.source_id}:${e.slug}`))
      .toEqual(expect.arrayContaining(['default:people/alice-example', `${WIKI}:people/alice-example`]));
    expect(prompts[0]).toContain('Quillfeather account at home');
  });
});
