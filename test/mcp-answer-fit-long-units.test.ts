/**
 * An agent's default answer brings the chat or long page that matches best as more than its ranked passage.
 *
 * 1. Protects: with no page ceiling, a default `search` ranks some 20 pages. Their passages must not use up the room
 *    for the whole chat ranked first, whose answer often stands far from the words of the question.
 * 2. Fails when: the chat ranked first shrinks to one passage beside many short pages, a long page's text around its
 *    match is dropped, a block is measured in characters where the answer is measured in bytes, or `explain_target`
 *    calls a page returned that this part does not hold.
 * 3. Existing coverage: test/mcp-answer-fit.test.ts holds the sizes and the parts, on pages without chats.
 * 4. Seams: `dispatchToolCall` on in-memory PGLite with a local bag-of-words embedding; no model.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations } from '../src/core/operations.ts';
import { DEFAULT_ANSWER_BYTES, MAX_ANSWER_BYTES } from '../src/core/search/answer-size.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { asOwner } from './helpers/owner-tier.ts';

const DIM = 1536;
function embed(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) v[Number(BigInt(Bun.hash(word)) % BigInt(DIM))]! += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

const CHAT = 'conversations/harbour-sign';
const LONG = 'projects/orchard-press';
const MID = 'projects/copper-kiln';
const WIDE = 'notes/uketsuke';
const filler = (i: number) => `Crate ${i} went to the north shed, and somebody on shift ${i % 7} will count it again before Friday.`;

type Row = { slug: string; chunk_text: string; delivered?: { truncated?: boolean } };
type Target = { state: string; code: string; why: string; rank?: number; fix?: { mcp?: { tool: string; arguments: Record<string, unknown> } } };
let engine: PGLiteEngine;

async function ask(tool: 'search' | 'query', args: Record<string, unknown>) {
  const a = await dispatchToolCall(engine, tool, tool === 'query' ? { expand: false, ...args } : args,
    { remote: true, transport: 'stdio', surface: 'full', allowedOps: allowedOpNames(operations, 'full'), sourceId: 'default' } as never) as
    { content: Array<{ text: string }>; isError?: boolean; _meta?: { retrieval?: { explain_target?: Target } } };
  expect(a.isError).toBeFalsy();
  return { rows: JSON.parse(a.content[0]!.text) as Row[], lines: a.content.slice(1).map(c => c.text), bytes: a.content.reduce((n, c) => n + Buffer.byteLength(c.text, 'utf8'), 0), target: a._meta?.retrieval?.explain_target };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIM, env: { OPENAI_API_KEY: 'sk-test' } } as never);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(embed), values, usage: { tokens: 1 } })) as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');
  // Long rows, so that an answer has something to cut; the default rows are short (question-passages.test.ts).
  await engine.setConfig('search.long_page_unit', 'section');
  await asOwner(engine, async tx => {
    const page = (slug: string, title: string, type: string, body: string) =>
      importFromContent(tx, slug, serializeMarkdown({}, body, '', { type, title, tags: [] }), { forceRechunk: true });
    const said = (i: number) => (i === 2 ? 'What size should the harbour sign be?' : i === 61 ? 'Everybody agreed: two metres forty, no more changes.' : filler(i));
    await page(CHAT, 'Harbour sign chat', 'conversation', `# Harbour sign chat\n\n${Array.from({ length: 90 }, (_, i) =>
      `**${i % 2 ? 'Alice' : 'Charlie'}** (2026-02-03 09:${String(i % 60).padStart(2, '0')}): ${said(i)}`).join('\n\n')}`);
    await page(LONG, 'Orchard press rebuild', 'note', `# Orchard press rebuild\n\nWho rebuilds the orchard press and when it opens.\n\n${Array.from({ length: 300 }, (_, i) => filler(i)).join('\n\n')}`);
    await page(MID, 'Copper kiln', 'note', `# Copper kiln\n\nThe copper kiln next to the orchard press: who fires it and when.\n\n${Array.from({ length: 130 }, (_, i) => filler(i)).join('\n\n')}`);
    await page(WIDE, '受付の手順', 'note', `# 受付の手順\n\n${Array.from({ length: 700 }, (_, i) => `受付の担当者は番号${i}の荷物を北の倉庫に運び、金曜日までにもう一度数えて記録する。`).join('\n\n')}\n\nuketsuke tejun reception steps: the bell code is 5512.`);
    for (let k = 0; k < 30; k++) {
      await page(`memos/memo-${String(k).padStart(2, '0')}`, `Memo ${k}`, 'note',
        `# Memo ${k}\n\nMemo ${k} mentions the harbour sign and the orchard press. ${Array.from({ length: 14 }, (_, i) => filler(i + k)).join(' ')}`);
    }
  });
}, 240_000);

afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine?.disconnect(); });

describe('a default answer with many short pages beside the best match', () => {
  for (const tool of ['search', 'query'] as const) {
    test(`${tool}: the chat ranked first arrives whole, with the answer far from the question`, async () => {
      const a = await ask(tool, { query: 'what size should the harbour sign be' });
      const chat = a.rows.find(r => r.slug === CHAT)!;
      expect(chat.chunk_text).toContain('two metres forty');
      expect(a.rows.length).toBeGreaterThan(3);
      expect(a.bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    }, 60_000);
  }

  test('a long page brings the text around its match, says that it was cut, and names the call that reads it whole', async () => {
    const a = await ask('search', { query: 'who rebuilds the orchard press and when it opens' });
    const long = a.rows.find(r => r.slug === LONG)!;
    expect(long.chunk_text.length).toBeGreaterThan(8_000);
    expect(long.delivered?.truncated).toBe(true);
    expect(a.bytes).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
    expect(long.chunk_text).not.toContain('Crate 299 ');
    const call = JSON.parse(/The whole page of row \d+: get_page (\{.*\})$/.exec(a.lines.find(l => l.includes('The whole page of row'))!)![1]!);
    expect(call.slug).toBe(LONG);
    const whole = await dispatchToolCall(engine, 'get_page', call, { remote: true, transport: 'stdio', surface: 'full', allowedOps: allowedOpNames(operations, 'full'), sourceId: 'default' } as never) as { content: Array<{ text: string }> };
    expect(whole.content[0]!.text).toContain('Crate 299 ');
  }, 60_000);

  test('a cut page below the first row is named by its row, and the first row is not passed over', async () => {
    const a = await ask('search', { query: 'copper kiln next to the orchard press who fires it and when' });
    expect(a.rows[0]!.slug).toBe(MID);
    expect(a.rows[0]!.delivered?.truncated).toBeUndefined();
    const at = a.rows.findIndex(r => r.delivered?.truncated === true);
    expect(at).toBeGreaterThan(0);
    const line = a.lines.find(l => l.includes('get_page {'))!;
    expect(line).toContain(`Row ${at + 1} of this answer`);
    expect(line).toContain('The rows above it can be passages of longer pages too');
    expect(line).toContain(`"slug":${JSON.stringify(a.rows[at]!.slug)}`);
  }, 60_000);

  test('a page in a script of three bytes a character is cut around its match, not at its end', async () => {
    const a = await ask('search', { query: 'uketsuke tejun reception steps', return_unit: 'page', token_budget: 30_000 });
    const wide = a.rows.find(r => r.slug === WIDE)!;
    expect(wide.chunk_text).toContain('5512');
    expect(wide.chunk_text.length).toBeGreaterThan(5_000);
    expect(Buffer.byteLength(wide.chunk_text, 'utf8')).toBeLessThanOrEqual(MAX_ANSWER_BYTES * 0.8);
    expect(a.bytes).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
  }, 60_000);

  test('explain_target says which part holds a page, and that call returns it', async () => {
    const q = { query: 'memo that mentions the harbour sign' };
    const first = await ask('search', q);
    expect(first.rows.length).toBeGreaterThan(8);
    const shown = new Set(first.rows.map(r => r.slug));
    const later = (await ask('search', { ...q, cursor: `rows:${first.rows.length}` })).rows.find(r => !shown.has(r.slug))!;
    const { target } = await ask('search', { ...q, explain_target: later.slug });
    expect(target).toMatchObject({ state: 'dropped', code: 'target_in_other_part', lost_at: 'answer_size' });
    const again = await ask('search', target!.fix!.mcp!.arguments);
    expect(again.rows[0]!.slug).toBe(later.slug);
    expect((await ask('search', { ...q, explain_target: first.rows[0]!.slug })).target?.code).toBe('target_returned');
  }, 60_000);
});
