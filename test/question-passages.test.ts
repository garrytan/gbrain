/**
 * The line that answers the question is shown from a page that matches
 * (src/core/search/question-passages.ts), though search ranked the page by
 * another chunk: over MCP, for `search`, `query` and `recall`, with the exact
 * call that reads the rest, and in the CLI's one-line preview.
 *
 * The chat is the shape the fix is for: a long talk about one thing, with one
 * question of the person's in the middle that holds a figure and no more.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations } from '../src/core/operations.ts';
import { bestPassage, choosePassages, comparedWords, passageRoom, RECALL_PASSAGES, SEARCH_PASSAGES, type PassagePiece } from '../src/core/search/question-passages.ts';
import type { SearchResult } from '../src/core/types.ts';
import { formatSearchRow } from '../src/cli/search-row-format.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { withConfig } from './helpers/long-page-fixture.ts';

const CHAT = 'chats/2031-chat-190';
const ANSWER = 'which was 14% on the 19th';
const QUESTION = 'By the weekly schedule and coaching plan for my clients, what was the rate for the extra package?';
const about = (what: string, n: number) => Array.from({ length: n }, (_, i) => `${i + 1}. **${what} ${i + 1}**: write the ${what} for the coaching clients down, share the coaching plan and look at it again in week ${i + 1}.`).join('\n\n');
const aside = (what: string) => Array.from({ length: 40 }, (_, i) => `${i + 1}. **${what} ${i + 1}**: ask one person what they would change, write the answer down and try it once before anyone else sees number ${i + 1}.`).join('\n\n');
const TALK = [
  '**Me:** How do I plan the coaching clients for spring?', `**Assistant:** Here is a plan for your coaching clients.\n\n${about('weekly schedule', 40)}`,
  '**Me:** And the shop window?', `**Assistant:** A few ideas.\n\n${aside('window')}`,
  `**Me:** What is the best way to raise the rate of people who bought the extra package, ${ANSWER}?`, `**Assistant:** Three things help.\n\n${aside('offer')}`,
  '**Me:** And the invoices?', `**Assistant:** Send them monthly.\n\n${aside('invoice')}`,
].join('\n\n');

const harbour = Array.from({ length: 90 }, (_, i) => `**${i % 2 ? 'Alice' : 'Bob'}:** The harbour ferry took number ${i} across and came back before the bell, as on any other day of that week.`).join('\n\n');

const DIM = 1536;
/** Nearness by shared words, over the whole text: as with a real model, a chunk that is about the question's subject beats the one with the answer in it. */
function embed(text: string): number[] {
  const v = new Array<number>(DIM).fill(0);
  for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) v[Number(BigInt(Bun.hash(word)) % BigInt(DIM))]! += 1;
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

let engine: PGLiteEngine;
const OPTS: DispatchOpts = { remote: true, transport: 'stdio', surface: 'full', allowedOps: allowedOpNames(operations, 'full'), sourceId: 'default' } as DispatchOpts;
type Row = { slug: string; chunk_text?: string; chunk?: string; more_matches?: number };
async function ask(tool: string, args: Record<string, unknown>, opts: DispatchOpts = OPTS): Promise<{ rows: Row[]; lines: string[] }> {
  const r = await dispatchToolCall(engine, tool, args, opts) as { content: Array<{ text: string }>; isError?: boolean };
  expect(r.isError).toBeFalsy();
  const body = JSON.parse(r.content[0]!.text) as Row[] | { results: Row[] };
  return { rows: Array.isArray(body) ? body : body.results, lines: r.content.slice(1).map(c => c.text) };
}
const textOf = (row: Row | undefined) => row?.chunk_text ?? row?.chunk ?? '';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIM, env: { OPENAI_API_KEY: 'sk-test' } } as never);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(embed), values, usage: { tokens: 1 } })) as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');
  await asOwner(engine, async tx => {
    const page = (slug: string, title: string, body: string) => importFromContent(tx, slug, serializeMarkdown({}, body, '', { type: 'note', title, tags: [] }), { forceRechunk: true });
    await page(CHAT, 'Chat 190', TALK);
    await importFromContent(tx, 'conversations/pier', serializeMarkdown({}, `**Alice:** Where do we moor the harbour ferry this winter?\n\n${harbour}\n\n**Alice:** The winter mooring for the ferry is pier seven, from 3 November.\n\n${harbour}`, '', { type: 'conversation', title: 'Pier talk', tags: [] }), { forceRechunk: true });
    await importFromContent(tx, 'conversations/kiln', serializeMarkdown({}, `**Alice:** Who fires the copper kiln?\n\n**Bob:** Let us see.\n\n${aside('kiln').slice(0, 3_000)}\n\n**Bob:** Dana does.`, '', { type: 'conversation', title: 'Kiln talk', tags: [] }), { forceRechunk: true });
    await page('notes/short', 'Short note', 'The coaching clients meet on Tuesday.');
    for (let i = 0; i < 30; i++) await page(`notes/gathering-${i}`, `Gathering ${i}`, `# Gathering ${i}\n\nWhat the walkers said, part ${i}.\n\n${aside(`topic${i}`)}`);
  });
}, 180_000);

afterAll(async () => { __setEmbedTransportForTests(null); resetGateway(); await engine?.disconnect(); });

describe('the line that answers, from a page ranked by another chunk', () => {
  for (const tool of ['search', 'query', 'recall'] as const) {
    test(`${tool} shows it, says that the page holds more, and names the call that reads it all`, async () => {
      const args = { query: QUESTION, ...(tool === 'query' ? { expand: false } : {}) };
      const ranked = await withConfig(engine, { 'search.long_page_unit': 'off' }, () => ask(tool, args));
      const before = ranked.rows.find(r => r.slug === CHAT)!;
      expect(textOf(before).length).toBeGreaterThan(1_000);
      expect(textOf(before)).not.toContain(ANSWER);
      const { rows, lines } = await ask(tool, args);
      const chat = rows.find(r => r.slug === CHAT);
      expect(textOf(chat)).toContain(ANSWER);
      expect(rows.filter(r => r.slug === CHAT)).toHaveLength(1);
      expect(chat!.more_matches).toBeGreaterThan(0);
      const call = /get_page (\{.*\})/.exec(lines.find(l => l.includes('more_matches'))!)![1]!;
      const whole = await dispatchToolCall(engine, 'get_page', { ...JSON.parse(call), slug: CHAT }, OPTS) as { content: Array<{ text: string }> };
      expect(whole.content[0]!.text).toContain('invoice 40');
    }, 60_000);
  }

  test('a trusted local call shows it too, and the CLI prints that passage', async () => {
    const { rows } = await ask('search', { query: QUESTION }, { remote: false, sourceId: 'default' } as DispatchOpts);
    const chat = rows.find(r => r.slug === CHAT)!;
    expect(textOf(chat)).toContain(ANSWER);
    expect(formatSearchRow({ ...chat, score: 1 } as unknown as SearchResult, QUESTION)).toContain(ANSWER.slice(0, 10));
  });

  test('a unit the caller names, a budget, or a stored search.long_page_unit keeps the ranked chunk', async () => {
    const plain = textOf((await ask('search', { query: QUESTION, return_unit: 'chunk' })).rows.find(r => r.slug === CHAT));
    expect(plain).not.toContain(ANSWER);
    expect(textOf((await ask('search', { query: QUESTION, return_unit: 'auto' })).rows.find(r => r.slug === CHAT))).toBe(plain);
    expect(textOf((await withConfig(engine, { 'search.long_page_unit': 'off' }, () => ask('search', { query: QUESTION }))).rows.find(r => r.slug === CHAT))).toBe(plain);
  });

  test('a long conversation shows its matching passages; a short one that comes first is still whole', async () => {
    for (const tool of ['search', 'recall']) {
      const long = (await ask(tool, { query: 'harbour ferry winter mooring pier' })).rows.find(r => r.slug === 'conversations/pier');
      expect(textOf(long)).toContain('pier seven, from 3 November');
      expect(textOf(long).length).toBeLessThan(6_000);
      const short = (await ask(tool, { query: 'who fires the copper kiln' })).rows[0];
      expect(short?.slug).toBe('conversations/kiln');
      expect(textOf(short)).toContain('Dana does.');
    }
  });

  test('snippet_chars 0 gives the whole ranked chunk, and a number caps the passages', async () => {
    const chat = async (n: number) => textOf((await ask('search', { query: QUESTION, snippet_chars: n })).rows.find(r => r.slug === CHAT));
    expect((await chat(0)).length).toBeGreaterThan(1_000);
    expect(await chat(0)).not.toContain(ANSWER);
    expect((await chat(300)).length).toBeLessThan(500);
  });

  test('a failed page read leaves every row its ranked chunk', async () => {
    const own = engine.getChunkWindows.bind(engine);
    const chat = async (args: Record<string, unknown> = {}) => (await ask('search', { query: QUESTION, ...args })).rows.filter(r => r.slug === CHAT).map(textOf);
    const plain = await chat({ return_unit: 'chunk' });
    engine.getChunkWindows = async () => { throw new Error('the read failed'); };
    try { expect(await chat()).toEqual(plain); } finally { engine.getChunkWindows = own; }
  });

  test('a page that fits is shown whole, with nothing left to ask for', async () => {
    const row = (await ask('recall', { query: 'when do the coaching clients meet, Tuesday?' })).rows.find(r => r.slug === 'notes/short');
    expect(textOf(row)).toContain('The coaching clients meet on Tuesday.');
    expect(row!.more_matches).toBeUndefined();
  });

  test('a row of passages names no chunk as their place: lean recall leaves `delivered` out, include_meta says why', async () => {
    type Delivered = { delivered?: { reason: string; match_spans: unknown[] } };
    const row = async (args: Record<string, unknown> = {}) => (await ask('recall', { query: QUESTION, ...args })).rows.find(r => r.slug === CHAT) as Row & Delivered;
    expect((await row()).delivered).toBeUndefined();
    expect((await row({ include_meta: true })).delivered).toMatchObject({ reason: 'matching_passages', match_spans: [] });
  });

  test('recall gives 8 pages, more when they are short, when the call names no size, names the rest with the call that brings them, and gives what a named size asks for', async () => {
    const first = await ask('recall', { query: 'gathering walkers' });
    expect(first.rows.length).toBeGreaterThanOrEqual(8);
    expect(JSON.stringify(first.rows).length).toBeLessThanOrEqual(9_800);
    expect((await ask('recall', { query: QUESTION })).rows).toHaveLength(8);
    const line = first.lines.find(l => l.includes('Next part: recall'))!;
    expect(line).toContain(`This part holds pages 1-${first.rows.length} of`);
    const next = await ask('recall', JSON.parse(/Next part: recall (\{.*\})/.exec(line)![1]!));
    expect(next.rows.length).toBeGreaterThan(0);
    expect(next.rows.some(r => first.rows.some(f => f.slug === r.slug))).toBe(false);
    const named = (await ask('recall', { query: 'gathering walkers', limit: 25 })).rows;
    expect(named.length).toBeGreaterThanOrEqual(first.rows.length + next.rows.length);
  });
});

describe('choosing passages', () => {
  const pieces = (text: string): PassagePiece[] => text.split(/(?<=\n)/).map(line => ({ text: line, run: 0, heading: line.startsWith('#') ? 1 : 0, speaker: null }));
  const show = (text: string, query: string, ranked: number[] = [], room = passageRoom(RECALL_PASSAGES, 5)) => {
    const all = pieces(text);
    const { shown, more } = choosePassages(all, query, new Set(ranked), room);
    return { text: [...shown].sort((a, b) => a - b).map(i => all[i]!.text).join(''), more };
  };
  const pad = (word: string) => Array.from({ length: 12 }, (_, i) => `${word} paragraph ${i} holds words that have nothing to do with it, and there are quite a few of them here.`).join('\n\n');

  test('words are compared without case, accents or endings, and unspaced scripts by pairs of characters', () => {
    expect([...comparedWords('Launched LAUNCHES café')]).toEqual(['launch', 'cafe']);
    expect(comparedWords('東京本社').has('京本')).toBe(true);
  });

  test('a language that writes without spaces, and one with accents', () => {
    expect(show(`${pad('其他')}\n\n新しい倉庫は大阪にあります。\n\n${pad('別の')}`, '倉庫はどこですか').text).toContain('大阪');
    expect(show(`${pad('Texte')}\n\nLe loyer du café passe à 900 euros.\n\n${pad('Autre')}`, 'Quel est le loyer du cafe ?').text).toContain('900 euros');
  });

  test('a heading or an introducing line comes with what it introduces', () => {
    const { text } = show(`${pad('one')}\n\n## Harbour prices\n\nIt is 40 a night.\n\n${pad('two')}`, 'harbour prices');
    expect(text).toContain('It is 40 a night.');
  });

  test('without a word in common the ranked chunk is shown', () => {
    const text = `${pad('one')}\n\nThe vessel leaves at nine.\n\n${pad('two')}`;
    const at = pieces(text).findIndex(p => p.text.includes('vessel'));
    expect(show(text, 'zzz qqq', [at], passageRoom(RECALL_PASSAGES, 0)).text).toContain('The vessel leaves at nine.');
  });

  test("search's first result keeps the chunk it was ranked by beside the passages, and a caller's own limit holds", () => {
    const text = `${pad('one')}\n\nThe vessel leaves at nine.\n\n${pad('two')}\n\nThe harbour price is 40.`;
    const at = pieces(text).findIndex(p => p.text.includes('vessel'));
    const long = `${text}\n\n${pad('three').repeat(4)}`;
    expect(show(long, 'harbour price', [at], passageRoom(SEARCH_PASSAGES, 0)).text).toMatch(/vessel[\s\S]*price is 40/);
    expect(passageRoom(SEARCH_PASSAGES, 0, 300).clear).toBe(300);
  });

  test('the one-line preview is the best passage', () => {
    expect(bestPassage(`${pad('one')}\n\nThe harbour price is 40.\n\n${pad('two')}`, 'harbour price')).toBe('The harbour price is 40.');
    expect(bestPassage('One line.', 'harbour')).toBe('One line.');
  });
});
