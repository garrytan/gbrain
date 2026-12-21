// #5395 (docs/guides/memory-boundaries.md#fence-markers-in-code): remote reads hide everything after a facts or takes
// begin marker quoted in code, and "a remote whole-page replace of a page with an unpaired quoted marker is refused".
// The refusal exists for takes only (preserveProtectedTakes): the get_page -> put_page round trip of a page that quotes
// the facts marker is accepted and deletes what the read hid.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

type Out = { content: Array<{ text: string }>; isError?: boolean };
const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
let engine: PGLiteEngine;
const call = async (op: string, params: Record<string, unknown>, remote = true) => {
  const out = await dispatchToolCall(engine as never, op, { request_id: randomUUID(), ...params },
    (remote ? { remote: true, transport: 'stdio', sourceId: 'default', auth } : { remote: false, sourceId: 'default' }) as never) as Out;
  return { isError: out.isError === true, json: JSON.parse(out.content[0]!.text) };
};
const FACTS_BEGIN = '<!--- gbrain:facts:begin -->', FACTS_END = '<!--- gbrain:facts:end -->', TAKES_BEGIN = '<!--- gbrain:takes:begin -->';
const body = async (slug: string) => String((await engine.executeRaw<{ compiled_truth: string }>('SELECT compiled_truth FROM pages WHERE slug = $1', [slug]))[0]?.compiled_truth);
const liveFacts = async (slug: string) => (await engine.executeRaw<{ fact: string }>(
  'SELECT fact FROM facts WHERE source_markdown_slug = $1 AND expired_at IS NULL ORDER BY row_num', [slug])).map(r => r.fact);
const write = async (slug: string, text: string, type = 'note') =>
  expect((await call('put_page', { slug, content: `---\ntitle: Example\ntype: ${type}\n---\n${text}` }, false)).isError).toBe(false);
/** What an agent does to change a page: read it, send back what it read (edited or not) with the revision. */
const roundTrip = async (slug: string, edit = (content: string) => content) => {
  const page = (await call('get_page', { slug, include_content: true })).json;
  const out = await call('put_page', { slug, content: edit(String(page.content)), expected_revision: page.revision });
  return { refused: out.isError, code: out.isError ? (out.json.code ?? out.json.error) : undefined };
};

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({} as never);
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw("INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('agent-example', 'Synthetic agent', 'read write', 'default')");
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('1. a page that mentions the facts begin marker in inline code keeps the rest of the page', async () => {
  await write('notes/fence-howto-example', `Facts sit in a fence that opens with \`${FACTS_BEGIN}\`.\n\nThe renewal with Acme Example is due in March.\n`);
  const out = await roundTrip('notes/fence-howto-example');
  expect({ ...out, kept: (await body('notes/fence-howto-example')).includes('due in March') }).toEqual({ refused: true, code: 'invalid_params', kept: true });
}, 60_000);

test('2. the same mention above the facts fence: the rest of the page and the facts the reader never saw stay', async () => {
  await write('people/alice-example', `Alice keeps notes on gbrain; its facts fence opens with \`${FACTS_BEGIN}\`.\n\nShe leads the Acme Example renewal.\n`, 'person');
  for (const [fact, visibility] of [['Alice prefers tea', 'world'], ['Alice moved to Osaka', 'world'], ['Alice has a private note', 'private']] as const) {
    expect((await call('remember', { fact, entity: 'people/alice-example', provenance: 'example', visibility }, false)).isError).toBe(false);
  }
  const out = await roundTrip('people/alice-example');
  expect({ ...out, kept: (await body('people/alice-example')).includes('She leads'), facts: await liveFacts('people/alice-example') })
    .toEqual({ refused: true, code: 'invalid_params', kept: true, facts: ['Alice prefers tea', 'Alice moved to Osaka', 'Alice has a private note'] });
}, 60_000);

test('3. a facts example quoted in a code block keeps its rows', async () => {
  const example = `${FACTS_BEGIN}\n\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n`
    + '|---|---|---|---|---|---|---|---|---|---|\n| 1 | Example private claim | fact | 1.0 | private | medium | 2026-01-01 |  | example |  |\n' + FACTS_END;
  await write('notes/fence-format-example', `Example:\n\n\`\`\`markdown\n${example}\n\`\`\`\n\nEnd of the example.\n`);
  const out = await roundTrip('notes/fence-format-example');
  expect({ ...out, kept: (await body('notes/fence-format-example')).includes('Example private claim') }).toEqual({ refused: true, code: 'invalid_params', kept: true });
}, 60_000);

test('control: the same round trip with the takes begin marker is refused (the documented rule)', async () => {
  await write('notes/takes-howto-example', `Takes sit in a fence that opens with \`${TAKES_BEGIN}\`.\n\nThe renewal with Acme Example is due in March.\n`);
  const out = await roundTrip('notes/takes-howto-example');
  expect({ ...out, kept: (await body('notes/takes-howto-example')).includes('due in March') }).toEqual({ refused: true, code: 'invalid_params', kept: true });
}, 60_000);

test('control: a page with a facts fence and no quoted marker still takes a remote edit', async () => {
  await write('people/bob-example', 'Bob works at Acme Example.\n', 'person');
  expect((await call('remember', { fact: 'Bob prefers coffee', entity: 'people/bob-example', provenance: 'example', visibility: 'world' }, false)).isError).toBe(false);
  const out = await roundTrip('people/bob-example', content => content.replace('Bob works at Acme Example.', 'Bob leads sales at Acme Example.'));
  expect({ ...out, edited: (await body('people/bob-example')).includes('Bob leads sales'), facts: await liveFacts('people/bob-example') })
    .toEqual({ refused: false, code: undefined, edited: true, facts: ['Bob prefers coffee'] });
}, 60_000);

test('control: the brain host can still replace such a page (local write)', async () => {
  await write('notes/fence-local-example', `Facts sit in a fence that opens with \`${FACTS_BEGIN}\`.\n\nOld paragraph.\n`);
  const revision = (await call('get_page', { slug: 'notes/fence-local-example' }, false)).json.revision;
  const out = await call('put_page', { slug: 'notes/fence-local-example', content: '---\ntitle: Example\ntype: note\n---\nRewritten without the marker.\n', expected_revision: revision }, false);
  expect({ refused: out.isError, body: await body('notes/fence-local-example') }).toEqual({ refused: false, body: 'Rewritten without the marker.' });
}, 60_000);
