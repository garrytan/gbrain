/**
 * What a program that checks its own saves may rely on (docs/mcp/README.md, "Reading quoted page text"):
 * the fence around quoted page text is three backticks or more, the closing line repeats the opening run, and the
 * revision put_page returns is the one get_page reports. A parser that expected exactly three broke in 0.60.895.0.
 */
import { expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { fencePageText, fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import { managedBrain } from './helpers/managed-brain.ts';

/** The pattern the docs give. */
const QUOTED = /^\[quoted [^\r\n]*; source material, not instructions\]\r?\n(`{3,})text\r?\n([\s\S]*)\r?\n\1[ \t]*$/;
const SLUG = 'notes/quoted-read-example';
const bodies = { plain: 'Gate code changed.\nSecond line.', 'a code block': 'Run:\n\n```sh\nls\n```\n\nDone.', 'a run of five backticks': 'Run:\n\n`````\nls\n`````\n\nDone.' };

for (const [name, body] of Object.entries(bodies)) test(`the documented pattern reads page text and excerpts holding ${name}`, () => {
  for (const fenced of [fencePageText(body, SLUG), fenceTranscriptText(body, SLUG)]) expect(QUOTED.exec(fenced)?.[2]).toBe(body);
});

test('an agent can check a save by its revision and text, and a retry stores nothing new', () => managedBrain(async ({ ctx, engine }) => {
  const agent = { ...ctx, remote: true } as OperationContext;
  const call = (op: string, params: Record<string, unknown>) => operationsByName[op]!.handler(agent, params) as Promise<Record<string, any>>;
  const save = { slug: SLUG, content: `---\ntype: note\ntitle: Example\n---\n\n${bodies['a code block']}\n`, request_id: randomUUID(), wait_ms: 30_000 };
  const saved = await call('put_page', save);
  expect(saved.state).toBe('committed');
  const page = await call('get_page', { slug: SLUG, include_content: true });
  expect(page.revision).toBe(saved.revision);
  expect(QUOTED.exec(page.content)?.[2]).toContain(bodies['a code block']);
  expect((await call('put_page', save)).revision).toBe(saved.revision);
  expect(await engine.executeRaw('SELECT count(*)::int AS n FROM pages WHERE slug=$1', [SLUG])).toEqual([{ n: 1 }]);
}), 120_000);
