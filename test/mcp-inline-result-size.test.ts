import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';

/** #13137: Claude Code saves a longer text result to a file and shows the model only its path. */
const CLAUDE_CODE_DEFAULT_CHARS = 50_000;
const LINES = [
  'We agreed to send the revised schedule before the end of the week.', 'The finance team asked for a second quote with the discount applied.',
  'Support volume doubled after the last release.', 'Legal wants the liability cap back at twelve months of fees.', 'The board pack goes out on Monday morning.',
];
const text = (n: number) => Array.from({ length: n }, (_, i) => LINES[(i * 7 + (i >> 3)) % LINES.length]).join(' ');
const chat = Array.from({ length: 290 }, (_, i) =>
  `**${i % 2 ? 'Assistant' : 'User'}** (2026-10-01 10:${String(i % 60).padStart(2, '0')}): ${i === 9 ? 'What did Acme Example say about the contract renewal? ' : ''}${text(3)}`).join('\n\n');
const log = Array.from({ length: 250 }, (_, i) => `## Day ${i + 1}\n\n${text(7)}`).join('\n\n');
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await importFromContent(engine, 'conversations/2026-10-01-planning', `---\ntype: conversation\ntitle: Planning chat\ndate: 2026-10-01\n---\n${chat}\n`, { noEmbed: true });
  await importFromContent(engine, 'notes/operations-log', `---\ntype: note\ntitle: Operations log\n---\n${log}\n`, { noEmbed: true });
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
const QUESTION = 'Acme Example contract renewal';
for (const [tool, args, holds] of [
  ['search', { query: QUESTION }, 'about the contract renewal?'],
  ['query', { query: `What did ${QUESTION} bring up?` }, 'about the contract renewal?'],
  ['get_page', { slug: 'conversations/2026-10-01-planning' }, 'about the contract renewal?'],
  ['get_page', { slug: 'notes/operations-log' }, '## Day 250'],
  ['fetch', { id: 'notes/operations-log' }, '## Day 250'],
] as Array<[string, Record<string, unknown>, string]>) {
  test(`${tool} ${JSON.stringify(args)} stays inside the size its tool declares`, async () => {
    const out = await dispatchToolCall(engine, tool, args, { remote: true, transport: 'stdio', sourceId: 'default', auth } as never);
    expect(out.isError).toBeFalsy();
    const chars = out.content.reduce((n, c) => n + (c.text?.length ?? 0), 0);
    expect(out.content[0]!.text).toContain(holds);
    const declared = buildToolDefs(operations.filter(o => o.name === tool))[0]!._meta?.['anthropic/maxResultSizeChars'];
    expect(chars).toBeLessThanOrEqual(typeof declared === 'number' ? declared : CLAUDE_CODE_DEFAULT_CHARS);
  }, 60_000);
}

test('listings keep the client limit', () => {
  for (const tool of ['list_pages', 'get_backlinks', 'traverse_graph']) {
    expect(buildToolDefs(operations.filter(o => o.name === tool))[0]!._meta).toBeUndefined();
  }
});
