/**
 * `think --anchor <slug>` pulls the anchor page into the prompt, walks its graph and names it in the system prompt.
 * A renamed page keeps its old slug as an alias (#6281: `[[old]]` links and `get_page old` keep resolving).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Contract: an anchor given as a renamed page's old slug resolves like `get_page`: the page's text reaches the
 *     prompt, its graph is walked, the prompt names its current slug, and `--take` appends to that page. A slug no
 *     page answers still warns ANCHOR_PAGE_NOT_FOUND, and a private page stays out of reach for a caller that cannot
 *     read it.
 *  2. Regression: the anchor was read by exact slug only. After a rename, `think --anchor <old slug>` warned
 *     ANCHOR_PAGE_NOT_FOUND, walked no graph and told the model to center on a slug no page has, while `get_page` of
 *     the same slug returned the page. Fails on master.
 *  3. Existing coverage: think-pipeline's anchor tests use the current slug.
 *  4. Seam: `runThink` with a prompt-capturing stub client on a PGLite brain; the rename is `engine.updateSlug`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runThink, type ThinkLLMClient } from '../src/core/think/index.ts';
import { persistTakeFromSynthesis } from '../src/core/think/persist-take.ts';
import { writePageThrough } from '../src/core/write-through.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;

function capture(): { client: ThinkLLMClient; prompts: Array<{ system: string; user: string }> } {
  const prompts: Array<{ system: string; user: string }> = [];
  return {
    prompts,
    client: {
      create: async (params) => {
        prompts.push({ system: String(params.system), user: String(params.messages[0]!.content) });
        return {
          id: 'stub', type: 'message', role: 'assistant', model: 'stub', stop_reason: 'end_turn', stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, server_tool_use: null, service_tier: null },
          content: [{ type: 'text', text: JSON.stringify({ answer: 'stubbed answer', citations: [], gaps: [] }) }],
        } as never;
      },
    },
  };
}

async function page(slug: string, frontmatter: string, body: string): Promise<void> {
  const imported = await importFromContent(engine, slug, `---\n${frontmatter}\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
  expect(imported.status).toBe('imported');
}

beforeAll(async () => {
  __setEmbedTransportForTests(() => { throw new Error('keyword-only test'); });
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await page('people/alice-example', 'title: Alice Example\ntype: person', 'Alice Example leads the Quillfeather account.');
  await page('companies/acme-example', 'title: Acme Example\ntype: company', 'Acme Example is a customer.');
  await page('people/private-example', 'title: Private Example\ntype: person\nvisibility: private', 'Private Example owns the Larkspur ledger.');
  await engine.addLink('people/alice-example', 'companies/acme-example', 'works with', 'works_at');
  expect(await engine.updateSlug('people/alice-example', 'people/alice-example-renamed')).toBeGreaterThan(0);
  expect(await engine.updateSlug('people/private-example', 'people/private-example-renamed')).toBeGreaterThan(0);
  expect((await engine.readPageSnapshot('people/alice-example', { resolveAlias: true }))?.page.slug).toBe('people/alice-example-renamed');
}, 60_000);

afterAll(async () => { __setEmbedTransportForTests(null); await engine.disconnect(); });

describe('think --anchor with a renamed page\'s old slug', () => {
  test('the page, its graph and the prompt follow the rename', async () => {
    const { client, prompts } = capture();
    const result = await runThink(engine, { question: 'Marrowind status', anchor: 'people/alice-example', client, remote: false });
    expect(result.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
    expect((result.feedback_evidence ?? []).map((e) => e.slug)).toContain('people/alice-example-renamed');
    expect(prompts[0]!.user).toContain('Quillfeather account');
    expect(prompts[0]!.user).toContain('companies/acme-example');
    expect(prompts[0]!.system).toContain('Anchor entity for this question: people/alice-example-renamed.');
  });

  test('a slug no page answers still warns ANCHOR_PAGE_NOT_FOUND', async () => {
    const { client } = capture();
    const result = await runThink(engine, { question: 'Marrowind status', anchor: 'people/nobody-example', client, remote: false });
    expect(result.warnings).toContain('ANCHOR_PAGE_NOT_FOUND');
  });

  test('a caller that cannot read the renamed page does not reach it through the old slug', async () => {
    const { client, prompts } = capture();
    const result = await runThink(engine, { question: 'Marrowind status', anchor: 'people/private-example', client, remote: true });
    expect(result.warnings).toContain('ANCHOR_PAGE_NOT_FOUND');
    expect(prompts[0]!.user).not.toContain('Larkspur');
    expect(prompts[0]!.system).not.toContain('people/private-example-renamed');
  });
});

describe('think --take with a renamed page\'s old slug', () => {
  let brainDir: string;
  beforeAll(async () => {
    brainDir = mkdtempSync(join(tmpdir(), 'gbrain-take-alias-'));
    await engine.setConfig('sync.repo_path', brainDir);
    await page('people/carol-example', 'title: Carol Example\ntype: person', 'Carol Example runs the Larkspur account.');
    expect(await engine.updateSlug('people/carol-example', 'people/carol-example-renamed')).toBeGreaterThan(0);
    expect((await writePageThrough(engine, 'people/carol-example-renamed', { sourceId: 'default' })).written).toBe(true);
  }, 60_000);
  afterAll(() => { rmSync(brainDir, { recursive: true, force: true }); });

  test('the take is appended to the renamed page', async () => {
    const r = await persistTakeFromSynthesis(engine, { answer: 'Carol Example runs the Larkspur account.', synthesisOk: true },
      { anchor: 'people/carol-example' });
    expect(r.warnings.filter((w) => w.startsWith('TAKE_'))).toEqual([]);
    expect(r.take_row).toBe(1);
    const rows = await engine.executeRaw<{ slug: string; claim: string }>(
      `SELECT p.slug, t.claim FROM takes t JOIN pages p ON p.id = t.page_id WHERE t.source = 'think'`);
    expect(rows).toEqual([{ slug: 'people/carol-example-renamed', claim: 'Carol Example runs the Larkspur account.' }]);
  }, 60_000);
});
