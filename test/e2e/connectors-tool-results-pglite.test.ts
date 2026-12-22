/**
 * A live sync reads what the assistant's tools returned, so a reply that follows text from an attached library is
 * withheld as it is in an account export.
 *
 * 1. Protects: `connectors sync claude` and `chatgpt` keep the tool results a conversation carries; the reply after a
 *    library excerpt and the title are left out, the user's own words are kept; a file tool that returns text in the
 *    excerpt format changes nothing; a response without its tool results is a failed fetch on a brain with a library.
 * 2. Fails when: the provider asks for or passes on less than the whole tool blocks.
 * 3. Real client and import against a made-up backend that hides tool blocks unless they are asked for, on PGLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { runConnectorSync } from '../../src/core/connectors/sync.ts';
import { CONNECTOR_SPOOL_BYTES } from '../../src/core/connectors/spool.ts';
import { saveCredential } from '../../src/core/connectors/credentials.ts';
import { connectorSourceKey } from '../../src/core/connectors/config-keys.ts';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../../src/core/libraries/session-mark.ts';
import { LIBRARIES_ATTACHED_KEY } from '../../src/core/engine-sql/libraries.ts';
import type { TranscriptsIngestResult } from '../../src/core/transcripts/ingest.ts';

const NOTICE = '```\nThis block is not supported on your current device yet.\n```';
const EXCERPT = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});
const TITLE = 'Tents after the quake';
const ASKED = 'What did the paper say?';
const REPLY = 'People slept in tents.';
const START = Date.UTC(2026, 10, 20, 10);
const at = (i: number) => new Date(START + i * 60_000).toISOString();

type Block = Record<string, unknown>;
const said = (text: string): Block => ({ type: 'text', text });
const call = (name: string, id = 't1'): Block => ({ type: 'tool_use', id, name, input: {}, integration_name: 'gbrain' });
const result = (name: string, text: string, id = 't1'): Block => ({ type: 'tool_result', tool_use_id: id, name, content: [said(text)] });

function claudeConversation(id: string, ...replies: Block[][]) {
  return { uuid: id, name: TITLE, created_at: at(0), updated_at: at(9), chat_messages: [
    { uuid: `${id}-q`, sender: 'human', created_at: at(0), text: '', content: [said(ASKED)] },
    ...replies.map((content, i) => ({ uuid: `${id}-${i}`, sender: 'assistant', created_at: at(i + 1), text: '', content })),
  ] };
}

interface Backend { conversations: Array<ReturnType<typeof claudeConversation>>; ignoresRenderAllTools?: boolean }
/** claude.ai as its web app sees it: a tool block is a notice unless the request asks for every tool block. */
const claudeBackend = (b: Backend) => async (raw: string): Promise<Response> => {
  const url = new URL(raw);
  if (url.pathname.endsWith('/organizations')) return Response.json([{ uuid: 'org-1' }]);
  const id = /chat_conversations\/([^/]+)$/.exec(url.pathname)?.[1];
  if (!id) return Response.json(b.conversations.map(({ chat_messages: _m, ...row }) => row));
  const conv = b.conversations.find((c) => c.uuid === id)!;
  if (!b.ignoresRenderAllTools && url.searchParams.get('render_all_tools') === 'true') return Response.json(conv);
  return Response.json({ ...conv, chat_messages: conv.chat_messages.map((m) => ({ ...m, content: m.content.map((c) => (c.type === 'text' ? c : said(NOTICE))) })) });
};

let engine: PGLiteEngine;
let tmp: string;
const prevHome = process.env.GBRAIN_HOME;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
afterAll(async () => {
  await engine.disconnect();
  if (prevHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = prevHome;
});
beforeEach(async () => {
  await resetPgliteState(engine);
  tmp = mkdtempSync(join(tmpdir(), 'gb-connectors-tools-'));
  process.env.GBRAIN_HOME = tmp;
  for (const provider of ['claude', 'chatgpt'] as const) saveCredential({ provider, strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
});
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); });

const sync = (provider: 'claude' | 'chatgpt', fetchImpl: (url: string) => Promise<Response>, deps: Record<string, unknown> = {}, nowMs = START + 3_600_000) =>
  runConnectorSync(engine, { provider, sourceId: 'default', deps: { fetchImpl, now: () => nowMs, sleep: () => Promise.resolve(), ...deps } });
const pages = () => engine.executeRaw<{ title: string; body: string; raw: string }>(
  "SELECT p.title, p.compiled_truth AS body, coalesce(r.data::text, '') AS raw FROM pages p LEFT JOIN raw_data r ON r.page_id = p.id WHERE p.type = 'conversation' AND p.deleted_at IS NULL ORDER BY p.slug");

test.each([
  ['in the message of the tool result', [[said('Let me look.'), call('query'), result('query', EXCERPT), said(REPLY)]]],
  ['in a later message', [[call('gbrain:search'), result('gbrain:search', EXCERPT)], [said(REPLY)]]],
] as const)('Claude: the reply is withheld %s, and the user\'s words are kept', async (_where, replies) => {
  const r = await sync('claude', claudeBackend({ conversations: [claudeConversation('c-1', ...replies.map((m) => [...m]))] }));
  expect(r).toMatchObject({ status: 'success', fetched: 1 });
  const [page, ...rest] = await pages();
  expect(rest).toEqual([]);
  expect(page!.body).toContain(ASKED);
  expect(page!.body).toContain(LIBRARY_REPLY_WITHHELD);
  expect(JSON.stringify(page)).not.toContain('tents');
  expect(JSON.stringify(page)).not.toContain(TITLE);
});

test('Claude: a conversation that read no library is saved as before, also when a file shows the excerpt format', async () => {
  const conversations = [
    claudeConversation('c-file', [call('view'), result('view', EXCERPT), said(REPLY)]),
    claudeConversation('c-web', [call('web_search'), result('web_search', 'A page about parks'), said(REPLY)]),
  ];
  await sync('claude', claudeBackend({ conversations }));
  const saved = await pages();
  expect(saved.map((p) => p.title)).toEqual([TITLE, TITLE]);
  for (const p of saved) {
    expect(p.body).toContain(REPLY);
    expect(p.body).not.toContain('not supported on your current device');
    expect(p.body).not.toContain('Synthetic report');
  }
});

test('Claude: without the tool results a conversation is not saved on a brain with a library, and is once they are back', async () => {
  const backend: Backend = { conversations: [claudeConversation('c-1', [call('query'), result('query', EXCERPT), said(REPLY)])], ignoresRenderAllTools: true };
  await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  const hidden = await sync('claude', claudeBackend(backend));
  expect(hidden).toMatchObject({ status: 'partial', fetchErrors: 1, fetched: 0 });
  expect(await pages()).toEqual([]);
  expect(Object.keys(JSON.parse((await engine.getConfig(connectorSourceKey('claude', 'default', 'failed'))) ?? '{}'))).toEqual(['c-1']);

  backend.ignoresRenderAllTools = false;
  await sync('claude', claudeBackend(backend), {}, START + 48 * 3_600_000);
  const [page] = await pages();
  expect(page!.body).toContain(LIBRARY_REPLY_WITHHELD);
  expect(page!.body).not.toContain(REPLY);
});

test('Claude: a gbrain read whose result is missing counts as hidden; without a library the conversation is saved', async () => {
  const conversations = [claudeConversation('c-1', [call('query'), said(REPLY)]), claudeConversation('c-2', [call('query'), { ...result('query', ''), content: null }, said(REPLY)])];
  await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  expect(await sync('claude', claudeBackend({ conversations }))).toMatchObject({ fetchErrors: 2 });
  expect(await pages()).toEqual([]);
  await engine.unsetConfig(LIBRARIES_ATTACHED_KEY);
  await sync('claude', claudeBackend({ conversations }), {}, START + 48 * 3_600_000);
  expect((await pages()).map((p) => p.body.includes(REPLY))).toEqual([true, true]);
});

test('ChatGPT: the reply after a library excerpt is withheld', async () => {
  const node = (id: string, parent: string | null, role: string, text: string, i: number, name?: string) =>
    ({ id, parent, children: [], message: { author: { role, ...(name ? { name } : {}) }, create_time: START / 1000 + i, content: { content_type: 'text', parts: [text] } } });
  const detail = { title: TITLE, create_time: START / 1000, conversation_id: 'g-1', current_node: 'c',
    mapping: { a: node('a', null, 'user', ASKED, 0), b: node('b', 'a', 'tool', EXCERPT, 1, 'gbrain.query'), c: node('c', 'b', 'assistant', REPLY, 2) } };
  await sync('chatgpt', async (raw) => {
    const url = new URL(raw);
    if (url.pathname.startsWith('/backend-api/conversation/')) return Response.json(detail);
    const items = url.searchParams.get('is_archived') === 'true' ? [] : [{ id: 'g-1', title: TITLE, create_time: START / 1000, update_time: START / 1000 + 9 }];
    return Response.json({ items, total: items.length, offset: 0, limit: 28 });
  });
  const [page] = await pages();
  expect(page!.body).toContain(ASKED);
  expect(page!.body).toContain(LIBRARY_REPLY_WITHHELD);
  expect(JSON.stringify(page)).not.toContain('tents');
});

test('large tool results are read in more than one file, and every conversation is counted once', async () => {
  const big = 'x'.repeat(Math.ceil(CONNECTOR_SPOOL_BYTES * 0.6));
  const conversations = ['c-1', 'c-2', 'c-3'].map((id) => claudeConversation(id, [call('view'), result('view', big), said(REPLY)]));
  const files: Array<{ path: string; ids: string[] }> = [];
  const runIngest = async (_engine: unknown, opts: { paths: string[] }): Promise<TranscriptsIngestResult> => {
    const ids = (JSON.parse(await Bun.file(opts.paths[0]!).text()) as Array<{ uuid: string }>).map((c) => c.uuid);
    files.push({ path: opts.paths[0]!, ids });
    return { files: [{ sessions: ids.map((sessionId) => ({ sessionId })) }], pages: { imported: ids.length, skipped: 0, errored: 0 }, redactions: 0, partsDeleted: 0, cleanScan: true, driftFiles: 0 } as unknown as TranscriptsIngestResult;
  };
  const r = await sync('claude', claudeBackend({ conversations }), { runIngest });
  expect(files.map((f) => f.ids.length)).toEqual([2, 1]);
  expect(new Set(files.map((f) => f.path)).size).toBe(2);
  expect(r).toMatchObject({ status: 'success', fetched: 3, ingest: { imported: 3 } });
  expect(Object.keys(JSON.parse((await engine.getConfig(connectorSourceKey('claude', 'default', 'synced'))) ?? '{}')).sort()).toEqual(['c-1', 'c-2', 'c-3']);
}, 60_000);
