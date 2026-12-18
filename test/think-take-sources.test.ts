/**
 * A federated think gathers takes from several sources. Pages of two sources can share a slug (the same person in
 * both), so their takes can share a slug and row number: `people/alice-example#1` in each.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: every gathered take reaches the prompt, and a take citation (`slug#row`) carries the source of the
 *     gathered take it names, the higher-ranked one with CITATION_SOURCE_AMBIGUOUS when takes of two sources share
 *     the slug and row. A page citation keeps #5461's rule (the highest-ranked gathered page with that slug).
 *  2. Regression: gather fused the keyword and vector take streams on `${page_slug}#${row_num}`, so of two such takes
 *     one was dropped (takesFromKeyword 2, takesGathered 1); and citations were stamped from the gathered pages only,
 *     so a take citation took the source of a same-slug page of another source, or null when the take's page was not
 *     among the gathered pages although the take was. Fails on master.
 *  3. Existing coverage: think-save-source and the #5461 tests stamp page citations; no test gathers takes of two
 *     sources or stamps a take citation.
 *  4. Seam: `runThink` with a recording stub client on a PGLite brain with two sources.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

const WIKI = 'ts-wiki';
let engine: PGLiteEngine;

function recordingClient(answer: string, citations: Array<{ page_slug: string; row_num: number | null }>) {
  const prompts: string[] = [];
  const client: ThinkLLMClient = {
    create: async (params) => {
      prompts.push(String(params.messages[0]!.content));
      return {
        id: 'msg_take_sources', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
        content: [{ type: 'text', text: JSON.stringify({ answer, citations: citations.map((c, i) => ({ ...c, citation_index: i + 1 })), gaps: [] }) }],
      } as never;
    },
  };
  return { client, prompts };
}

async function page(sourceId: string, slug: string, body: string, takes: string[] = []): Promise<void> {
  const imported = await importFromContent(engine, slug, `---\ntitle: ${slug.split('/')[1]}\ntype: person\n---\n\n${body}\n`, { noEmbed: true, sourceId });
  expect(imported.status).toBe('imported');
  const [{ id }] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1 AND source_id = $2', [slug, sourceId]);
  if (takes.length) {
    await engine.addTakesBatch(takes.map((claim, i) => ({ page_id: Number(id), row_num: i + 1, claim, kind: 'fact', holder: 'world', weight: 1 })));
  }
}

const think = (question: string, client: ThinkLLMClient) =>
  runThink(engine, { question, client, remote: false, sourceId: 'default', allowedSources: ['default', WIKI] });

beforeAll(async () => {
  __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, 'Wiki') ON CONFLICT (id) DO NOTHING`, [WIKI]);
  // Same slug in both sources, each with a take at row 1.
  await page('default', 'people/alice-example', 'Alice Example works on client accounts.', ['Alice Example leads the Halvorsen account']);
  await page(WIKI, 'people/alice-example', 'Alice Example works on client accounts.', ['Alice Example left the Halvorsen account in 2025']);
  // The default page matches the question; only the wiki page holds the take.
  await page('default', 'people/carol-example', 'Carol Example runs the Quillfeather review.');
  await page(WIKI, 'people/carol-example', 'Carol Example works on reviews.', ['Carol Example moved the Quillfeather review to Q4']);
  // A take whose page does not match the question.
  await page(WIKI, 'people/dora-example', 'Dora Example works on renewals.', ['Dora Example expects the Marrowind renewal to close']);
}, 60_000);

afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

describe('think gathers and cites takes of two sources that share a slug', () => {
  test('both takes at people/alice-example#1 reach the prompt, and the citation says it is ambiguous', async () => {
    const { client, prompts } = recordingClient('Accounts changed [people/alice-example#1].', [{ page_slug: 'people/alice-example', row_num: 1 }]);
    const result = await think('Halvorsen', client);
    expect(result.diagnostics.takesFromKeyword).toBe(2);
    expect(result.takesGathered).toBe(2);
    expect(prompts[0]).toContain('Alice Example leads the Halvorsen account');
    expect(prompts[0]).toContain('Alice Example left the Halvorsen account in 2025');
    expect(['default', WIKI]).toContain(String(result.citations[0]!.source_id));
    expect(result.warnings).toContain('CITATION_SOURCE_AMBIGUOUS:people/alice-example#1');
  });

  test('a take citation carries the take\'s source, not that of a same-slug page of another source', async () => {
    const { client } = recordingClient('Moved to Q4 [people/carol-example#1].', [{ page_slug: 'people/carol-example', row_num: 1 }]);
    const result = await think('Quillfeather', client);
    expect((result.feedback_evidence ?? []).map((e) => `${e.source_id}:${e.slug}`)).toEqual(['default:people/carol-example']);
    expect(result.citations.map((c) => [c.page_slug, c.row_num, c.source_id])).toEqual([['people/carol-example', 1, WIKI]]);
    expect(result.warnings.filter((w) => w.startsWith('CITATION_'))).toEqual([]);
  });

  test('a take citation whose page was not gathered still carries the take\'s source', async () => {
    const { client } = recordingClient('Likely to close [people/dora-example#1].', [{ page_slug: 'people/dora-example', row_num: 1 }]);
    const result = await think('Marrowind', client);
    expect(result.pagesGathered).toBe(0);
    expect(result.takesGathered).toBe(1);
    expect(result.citations.map((c) => c.source_id)).toEqual([WIKI]);
  });

  test('a page citation keeps the highest-ranked gathered page\'s source', async () => {
    const { client } = recordingClient('Runs it [people/carol-example].', [{ page_slug: 'people/carol-example', row_num: null }]);
    const result = await think('Quillfeather', client);
    expect(result.citations.map((c) => c.source_id)).toEqual(['default']);
  });
});
