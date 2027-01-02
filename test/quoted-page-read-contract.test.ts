/**
 * What a program that checks its own saves may rely on (docs/mcp/README.md, "Reading quoted page text"):
 * the fence around quoted text is three backticks or more, the closing line repeats the opening run, and the
 * revision put_page returns is the one get_page reports. A parser that expected exactly three broke in 0.60.894.0.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fencePageText, fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { budgetMcpRecallResult } from '../src/mcp/recall-inline-budget.ts';
import { managedBrain } from './helpers/managed-brain.ts';

/** The pattern the docs give, read from the docs. */
const GUIDE = readFileSync(join(import.meta.dir, '../docs/mcp/README.md'), 'utf8');
const QUOTED = new RegExp(/#### Reading quoted page text[\s\S]*?```js\n\/(.*)\/\n```/.exec(GUIDE)![1]!);
const SLUG = 'notes/quoted-read-example';
const bodies = { plain: 'Gate code changed.\nSecond line.', 'a code block': 'Run:\n\n```sh\nls\n```\n\nDone.', 'Windows line endings': 'Gate code changed.\r\nSecond line.\r\n', 'a run of five backticks': 'Run:\n\n`````\nls\n`````\n\nDone.' };

for (const [name, body] of Object.entries(bodies)) test(`the documented pattern reads page text and excerpts holding ${name}`, () => {
  for (const fenced of [fencePageText(body, SLUG), fenceTranscriptText(body, SLUG)]) expect(QUOTED.exec(fenced)?.[2]).toBe(body);
  expect(QUOTED.exec(body)).toBeNull();
});

test('over MCP an agent can check a save by its revision and text, a retry stores nothing new, and the pattern reads search results', () => managedBrain(async ({ engine }) => {
  const call = async (op: string, params: Record<string, unknown>) => {
    const res = await dispatchToolCall(engine, op, params, { remote: true, sourceId: 'default' });
    expect(res.isError ? res.content[0]!.text : '').toBe('');
    return JSON.parse(res.content[0]!.text);
  };
  const text = (quoted: unknown) => QUOTED.exec(String(quoted))?.[2];
  const body = bodies['a code block'];
  const save = { slug: SLUG, content: `---\ntype: note\ntitle: Gate example\n---\n\n${body}\n`, request_id: randomUUID(), wait_ms: 30_000 };
  const saved = await call('put_page', save);
  expect(saved.state).toBe('committed');
  const page = await call('get_page', { slug: SLUG, include_content: true });
  expect(page.revision).toBe(saved.revision);
  expect(text(page.content)).toContain(body);
  expect(text(page.title)).toBe('Gate example');
  expect(text((await call('get_page', { slug: SLUG })).compiled_truth)).toBe(body);
  expect(text((await call('fetch', { id: SLUG })).text)).toContain(body);
  for (const op of ['search', 'query']) {
    const rows = await call(op, { query: 'gate example' });
    expect(rows.map((r: { chunk_text: string }) => text(r.chunk_text))).toEqual([body]);
  }
  expect((await call('put_page', save)).revision).toBe(saved.revision);
  expect(await engine.executeRaw('SELECT count(*)::int AS n FROM pages WHERE slug=$1', [SLUG])).toEqual([{ n: 1 }]);
}), 120_000);

/** A row that was cut ends with a line after the quote; the pattern reads the part that is shown. */
function expectCutRowRead(row: string): void {
  expect(row).toContain('\n… [truncated ');
  const text = QUOTED.exec(row)?.[2];
  expect(text).toStartWith('Lantern restock list:');
  expect(text).not.toContain('[truncated ');
}
const LONG = `Lantern restock list:\n\n\`\`\`json\n{\n${Array.from({ length: 1200 }, (_, i) => `  "lantern_${i}": "restock shelf ${i}",`).join('\n')}\n}\n\`\`\`\n\nDone.`;

test('over MCP the pattern reads a search or query row that was cut by snippet_chars, by token_budget or to fit the answer', () => managedBrain(async ({ engine }) => {
  const call = async (op: string, params: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, op, params, { remote: true, sourceId: 'default' })).content[0]!.text);
  expect((await call('put_page', { slug: SLUG, content: `---\ntype: note\ntitle: Lantern list\n---\n\n${LONG}\n`, wait_ms: 30_000 })).state).toBe('committed');
  for (const op of ['search', 'query']) {
    const [snippet] = await call(op, { query: 'lantern restock', snippet_chars: 200 });
    expect(QUOTED.exec(snippet.chunk_text)?.[2]).toMatch(/… \[truncated [^\n]*$/);
    const [passage] = await call(op, { query: 'lantern restock', return_unit: 'page', token_budget: 300 });
    expect([QUOTED.exec(passage.chunk_text)?.[2]?.includes('[truncated '), passage.delivered.truncated]).toEqual([false, true]);
  }
  await engine.setConfig('mcp.answer_bytes', '10000');
  for (const op of ['search', 'query']) expectCutRowRead((await call(op, { query: 'lantern restock' }))[0].chunk_text);
}), 120_000);

test('the pattern reads a recall passage and fact that were cut to fit the answer', () => {
  const results = Array.from({ length: 12 }, (_, i) => ({ slug: `${SLUG}-${i}`, source_id: 'default', quoted: 'transcript', chunk: fenceTranscriptText(LONG, `${SLUG}-${i}`) }));
  const facts = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, quoted: 'transcript', fact: fenceTranscriptText(LONG, `fact ${i + 1}`) }));
  const answer = budgetMcpRecallResult({ total: facts.length, facts, results }, { query: 'lantern restock' }, { remote: true, canGetPage: true }) as { facts: Array<{ fact: string }>; results: Array<{ chunk: string }> };
  expect([answer.facts.length > 0, answer.results.length > 0]).toEqual([true, true]);
  for (const row of [...answer.facts.map(f => f.fact), ...answer.results.map(r => r.chunk)]) expectCutRowRead(row);
});
