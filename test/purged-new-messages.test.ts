/**
 * A purged mail thread, channel day or chat stays away when a new message arrives, so that message is not saved. The
 * sync, the conversation archive and doctor say how many messages that were, and how to let the conversation back in,
 * without a name or a word of it. PGLite, and Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { makeContext } from '../src/cli/main.ts';
import { purgedNewMessagesCheck } from '../src/commands/doctor/checks/purged-new-messages.ts';
import { runConnectorSync } from '../src/commands/sync/connector.ts';
import { skipPurgedConnectorPage } from '../src/core/persistence/purged-intent.ts';
import { noteUnsavedMessages, readUnsavedMessages } from '../src/core/persistence/purged-messages.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { unpurgePage } from '../src/core/persistence/page-purge.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { createConnectorFixture, options, settleConnectorWrites, withGoogleAccount } from './helpers/connector-fixture.ts';
import { addThread, fakeGmail, gmailFetch } from './helpers/connector-holds-fixture.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, home, source, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const account = 'owner@example.invalid';
const PRIVATE = /marigold|widget|sender|alice|2026-11-10|session-/i;
const HINT = 'gbrain pages purges list';
const ctx = (engine: BrainEngine, sourceId: string) => ({ engine, sourceId, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } });
const slugs = async (engine: BrainEngine, id: string) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [id])).map(row => row.slug);
const purge = async (engine: BrainEngine, id: string, slug: string) => {
  await submitPageMutation(ctx(engine, id), { operation: 'delete_page', params: { slug, purge: true, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: id }))!.revision } });
  await settleConnectorWrites(engine, id);
};
/** Runs it and returns what it said on stderr with its result. */
async function said<T>(run: () => Promise<T>): Promise<{ result: T; text: string }> {
  const lines: string[] = [];
  const spy = spyOn(process.stderr, 'write').mockImplementation(((text: string) => { lines.push(String(text)); return true; }) as never);
  const log = spyOn(console, 'error').mockImplementation((...parts: unknown[]) => { lines.push(parts.join(' ')); });
  try { return { result: await run(), text: lines.join('\n') }; } finally { spy.mockRestore(); log.mockRestore(); }
}
/** What doctor says about these sources, checked to name nobody. */
async function doctor(engine: BrainEngine, id: string): Promise<{ status: string; message: string }> {
  const { status, message, details } = await purgedNewMessagesCheck(engine, [id]);
  expect(JSON.stringify({ message, details })).not.toMatch(PRIVATE);
  if (status === 'warn') for (const part of [HINT, 'gbrain pages unpurge <slug>']) expect(message).toContain(part);
  return { status, message };
}
const eachBrain = async (config: Record<string, unknown>, run: (engine: BrainEngine, id: string, managed: boolean) => Promise<void>) => {
  for (const engine of engines) for (const managed of [true, false]) {
    const { id } = await source(engine, config);
    if (!managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    try { await run(engine, id, managed); } finally { await disposePersistenceConsumer(engine); }
  }
};

test('a sync says how many new messages of a purged mail thread it left out, once each', async () => withEnv(env, async () => {
  await eachBrain({ kind: 'google', g_account: account, g_services: 'gmail', g_access: 'env', g_token_env: 'CONNECTOR_TEST_TOKEN' }, async (engine, id, managed) => {
    const fx = fakeGmail(account);
    const at = Date.now() - 3 * 86_400_000;
    const thread = '17ff00000000c001';
    addThread(fx, thread, at, 'The widget code is marigold.');
    const fetcher = withGoogleAccount(gmailFetch(fx), account);
    const stub = spyOn(globalThis, 'fetch').mockImplementation(((url: string | URL | Request) => fetcher(String(url instanceof Request ? url.url : url))) as never);
    try {
      const sync = async () => {
        const { result, text } = await said(async () => { const r = await runConnectorSync(engine, { ...options, sourceId: id }, false); await settleConnectorWrites(engine, id).catch(() => {}); return r!; });
        const line = text.split('\n').find(l => l.startsWith('[sync]') && l.includes('not saved'));
        for (const l of text.split('\n')) if (/purge/i.test(l)) expect(l).not.toMatch(PRIVATE);
        return { result, line };
      };
      const arrives = (n: number) => {
        fx.threads.get(thread)!.messages.push({ id: `${thread}000${n}`, ms: at + n * 60_000, body: `Another marigold ${n}.` });
        fx.history = [...fx.history, thread];
        fx.historyResponseId = String(100 + fx.history.length);
      };
      expect((await sync()).result.status).not.toBe('partial');
      const [slug] = await slugs(engine, id);
      expect(slug).toBeDefined();
      await purge(engine, id, slug!);
      expect(await doctor(engine, id)).toMatchObject({ status: 'ok' });

      arrives(1); arrives(2);
      const first = await sync();
      expect(first.result.purged_messages_not_saved).toEqual({ messages: 2, uncounted_conversations: 0 });
      expect(first.line).toContain('2 new message(s) were not saved because you purged their conversation');
      expect(first.line).toContain(HINT);
      expect((await sync()).result.purged_messages_not_saved).toBeUndefined();
      arrives(3);
      expect((await sync()).result.purged_messages_not_saved).toEqual({ messages: 1, uncounted_conversations: 0 });
      expect(await slugs(engine, id)).toEqual([]);
      expect(await doctor(engine, id)).toMatchObject({ status: 'warn', message: expect.stringContaining('3 new message(s) were not saved because you purged their conversation (1 conversation(s))') });
      await engine.executeRaw("UPDATE page_purges SET unsaved_at = now() - interval '31 days' WHERE source_id = $1", [id]);
      expect(await doctor(engine, id)).toMatchObject({ status: 'ok', message: expect.stringContaining('3 new message(s)') });

      await unpurgePage(ctx(engine, id), { slug: slug!, source_id: id });
      if (!managed) rmSync(join(home, id, `${slug}.md`));
      arrives(4);
      expect((await sync()).result.purged_messages_not_saved).toBeUndefined();
      expect(await slugs(engine, id)).toEqual([slug!]);
      expect(await doctor(engine, id)).toMatchObject({ status: 'ok' });
    } finally { stub.mockRestore(); }
  });
}), 240_000);

test('a channel day counts by its number of messages, and a contact counts nothing', async () => withEnv(env, async () => {
  await eachBrain({ kind: 'slack' }, async (engine, id) => {
    const day = (messages: number) => `---\ntype: slack\ntitle: general\nconnector: slack\nslack_team_id: T1\nslack_channel_id: C1\ndate: 2026-11-10\nmessages: ${messages}\n---\n\n${'marigold\n\n'.repeat(messages)}`;
    const person = (name: string) => `---\ntype: person\ntitle: ${name}\ngoogle_contact_id: people/c1\n---\n\n${name}\n`;
    const pages = [['slack/widget/2026-11-10', day(2)], ['people/alice-example', person('Alice Example')]] as const;
    const managed = (await engine.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton = 1'))[0]!.enabled;
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    for (const [slug, content] of pages) await importFromContent(engine, slug, content, { sourceId: id, noEmbed: true });
    if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    for (const [slug] of pages) await purge(engine, id, slug);
    const skip = (slug: string, markdown: string) => said(() => skipPurgedConnectorPage(engine, { tag: 'slack', sourceId: id, slug, markdown }));
    for (const [slug, content] of [[pages[0][0], day(2)], ['people/ann-example', person('Ann Example')]] as const) {
      const { result, text } = await skip(slug, content);
      expect(result).toBe(true);
      expect(text).not.toMatch(PRIVATE);
    }
    expect(await readUnsavedMessages(engine, [id])).toEqual({ messages: 0, conversations: 0, uncounted: 0, days: null });
    for (const n of [5, 5, 4]) expect((await skip(pages[0][0], day(n))).result).toBe(true);
    expect(await readUnsavedMessages(engine, [id])).toEqual({ messages: 3, conversations: 1, uncounted: 0, days: 0 });
  });
}), 240_000);

test('a purge from before the messages were counted: the first change is reported without a number, later ones with it', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id } = await source(engine, { kind: 'google' });
    await engine.executeRaw('INSERT INTO page_purges(source_id, content_hash, slug) VALUES($1, $2, $3)', [id, 'old-hash', 'emails/2026-11-10-widget']);
    const refused = (messages: number) => noteUnsavedMessages(engine, [id], { slug: 'emails/2026-11-10-widget', frontmatter: { thread_id: 't1', message_ids: Array.from({ length: messages }, (_, i) => `m${i}`) } });
    await refused(4);
    expect(await readUnsavedMessages(engine, [id])).toMatchObject({ messages: 0, conversations: 0, uncounted: 1 });
    expect(await doctor(engine, id)).toMatchObject({ status: 'warn', message: expect.stringContaining('1 conversation(s) you purged with an earlier version changed and were not saved') });
    await refused(4);
    expect(await readUnsavedMessages(engine, [id])).toMatchObject({ messages: 0, uncounted: 1 });
    await refused(6);
    expect(await readUnsavedMessages(engine, [id])).toMatchObject({ messages: 2, conversations: 1, uncounted: 0 });
  }
}), 120_000);

test('the conversation archive says how many new messages of a deleted or purged day it left out, and doctor counts those of the purged one', async () => withEnv(env, async () => {
  for (const engine of engines) for (const managed of [true, false]) for (const purged of [true, false]) {
    await source(engine, { kind: 'google' });
    if (!managed) await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const key = `session-${managed}-${purged}`;
    const turns: Turn[] = [['user', '2026-11-10T08:00:00.000Z', 'the widget code is marigold'], ['assistant', '2026-11-10T08:01:00.000Z', 'Marigold it is.']];
    const more: Turn[] = [['user', '2026-11-10T12:00:00.000Z', 'marigold again'], ['assistant', '2026-11-10T12:01:00.000Z', 'Noted.']];
    const archive = (hour: number, all: Turn[], dryRun = false) => runTranscriptArchive(engine, { mode: 'run', dryRun, now: new Date(`2026-11-10T${hour}:00:00Z`), readers: [staticReader('codex', [conversation('codex', key, all)])], makeContext: s => makeContext(engine, { source: s, dry_run: false }) });
    const since = await readUnsavedMessages(engine, ['conversations']);
    const slug = (await archive(10, turns)).days[0]!.slug!;
    await settleConnectorWrites(engine, 'conversations').catch(() => {});
    if (purged) await purge(engine, 'conversations', slug); else await submitPageMutation(ctx(engine, 'conversations'), { operation: 'delete_page', params: { slug, expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'conversations' }))!.revision } });
    const quiet = await archive(11, turns);
    expect(quiet.days).toEqual([expect.objectContaining({ status: 'deleted', messages: 2, unsaved_messages: 0 })]);
    expect(quiet.info.join('\n')).not.toContain('new message(s)');
    for (const dryRun of [true, false, false]) {
      const run = await archive(13, [...turns, ...more], dryRun);
      expect(run.days).toEqual([expect.objectContaining({ status: 'deleted', messages: 4, unsaved_messages: 2 })]);
      expect(run.info.join('\n')).toContain('1 conversation day(s) you deleted were not saved again, and 2 new message(s) on them were not saved; gbrain transcripts archive allow <slug>');
      expect(run.info.join('\n')).not.toMatch(PRIVATE);
      expect((await readUnsavedMessages(engine, ['conversations'])).messages - since.messages).toBe(purged && !dryRun ? 2 : 0);
    }
    if (purged) expect(await doctor(engine, 'conversations')).toMatchObject({ status: 'warn' });
    expect((await archivedPages(engine)).filter(p => p.slug === slug)).toEqual([]);
    await disposePersistenceConsumer(engine);
  }
}), 240_000);

test('importing a purged chat again names no message, and doctor counts those sent after the purge', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id } = await source(engine, { kind: 'google' });
    await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    const dir = mkdtempSync(join(home, 'sessions-'));
    const file = join(dir, 'rollout-2026-11-10T08-00-00-00000000-0000-4000-8000-0000000000c1.jsonl');
    const line = (timestamp: string, role: string, text: string) => JSON.stringify({ timestamp, type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
    const typed = (timestamp: string, message: string) => [line(timestamp, 'user', message), JSON.stringify({ timestamp, type: 'event_msg', payload: { type: 'user_message', message } })];
    const lines = [JSON.stringify({ timestamp: '2026-11-10T08:00:00.000Z', type: 'session_meta', payload: { id: '00000000-0000-4000-8000-0000000000c1', timestamp: '2026-11-10T08:00:00.000Z', cwd: '/work/widget' } }),
      ...typed('2026-11-10T08:00:01.000Z', 'the widget code is marigold'), line('2026-11-10T08:00:02.000Z', 'assistant', 'Marigold it is.')];
    const ingest = () => { writeFileSync(file, lines.join('\n') + '\n'); return said(() => runTranscriptsIngest(engine, { paths: [file], sourceId: id, format: 'codex' })); };
    expect((await ingest()).result).toMatchObject({ sessionsErrored: 0 });
    const [slug] = await slugs(engine, id);
    await purge(engine, id, slug!);
    lines.push(...typed(new Date(Date.now() + 60_000).toISOString(), 'marigold again'));
    for (let i = 0; i < 2; i++) {
      const { result } = await ingest();
      expect(result).toMatchObject({ sessionsErrored: 1 });
      const { code, error } = result.files[0]!.sessions[0]!;
      expect(code).toBe('purged_content');
      expect(error).toContain(HINT);
      expect(error).not.toMatch(PRIVATE);
      expect(await readUnsavedMessages(engine, [id])).toMatchObject({ messages: 1, conversations: 1, uncounted: 0 });
    }
    expect(await doctor(engine, id)).toMatchObject({ status: 'warn', message: expect.stringContaining('1 new message(s)') });
    rmSync(dir, { recursive: true, force: true });
  }
}), 120_000);
