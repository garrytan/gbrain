/**
 * A live sync reads what the assistant's tools returned, so a reply that follows text from an attached library is
 * withheld as it is in an account export.
 *
 * 1. Protects: `connectors sync claude` and `chatgpt` keep the tool results a conversation carries; the reply after a
 *    library excerpt and the title are left out, the user's own words are kept; a file tool that returns text in the
 *    excerpt format changes nothing; a response whose tool steps are missing or in an unknown form is a failed fetch
 *    on a brain with a library, and the sync and doctor say why.
 * 2. Fails when: the provider asks for or passes on less than the whole tool blocks.
 * 3. Real client and import against a made-up backend that hides tool blocks unless they are asked for, on PGLite.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { runConnectorSync } from '../../src/core/connectors/sync.ts';
import { CONNECTOR_SPOOL_BYTES, spoolDir, writeSpool } from '../../src/core/connectors/spool.ts';
import { saveCredential } from '../../src/core/connectors/credentials.ts';
import { connectorSourceKey } from '../../src/core/connectors/config-keys.ts';
import { TOOL_RESULTS_MISSING } from '../../src/core/connectors/failed-ledger.ts';
import { connectorsHealthCheck } from '../../src/commands/doctor/checks/connectors.ts';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../../src/core/libraries/session-mark.ts';
import { insertLibraryRow, LIBRARIES_ATTACHED_KEY } from '../../src/core/engine-sql/libraries.ts';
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

const sync = (provider: 'claude' | 'chatgpt', fetchImpl: (url: string) => Promise<Response>, deps: Record<string, unknown> = {}, nowMs = START + 3_600_000, opts: { full?: boolean } = {}) =>
  runConnectorSync(engine, { provider, sourceId: 'default', ...opts, deps: { fetchImpl, now: () => nowMs, sleep: () => Promise.resolve(), ...deps } });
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
  expect(JSON.parse((await engine.getConfig(connectorSourceKey('claude', 'default', 'failed'))) ?? '{}')).toMatchObject({ 'c-1': { attempts: 1, code: TOOL_RESULTS_MISSING } });
  const why = '1 came without the results of their tool steps, so gbrain could not check them for text from a reference library and saved none of them';
  expect(hidden.hint).toContain(`1 conversation(s) not archived yet; sync retries them automatically`);
  expect(hidden.hint).toContain(why);
  expect(await connectorsHealthCheck(engine)).toMatchObject({ status: 'warn', message: expect.stringContaining(why) });

  backend.ignoresRenderAllTools = false;
  await sync('claude', claudeBackend(backend), {}, START + 48 * 3_600_000);
  const [page] = await pages();
  expect(page!.body).toContain(LIBRARY_REPLY_WITHHELD);
  expect(page!.body).not.toContain(REPLY);
  expect((await connectorsHealthCheck(engine)).message).not.toContain('tool steps');
});

test('Claude: messages sent out of order are read oldest first, and a result may stand in the next message of either side', async () => {
  const late = claudeConversation('c-late', [call('query'), result('query', EXCERPT)], [said(REPLY)]);
  late.chat_messages.reverse();
  const close = claudeConversation('c-close', [said(REPLY)], [call('query'), result('query', EXCERPT)]);
  close.chat_messages[1]!.created_at = '2026-11-20T10:02:00.001997Z';
  close.chat_messages[2]!.created_at = '2026-11-20T10:02:00.001002Z';
  const split = claudeConversation('c-split', [call('query')], [result('query', EXCERPT)], [said(REPLY)]);
  split.chat_messages[2]!.sender = 'human';
  await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  expect(await sync('claude', claudeBackend({ conversations: [late, close, split] }))).toMatchObject({ status: 'success', fetched: 3 });
  const saved = await pages();
  expect(saved).toHaveLength(3);
  for (const page of saved) {
    expect(page.body).toContain(ASKED);
    expect(page.body).toContain(LIBRARY_REPLY_WITHHELD);
    expect(JSON.stringify(page)).not.toContain('tents');
  }
});

test('Claude: a full sync that fails for a saved conversation is made good by the next normal sync', async () => {
  const backend: Backend = { conversations: [claudeConversation('c-1', [call('query'), result('query', 'No match'), said(REPLY)])] };
  await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  await sync('claude', claudeBackend(backend));
  backend.ignoresRenderAllTools = true;
  expect(await sync('claude', claudeBackend(backend), {}, START + 7_200_000, { full: true })).toMatchObject({ unresolved: 1 });
  expect((await pages())[0]!.body).toContain(REPLY);
  backend.ignoresRenderAllTools = false;
  expect(await sync('claude', claudeBackend(backend), {}, START + 10_800_000)).toMatchObject({ fetched: 1, unresolved: 0 });
});

test('Claude: a failure an earlier release left beside a saved copy is tried again', async () => {
  const conversations = [claudeConversation('c-1', [said(REPLY)])];
  await sync('claude', claudeBackend({ conversations }));
  await engine.setConfig(connectorSourceKey('claude', 'default', 'failed'), JSON.stringify({ 'c-1': { attempts: 1, updatedAt: at(9), orgId: 'org-1' } }));
  expect(await sync('claude', claudeBackend({ conversations: [{ ...conversations[0]!, chat_messages: [] }, claudeConversation('c-2', [said('Hello.')])] }), {}, START + 7_200_000)).toMatchObject({ fetched: 2, unresolved: 1 });
  expect(await sync('claude', claudeBackend({ conversations }), {}, START + 10_800_000)).toMatchObject({ fetched: 1, unresolved: 0 });
});

test('Claude: a library setting that cannot be read counts as a library, and the conversation stays unresolved when it comes back empty', async () => {
  const whole = claudeConversation('c-1', [call('query'), said(REPLY)]);
  const getConfig = engine.getConfig.bind(engine);
  engine.getConfig = async (key) => { if (key === LIBRARIES_ATTACHED_KEY) throw new Error('no answer'); return getConfig(key); };
  try {
    expect(await sync('claude', claudeBackend({ conversations: [whole] }))).toMatchObject({ fetchErrors: 1, unresolved: 1 });
  } finally {
    engine.getConfig = getConfig;
  }
  expect(await sync('claude', claudeBackend({ conversations: [{ ...whole, chat_messages: [] }, claudeConversation('c-2', [said('Hello.')])] }), {}, START + 7_200_000)).toMatchObject({ status: 'partial', fetched: 2, unresolved: 1 });
  expect(await pages()).toHaveLength(1);
});

test('Claude: tool steps in a form gbrain does not know are never saved on a brain with a library', async () => {
  const step = result('query', EXCERPT);
  const forms: Record<string, unknown> = {
    'a new block type': [{ type: 'mcp_step', tool: 'query', output: EXCERPT }, said(REPLY)],
    'a gbrain read as another kind of call': [{ ...call('query'), type: 'mcp_tool_use' }, said(REPLY)],
    'a new block type with nothing in it': [{ type: 'tool_step_ref', ref: 'r-1' }, said(REPLY)],
    'a block that is not an object': [null, said(REPLY)],
    'a call without a name': [{ type: 'tool_use', id: 't1', tool: 'query' }, step, said(REPLY)],
    'a result that names no tool': [{ type: 'tool_result', content: [said(EXCERPT)] }, said(REPLY)],
    'a result that points somewhere else': [call('query'), { ...step, content: [{ type: 'content_ref', ref: 'r-1' }] }, said(REPLY)],
    'a result that is an object': [call('query'), { ...step, content: { ref: 'r-1' } }, said(REPLY)],
    'a text item without text': [call('query'), { ...step, content: [{ type: 'text', ref: 'r-1' }] }, said(REPLY)],
    'a differently worded notice': [said('```\nThis block is not supported in this view\n```'), said(REPLY)],
    'a notice in place of the result text': [call('query'), result('query', NOTICE), said(REPLY)],
    'a notice in another kind of result': [call('query'), { ...step, content: [{ type: 'knowledge', text: 'This block is not supported on your current device yet.' }] }, said(REPLY)],
    'only a picture as the result': [call('query'), { ...step, content: [{ type: 'image' }] }, said(REPLY)],
    'numbers as ids, and no name on the result': [{ ...call('query'), id: 42 }, { ...step, tool_use_id: 42, name: undefined }, said(REPLY)],
    'a result named for another tool than its call': [call('web_search'), step, said(REPLY)],
    'a shell command that reads gbrain, without an id': [{ ...call('bash'), id: null, input: { command: 'gbrain query parks | head' } }, { ...result('bash', 'tents'), tool_use_id: null }, said(REPLY)],
    'an empty result': [call('query'), { ...step, content: [] }, said(REPLY)],
    'a result with no text in it': [call('query'), result('query', ' '), said(REPLY)],
    'two calls and one result': [{ ...call('query'), id: null }, { ...call('query'), id: null }, { ...result('query', 'No match'), tool_use_id: null }, said(REPLY)],
    'a result for a call that is not there': [{ ...step, name: undefined, tool_use_id: 't9' }, said(REPLY)],
    'a shell command that reads gbrain, without its result': [{ ...call('bash'), input: { command: 'gbrain query parks' } }, said(REPLY)],
  };
  const conversations = Object.values(forms).map((content, i) => claudeConversation(`c-${i}`, content as Block[]));
  const flat = claudeConversation('c-flat', []);
  Object.assign(flat.chat_messages[1]!, { content: undefined, text: REPLY });
  const emptied = claudeConversation('c-emptied', []);
  Object.assign(emptied.chat_messages[1]!, { text: REPLY });
  const mixed = ([[EXCERPT, []], [ASKED, []], [ASKED, [said(EXCERPT)]], ['', [said(EXCERPT)]]] as const).map(([text, words], i) => {
    const conv = claudeConversation(`c-mixed-${i}`, [call('query')], [step, ...words], [said(REPLY)]);
    Object.assign(conv.chat_messages[2]!, { sender: 'human', text });
    return conv;
  });
  const silent = claudeConversation('c-silent', []);
  const thought = claudeConversation('c-thought', [{ type: 'thinking', thinking: 'Parks.' }, said(REPLY)]);
  Object.assign(thought.chat_messages[1]!, { text: `${NOTICE}\n\n${REPLY}` });
  const tool = claudeConversation('c-tool', [step], [said(REPLY)]);
  tool.chat_messages[1]!.sender = 'tool';
  const rendered = claudeConversation('c-rendered', [said(REPLY)]);
  Object.assign(rendered.chat_messages[1]!, { text: `${NOTICE}\n\n${REPLY}` });
  const undated = claudeConversation('c-undated', [call('query'), step], [said(REPLY)]);
  undated.chat_messages[2]!.created_at = '';
  const all = [...conversations, ...mixed, flat, emptied, silent, thought, tool, rendered, undated];
  await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  const backend = async (raw: string) => {
    const id = /chat_conversations\/([^/?]+)/.exec(raw)?.[1];
    return id ? Response.json(all.find((c) => c.uuid === id)) : claudeBackend({ conversations: all })(raw);
  };
  const r = await sync('claude', backend);
  expect(r).toMatchObject({ status: 'partial', fetched: 0, fetchErrors: all.length, unresolved: all.length });
  expect(await pages()).toEqual([]);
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

test('Claude: an attached library counts also when the setting that records it was cleared', async () => {
  await insertLibraryRow(engine, {
    libraryId: 'lib-1', librarySlug: 'sf-call-1906', title: 'Example library', backend: 'local', endpoint: null, region: null, bucket: null,
    prefix: '', localPath: null, credentialRef: null, adapterId: 'newspaper-ocr', manifestPath: null, metadataJson: {},
  });
  await engine.unsetConfig(LIBRARIES_ATTACHED_KEY);
  const conversations = [claudeConversation('c-1', [call('query'), said(REPLY)])];
  expect(await sync('claude', claudeBackend({ conversations }))).toMatchObject({ fetched: 0, fetchErrors: 1, unresolved: 1 });
  expect(await pages()).toEqual([]);
});

test('Claude: a conversation that failed and comes back empty stays unresolved until its messages are back', async () => {
  const whole = claudeConversation('c-1', [call('query'), result('query', 'No match'), said(REPLY)]);
  const other = claudeConversation('c-2', [said('Hello.')]);
  const backend: Backend = { conversations: [whole], ignoresRenderAllTools: true };
  await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  await sync('claude', claudeBackend(backend));
  Object.assign(backend, { conversations: [{ ...whole, chat_messages: [] }, other], ignoresRenderAllTools: false });
  expect(await sync('claude', claudeBackend(backend), {}, START + 7_200_000)).toMatchObject({ status: 'partial', unresolved: 1, hint: expect.stringContaining('1 came without the results') });
  backend.conversations = [whole, other];
  expect(await sync('claude', claudeBackend(backend), {}, START + 10_800_000)).toMatchObject({ fetched: 1, unresolved: 0 });
  expect((await pages()).filter((p) => p.body.includes(REPLY))).toHaveLength(1);
});

test('spool files an interrupted sync left behind are removed by the next one, and nothing else is', async () => {
  const dead = Bun.spawnSync(['true']).pid;
  const dir = spoolDir('claude');
  const stamp = '2026-11-19T10-00-00-000Z';
  const own = writeSpool('claude', [], `${stamp}-b9`);
  const kept = [`${stamp}-b0.p${process.ppid}.json`, `${stamp}-b1.p${process.ppid}.json.tmp`, `${stamp}-b2.json.tmp-${process.ppid}`, `${stamp}-b3.json`, 'copy.json.bak', 'notes.json', '2026-11-20T10-00Z-b1.json', `${stamp}-b1.json.tmp`];
  const left = [`${stamp}-b4.p${dead}.json`, `${stamp}-b5.p${dead}.json.tmp`, `${stamp}-b6.json.tmp-${dead}`, `${stamp}-b7-2.json`, `${stamp}-b8.p${process.pid}.json`];
  for (const name of [...kept, ...left]) writeFileSync(join(dir, name), '[]');
  for (const name of [`${stamp}-b7-2.json`, ...kept.slice(4)]) utimesSync(join(dir, name), new Date(0), new Date(0));
  expect(await sync('claude', claudeBackend({ conversations: [] }))).toMatchObject({ status: 'nothing_new' });
  expect(readdirSync(dir).sort()).toEqual([...kept, basename(own)].sort());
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
  const big = '\u4e00'.repeat(Math.ceil(CONNECTOR_SPOOL_BYTES * 0.4 / 3)); // three bytes a character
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
