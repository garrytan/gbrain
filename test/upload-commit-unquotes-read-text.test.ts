// #8384: put_page takes off the quote fences a remote read puts on a page's text, so a page read and written back is
// unchanged. commit_page_upload must do the same, or the page becomes a quoted copy of itself and loses frontmatter keys.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

type Out = { content: Array<{ text: string }>; isError?: boolean };
const auth = { token: 't', clientId: 'agent-example', principal: { kind: 'oauth_client', id: 'agent-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] };
let engine: PGLiteEngine;
const call = async (op: string, params: Record<string, unknown>) => {
  const out = await dispatchToolCall(engine as never, op, params, { remote: true, transport: 'stdio', sourceId: 'default', auth } as never) as Out;
  return { isError: out.isError === true, json: JSON.parse(out.content[0]!.text) };
};
const sha = (text: string) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
const page = async (slug: string) => (await engine.executeRaw<{ title: string; frontmatter: unknown; compiled_truth: string }>(
  'SELECT title, frontmatter, compiled_truth FROM pages WHERE slug = $1', [slug]))[0];
async function upload(slug: string, content: string, revision: string) {
  const begin = await call('begin_page_upload', { slug, mode: 'replace', total_bytes: Buffer.byteLength(content, 'utf8'), sha256: sha(content), expected_revision: revision, request_id: randomUUID() });
  expect(begin.isError).toBe(false);
  const size = Math.floor(begin.json.part_max_frame_bytes / 2);
  for (let at = 0, part = 0; at < content.length; at += size, part++) {
    const text = content.slice(at, at + size);
    expect((await call('upload_page_part', { upload_id: begin.json.upload_id, part, text, part_sha256: sha(text) })).isError).toBe(false);
  }
  return call('commit_page_upload', { upload_id: begin.json.upload_id });
}
async function readWhole(slug: string) {
  const read = (await call('get_page', { slug, include_content: true })).json;
  return { content: String(read.content), revision: String(read.revision) };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({} as never);
  await engine.initSchema();
  await engine.setConfig('sync.write_through', 'false');
  await engine.executeRaw("INSERT INTO oauth_clients(client_id, client_name, scope, source_id) VALUES ('agent-example', 'Synthetic agent', 'read write', 'default')");
  const person = '---\ntitle: Alice Example\ntype: person\naliases: [Alice Old Name]\ncompany: Acme Example\n---\nAlice Example leads the Acme Example renewal.\n';
  for (const slug of ['people/alice-example', 'people/bob-example', 'people/carol-example']) expect((await call('put_page', { slug, content: person, request_id: randomUUID() })).isError).toBe(false);
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('an upload of the page as get_page returned it leaves the page as it was', async () => {
  const before = await page('people/alice-example');
  const read = await readWhole('people/alice-example');
  const out = await upload('people/alice-example', read.content, read.revision);
  expect({ refused: out.isError, ...(await page('people/alice-example')) }).toEqual({ refused: false, ...before });
}, 60_000);

test('an upload of an edited read changes only the edited sentence', async () => {
  const before = await page('people/carol-example');
  const read = await readWhole('people/carol-example');
  const out = await upload('people/carol-example', read.content.replace('leads the Acme Example renewal.', 'leads the Acme Example renewal and the launch.'), read.revision);
  expect({ refused: out.isError, ...(await page('people/carol-example')) })
    .toEqual({ refused: false, ...before, compiled_truth: 'Alice Example leads the Acme Example renewal and the launch.' });
}, 60_000);

test('control: an upload of text that was never read is stored as sent', async () => {
  const read = await readWhole('people/bob-example');
  const out = await upload('people/bob-example', '---\ntitle: Bob Example\ntype: person\n---\nBob Example runs the launch.\n', read.revision);
  const after = await page('people/bob-example');
  expect({ refused: out.isError, title: after.title, body: after.compiled_truth }).toEqual({ refused: false, title: 'Bob Example', body: 'Bob Example runs the launch.' });
}, 60_000);
