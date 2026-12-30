/**
 * #14354, #13775: an agent's `search`, `query` and `recall` answer fits what its
 * client shows, and what did not fit is one call away.
 *
 * 1. Protects: Claude Code shows 50,000 characters of a tool result and Codex
 *    48,000 bytes; past that the agent sees a 2 KB preview or loses the middle.
 *    A default answer holds at most 24,000 bytes and one that names a size at
 *    most 45,000, over all text blocks.
 * 2. Fails when: an answer is larger, a row is cut or dropped without a word,
 *    the "Next part" call does not run as written, or the parts leave a gap or
 *    repeat a row against the uncut answer (`mcp.result_rows: full`).
 * 3. Seams: `dispatchToolCall` and the production HTTP app on in-memory PGLite,
 *    keyword search over made-up pages; no model.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations } from '../src/core/operations.ts';
import { readRoomDeclaration } from '../src/core/access/room.ts';
import { ANSWER_BYTES_KEY, answerBytesValueProblem, DEFAULT_ANSWER_BYTES, MAX_ANSWER_BYTES } from '../src/core/search/answer-size.ts';
import { dispatchToolCall, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { fitRows, nextRowsCall, takeRowsCursor } from '../src/mcp/answer-fit.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { callTool, legacyToken, startServeHttp, type LiveServeHttp, type ToolResultWire } from './helpers/live-mcp-servers.ts';
import { asOwner } from './helpers/owner-tier.ts';

const QUERY = 'lantern ferry schedule';
const PAGES = 30;
const opts = (surface: 'full' | 'starter' | 'verbs', extra: Partial<DispatchOpts> = {}): DispatchOpts => ({ remote: true, transport: 'stdio', surface, allowedOps: allowedOpNames(operations, surface), sourceId: 'default', ...extra } as DispatchOpts);

type Answer = { content: Array<{ text: string }>; isError?: boolean };
type Ask = (tool: string, args: Record<string, unknown>) => Promise<Answer>;
const via = (o: DispatchOpts): Ask => (tool, args) => dispatchToolCall(engine, tool, args, o) as Promise<Answer>;
const bytes = (a: Answer) => a.content.reduce((n, c) => n + Buffer.byteLength(c.text, 'utf8'), 0);
const rowKey = (r: { slug: string; chunk_text?: string }) => `${r.slug}|${r.chunk_text}`;

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');
  // Long rows, so that an answer has something to cut; the default rows are short (question-passages.test.ts).
  await engine.setConfig('search.long_page_unit', 'section');
  await asOwner(engine, async tx => {
    for (let i = 0; i < PAGES; i++) {
      const body = `# Ferry ${i}\n\nThe lantern ferry schedule for pier ${i} changed.\n\n${`Pier ${i} notes on the lantern ferry schedule, tides, crews and the ticket desk — größer. `.repeat(12 + (i % 5) * 3)}`;
      await importFromContent(tx, `notes/ferry-${String(i).padStart(2, '0')}`, serializeMarkdown({}, body, '', { type: 'note', title: `Ferry ${i}`, tags: [] }), { noEmbed: true, forceRechunk: true });
    }
    for (let i = 0; i < 40; i++) {
      await tx.insertFact({ fact: `Lantern ferry schedule rule ${i}: boats leave at ${i} past the hour. ${'More about it. '.repeat(20)}`, kind: 'fact', entity_slug: `projects/ferry-${i % 3}`, source: 'test', visibility: 'world' }, { source_id: 'default' });
    }
    await importFromContent(tx, 'notes/one-off', serializeMarkdown({}, 'The pelican beacon code is 91.', '', { type: 'note', title: 'One off', tags: [] }), { noEmbed: true, forceRechunk: true });
  });
}, 180_000);

afterAll(async () => { await engine?.disconnect(); });

/** The call an answer names for its next part, read the way an agent reads it. */
function nextCall(tool: string, a: Answer): Record<string, unknown> | null {
  for (const { text } of a.content.slice(1)) {
    const m = new RegExp(`(?:: ${tool}|with next =) (\\{"[^\\n]*"cursor":"[^\\n]*\\})`).exec(text);
    if (m) return JSON.parse(m[1]!);
  }
  return null;
}

/** Follows the named calls to the end and returns every part. */
async function readAll(ask: Ask, tool: string, args: Record<string, unknown>): Promise<Answer[]> {
  const parts: Answer[] = [];
  let next: Record<string, unknown> | null = args;
  while (next && parts.length < 40) {
    const a = await ask(tool, next);
    expect(a.isError).toBeFalsy();
    parts.push(a);
    next = nextCall(tool, a);
  }
  return parts;
}

describe('search and query', () => {
  for (const tool of ['search', 'query'] as const) {
    const base = tool === 'query' ? { expand: false } : {};
    for (const [name, args, max] of [['no size named', {}, DEFAULT_ANSWER_BYTES], ['limit 60', { limit: 60 }, MAX_ANSWER_BYTES]] as const) {
      test(`${tool}, ${name}: every part fits, every row is whole, and the parts are the uncut answer`, async () => {
        const call = { query: QUERY, ...base, ...args };
        const uncut = JSON.parse((await via(opts('full', { resultRows: 'full' }))(tool, call)).content[0]!.text) as Array<{ slug: string; chunk_text?: string }>;
        const parts = await readAll(via(opts('full')), tool, call);
        expect(parts.length).toBeGreaterThan(1);
        for (const p of parts) expect(bytes(p)).toBeLessThanOrEqual(max);
        expect(parts.flatMap(p => JSON.parse(p.content[0]!.text)).map(rowKey)).toEqual(uncut.map(rowKey));
        const first = parts[0]!.content.map(c => c.text).join('\n');
        const shown = JSON.parse(parts[0]!.content[0]!.text).length;
        expect(first).toContain(`[gbrain ${tool}] Rows 1-${shown} of ${uncut.length}, best first. The other ${uncut.length - shown} did not fit in one answer, from notes/`);
        expect(parts.at(-1)!.content.map(c => c.text).join('\n')).toContain('that was the last part.');
      }, 120_000);
    }
  }

  test('keyword match pages on through its own count line, with no gap and no repeat', async () => {
    const parts = await readAll(via(opts('full')), 'search', { query: 'ferry', match: 'keyword' });
    const slugs = parts.flatMap(p => (JSON.parse(p.content[0]!.text) as Array<{ slug: string }>).map(r => r.slug));
    expect(parts.length).toBeGreaterThan(1);
    expect(new Set(slugs).size).toBe(slugs.length);
    expect(slugs.length).toBe(PAGES);
    for (const p of parts) expect(bytes(p)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES);
  }, 120_000);

  test('an answer that fits carries no such line', async () => {
    const a = await via(opts('full'))('search', { query: 'pelican beacon' });
    expect(a.content.some(c => c.text.includes('did not fit') || c.text.includes('Next part'))).toBe(false);
  });

  test('a room declaration leaves the same rows and still fits', async () => {
    const { declaration } = readRoomDeclaration({ header: 'guest' }, {});
    const plain = await via(opts('full'))('search', { query: QUERY });
    const marked = await via(opts('full', { roomDeclaration: declaration! }))('search', { query: QUERY });
    expect(bytes(marked)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES + 2_000);
    expect(JSON.parse(marked.content[0]!.text).map(rowKey)).toEqual(JSON.parse(plain.content[0]!.text).map(rowKey));
  });

  test('a trusted local call, gbrain\'s thin client and mcp.result_rows: full are never cut', async () => {
    for (const o of [{ remote: false, sourceId: 'default' } as DispatchOpts, opts('full', { thinClient: true }), opts('full', { resultRows: 'full' })]) {
      const a = await via(o)('search', { query: QUERY, limit: 60 });
      expect(bytes(a)).toBeGreaterThan(MAX_ANSWER_BYTES);
      expect(a.content.some(c => c.text.includes('did not fit'))).toBe(false);
    }
  });

  test(`${ANSWER_BYTES_KEY} sets the size, and 0 turns fitting off`, async () => {
    try {
      await engine.setConfig(ANSWER_BYTES_KEY, '11000');
      expect(bytes(await via(opts('full'))('search', { query: QUERY }))).toBeLessThanOrEqual(11_000);
      await engine.setConfig(ANSWER_BYTES_KEY, '0');
      expect(bytes(await via(opts('full'))('search', { query: QUERY, limit: 60 }))).toBeGreaterThan(MAX_ANSWER_BYTES);
    } finally { await engine.unsetConfig(ANSWER_BYTES_KEY); }
    expect(['0', '10000', '24000'].map(answerBytesValueProblem)).toEqual([null, null, null]);
    for (const bad of ['3999', '-1', '1e5', 'lots', '']) expect(answerBytesValueProblem(bad)).toContain(ANSWER_BYTES_KEY);
  });
});

describe('recall', () => {
  for (const surface of ['full', 'starter', 'verbs'] as const) {
    test(`${surface}: facts and pages read on to the end with no gap and no repeat`, async () => {
      const uncut = JSON.parse((await via(opts(surface, { resultRows: 'full' }))('recall', { query: QUERY })).content[0]!.text);
      const parts = await readAll(via(opts(surface)), 'recall', { query: QUERY });
      expect(parts.length).toBeGreaterThan(1);
      for (const p of parts) expect(bytes(p)).toBeLessThanOrEqual(DEFAULT_ANSWER_BYTES + 1_000);
      const bodies = parts.map(p => JSON.parse(p.content[0]!.text));
      expect(bodies.flatMap(b => b.facts.map((f: { id: number }) => f.id))).toEqual(uncut.facts.map((f: { id: number }) => f.id));
      expect(bodies.flatMap(b => b.results.map((r: { slug: string }) => r.slug))).toEqual(uncut.results.map((r: { slug: string }) => r.slug));
    }, 120_000);
  }

  test('a named entity\'s facts read on too', async () => {
    const parts = await readAll(via(opts('starter')), 'recall', { entity: 'projects/ferry-0', limit: 50 });
    const ids = parts.flatMap(p => JSON.parse(p.content[0]!.text).facts.map((f: { id: number }) => f.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(14);
  });
});

test('over HTTP the starter surface runs the named call as it stands', async () => {
  let serve: LiveServeHttp | undefined;
  try {
    serve = await startServeHttp(engine, { surface: 'starter' });
    const token = await legacyToken(engine, ['read']);
    const ask: Ask = (tool, args) => callTool(serve!.base, token, tool, args) as Promise<ToolResultWire>;
    const parts = await readAll(ask, 'query', { query: QUERY });
    const slugs = parts.flatMap(p => (JSON.parse(p.content[0]!.text) as Array<{ slug: string }>).map(r => r.slug));
    expect(parts.length).toBeGreaterThan(1);
    expect(new Set(slugs).size).toBe(slugs.length);
  } finally { await serve?.close(); }
}, 120_000);

describe('cursors', () => {
  test('a cursor the tool never returned is refused, not ignored', async () => {
    for (const [tool, cursor] of [['query', 'abc'], ['recall', 'rows:3'], ['query', 'rows:0.7'], ['recall', 'rows:x']] as const) {
      const a = await via(opts('full'))(tool, { query: QUERY, cursor });
      expect({ tool, cursor, refused: a.isError, text: a.content[0]!.text.includes('cursor') }).toEqual({ tool, cursor, refused: true, text: true });
    }
  });

  test('past the end there are no rows and the answer says so', async () => {
    const a = await via(opts('full'))('search', { query: 'pelican beacon', cursor: 'rows:50' });
    expect(JSON.parse(a.content[0]!.text)).toEqual([]);
    expect(a.content.map(c => c.text).join('\n')).toContain('No more rows: this search returned 1.');
  });

  test('a rows cursor carries the caller\'s own keyword cursor inside', () => {
    const next = nextRowsCall({ query: 'q', match: 'keyword', cursor: 'kw-2' }, '7');
    expect(next).toEqual({ query: 'q', match: 'keyword', cursor: 'rows:7:kw-2' });
    expect(takeRowsCursor('search', next)).toEqual({ params: { query: 'q', match: 'keyword', cursor: 'kw-2' }, at: { rows: 7, results: 0 } });
    expect(takeRowsCursor('get_page', next)).toEqual({ params: next, at: null });
  });
});

test('a single row over the size keeps its start and names the page to read', () => {
  const row = { slug: 'notes/long', source_id: 'peer', chunk_text: `Start of it. ${'word '.repeat(20_000)}` };
  const out = fitRows('search', [row, { slug: 'notes/next', chunk_text: 'x' }], { query: 'q' }, {}, null, 24_000, 500);
  expect(out.rows).toHaveLength(1);
  expect(Buffer.byteLength(JSON.stringify(out.rows), 'utf8')).toBeLessThanOrEqual(24_000);
  const text = (out.rows[0] as { chunk_text: string }).chunk_text;
  expect(text).toStartWith('Start of it.');
  expect(text).toContain('read the page with get_page {"slug": "notes/long", "source_id": "peer"}]');
  expect(out.line).toContain('The other 1 did not fit in one answer, from notes/next. Next part: search {"query":"q","cursor":"rows:1"}');
});
