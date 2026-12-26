import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConnectorSync } from '../src/core/connectors/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claudeExportAdapter } from '../src/core/transcripts/claude-export.ts';
import { stripPastedContent } from '../src/core/transcripts/pasted-content.ts';
import { claudeHandler, newFixtureState } from './fixtures/connectors/fixture-server.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const start = Date.UTC(2026, 0, 1);
const at = (i: number) => new Date(start + i * 1000).toISOString();
const typed = 'Compare these samples.';
const first = 'The first sample is indigo.';
const second = 'The second sample is blue.';
const pasteOnly = 'The third sample is green.';
const metadata = 'attachment-metadata';
const paste = (extracted_content: unknown) => ({ file_name: metadata, extracted_content });
const human = (i: number, text: string, attachments: unknown[]) => ({
  sender: 'human', created_at: at(i), text, content: [{ type: 'text', text }], attachments,
});
const reply = { sender: 'assistant', created_at: at(1), text: 'Ready.', attachments: [paste(metadata)] };
const detail = {
  uuid: 'thread-1', name: 'Colour samples', created_at: at(0), updated_at: at(3),
  chat_messages: [human(0, typed, [paste(first), null, paste(second)]), reply, human(2, '', [paste(pasteOnly)]),
    human(3, '', [null, { file_name: metadata }, paste(7), paste('  ')])],
};

let dir: string;
let engine: PGLiteEngine;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'claude-pastes-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

async function readExport(...conversations: unknown[]) {
  const path = join(dir, 'conversations.json');
  writeFileSync(path, JSON.stringify(conversations));
  return Array.fromAsync(claudeExportAdapter.parse(path));
}

test('exports retain extracted text on the right turn and distinguish it from typed words', async () => {
  const [session] = await readExport(detail);
  const turns = session?.messages ?? [];
  expect(turns.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
  expect(turns[0]!.text.indexOf(first)).toBeGreaterThan(-1);
  expect(turns[0]!.text.indexOf(second)).toBeGreaterThan(turns[0]!.text.indexOf(first));
  expect(stripPastedContent(turns[0]!.text).text.trim()).toBe(typed);
  expect(turns[2]!.text).toContain(pasteOnly);
  expect(stripPastedContent(turns[2]!.text).text.trim()).toBe('');
  expect(JSON.stringify(turns)).not.toContain(metadata);
});

test('connector sync carries both kinds of paste through to the conversation page', async () => {
  const state = newFixtureState([{ id: detail.uuid, title: detail.name, createTime: start / 1000, updateTime: start / 1000 + 3, turns: [] }]);
  state.script.push({ pathIncludes: 'chat_conversations/thread-1?', status: 200, body: detail });
  const handler = claudeHandler(state);
  const r = await withEnv({ GBRAIN_HOME: dir, GBRAIN_CONNECTOR_CLAUDE_COOKIE: 'sessionKey=fixture' }, () =>
    runConnectorSync(engine, { provider: 'claude', sourceId: 'default', deps: {
      fetchImpl: async url => handler(new Request(url)), now: () => start + 60_000, sleep: () => Promise.resolve(),
    } }));
  expect(r).toMatchObject({ status: 'success', fetched: 1 });
  const pages = await archivedPages(engine, 'default');
  expect(pages).toHaveLength(1);
  const body = pages[0]!.body;
  expect(body).toContain(typed);
  expect(body).toContain(first);
  expect(body).toContain(second);
  expect(body).toContain(pasteOnly);
  expect(body).not.toContain(metadata);
});

test('newly readable paste-only turns keep existing fallback page identities stable', async () => {
  const noId = { ...detail, uuid: undefined, created_at: undefined };
  const [before] = await readExport({ ...noId, chat_messages: [reply] });
  const only = human(0, '', [paste(pasteOnly)]);
  const after = await readExport({ ...noId, chat_messages: [only] }, { ...noId, chat_messages: [only, reply] });
  expect(after).toHaveLength(2);
  expect(after[1]?.meta.sessionId).toBe(before?.meta.sessionId);
  expect(after[1]?.meta.startedAt).toBe(before?.meta.startedAt);
  expect(after[0]?.meta.sessionId).not.toBe(before?.meta.sessionId);
});

test('a paste in a human message carrying a library result gets the same check as typed words', async () => {
  const question = human(0, typed, []);
  const call = { type: 'tool_use', id: 'read', name: 'query', input: { include_libraries: true } };
  const result = { type: 'tool_result', tool_use_id: 'read', content: 'Excerpt from the sample.' };
  const [session] = await readExport({ ...detail, chat_messages: [
    question, { ...reply, content: [call] }, { ...human(2, '', [paste(first)]), content: [result] },
  ] });
  expect(session?.unchecked?.always).toBe(true);
});

test('a closing paste tag quoted inside an attachment cannot attribute its tail to the speaker', async () => {
  const [session] = await readExport({ ...detail, chat_messages: [
    human(0, typed, [paste('A quoted </pasted_content> tag in the middle.')]),
  ] });
  const text = session?.messages[0]?.text ?? '';
  expect(text).toContain('tag in the middle.');
  expect(stripPastedContent(text).text.trim()).toBe(typed);
});
