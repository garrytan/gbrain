/**
 * A chat whose page its owner purged stays out of the brain when the chat goes on, gets another title or had its page
 * renamed, and comes back when the owner says so. `transcripts ingest` and a chat connector, managed writes on and off.
 * PGLite, and PostgreSQL when DATABASE_URL is set. Synthetic data only, no network.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { fmtSummary } from '../src/commands/transcripts.ts';
import { commitConnectorCredentialAsync, saveCredential } from '../src/core/connectors/credentials.ts';
import { deletedPageOfChat, purgedPageOfChat } from '../src/core/connectors/purged-item.ts';
import { runConnectorSync } from '../src/core/connectors/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { transcriptPartId } from '../src/core/transcripts/render.ts';
import { chatgptHandler, newFixtureState } from './fixtures/connectors/fixture-server.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';

setDefaultTimeout(120_000);
const SOURCE = 'chats', PRIVATE = 'the private detail';
const T0 = 1_786_000_000;

for (const backend of testBackends()) for (const managed of [false, true]) describe(`a purged chat stays gone [${backend}, managed writes ${managed ? 'on' : 'off'}]`, () => {
  let engine: BrainEngine, close: () => Promise<void>, home: string, n = 0;
  const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-purged-chat-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
    const root = join(home, 'brain');
    mkdirSync(root);
    await inHome(async () => {
      await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [SOURCE, managed ? root : null]);
      if (!managed) return;
      await registerLocalWriter(engine, 'cli');
      await claimWorktree(engine, SOURCE, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    });
  });
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  const context = async () => await makeContext(engine, { source: SOURCE, dry_run: false }) as OperationContext;
  const call = async (name: string, params: Record<string, unknown>, dryRun = false) => operationsByName[name]!.handler({ ...await context(), dryRun }, { source_id: SOURCE, ...params }) as Promise<Record<string, unknown>>;
  const live = async (text: string) => (await engine.executeRaw<{ slug: string; body: string }>(
    'SELECT slug, compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND strpos(compiled_truth, $2) > 0 ORDER BY slug', [SOURCE, text]));
  const slugOf = async (text: string) => (await live(text))[0]!.slug;
  const purge = async (slug: string) => {
    const { expected_revision } = await call('delete_page', { slug, purge: true }, true);
    expect((await call('delete_page', { slug, purge: true, ...(expected_revision ? { expected_revision } : {}) })).status).toBe('purged');
  };

  /** A Claude Code chat on disk; `say` adds a message. */
  function chat() {
    const id = `session-${++n}-example`, path = join(home, `${id}.jsonl`), lines: string[] = [];
    const say = (role: 'user' | 'assistant', text: string) => {
      lines.push(JSON.stringify({ type: role, uuid: `u${lines.length}`, sessionId: id, timestamp: new Date(Date.parse('2026-11-10T08:00:00.000Z') + lines.length * 60_000).toISOString(),
        cwd: '/tmp/example', entrypoint: 'cli', message: { role, content: [{ type: 'text', text }] } }));
      writeFileSync(path, `${lines.join('\n')}\n`);
    };
    return { id, path, say };
  }
  const ingest = (...paths: string[]) => inHome(async () => runTranscriptsIngest(engine, { paths, format: 'claude-code', sourceId: SOURCE, userPatternsPath: '/nonexistent', ...(managed ? { context: await context() } : {}) }));

  test('a chat that goes on after its page was purged stays out until the owner takes the purge back', () => inHome(async () => {
    const purged = chat(), other = chat();
    purged.say('user', `${purged.id}: Alice Example told me ${PRIVATE}`);
    purged.say('assistant', 'Understood.');
    other.say('user', `${other.id}: plan the week`);
    await ingest(purged.path, other.path);
    const slug = await slugOf(purged.id);
    await purge(slug);
    purged.say('user', 'One more question about lunch');
    other.say('assistant', 'Here is the plan.');
    const next = await ingest(purged.path, other.path);
    expect(await live(purged.id)).toEqual([]);
    expect((await live(other.id))[0]!.body).toContain('Here is the plan.');
    expect(next).toMatchObject({ sessionsSkippedPurged: 1, sessionsErrored: 0, sessionsImported: 1, cleanScan: true });
    expect(fmtSummary(next, SOURCE)).toContain(`gbrain pages unpurge ${slug} --source ${SOURCE}`);

    await call('unpurge_page', { slug });
    expect(await ingest(purged.path)).toMatchObject({ sessionsImported: 1, sessionsErrored: 0 });
    const [back] = await live(purged.id);
    expect(back!.slug).toBe(slug);
    for (const text of [PRIVATE, 'One more question about lunch']) expect(back!.body).toContain(text);
  }));

  test('a purge keeps out only the chat it was made for, not one of another program with the same id', () => inHome(async () => {
    const purged = chat(), part = (harness: 'claude-code' | 'codex') => transcriptPartId({ harness, sessionId: purged.id }, 1);
    purged.say('user', `${purged.id}: ${PRIVATE}`);
    await ingest(purged.path);
    const slug = await slugOf(purged.id);
    await purge(slug);
    expect(await purgedPageOfChat(engine, SOURCE, part('claude-code'))).toBe(slug);
    expect(await purgedPageOfChat(engine, SOURCE, part('codex'))).toBeNull();
    expect(await purgedPageOfChat(engine, 'default', part('claude-code'))).toBeNull();
    // A purge made before chats were marked is known by its page's name.
    await engine.executeRaw("DELETE FROM page_purges WHERE source_id=$1 AND slug=$2 AND content_hash LIKE 'item:claude-code-%'", [SOURCE, slug]);
    expect(await purgedPageOfChat(engine, SOURCE, part('claude-code'))).toBe(slug);
    expect(await purgedPageOfChat(engine, SOURCE, part('codex'))).toBeNull();
  }));

  test('a long chat whose second page was purged leaves that page out and the others as they are', () => inHome(async () => {
    await engine.setConfig('pages.max_bytes', '50000');
    try {
      const long = chat();
      for (let i = 0; i < 4; i++) long.say('user', `${long.id} message ${i}: ${i === 1 ? PRIVATE : 'nothing special'}${' sample'.repeat(4500)}`);
      await ingest(long.path);
      const before = await live(long.id);
      const second = before.find(page => page.slug.endsWith('-p2'))!;
      expect(before.length).toBeGreaterThan(2);
      await purge(second.slug);
      long.say('user', `${long.id} message 5`);
      expect(await ingest(long.path)).toMatchObject({ sessionsSkippedPurged: 1, sessionsErrored: 0 });
      expect(await live(long.id)).toEqual(before.filter(page => page !== second));
      await call('unpurge_page', { slug: second.slug });
      await ingest(long.path);
      expect((await live(long.id)).map(page => page.slug)).toEqual(before.map(page => page.slug));
      expect(await live(`${long.id} message 5`)).toHaveLength(1);
    } finally { await engine.unsetConfig('pages.max_bytes'); }
  }));

  test('a chat that is back in the brain goes on growing, whatever was purged before', () => inHome(async () => {
    const back = chat();
    back.say('user', `${back.id}: first`);
    await ingest(back.path);
    const slug = await slugOf(back.id);
    await engine.executeRaw("INSERT INTO page_purges(source_id,content_hash,slug) VALUES($1,$2,$3)", [SOURCE, `earlier-${back.id}`, slug]);
    back.say('user', 'second');
    expect(await ingest(back.path)).toMatchObject({ sessionsImported: 1 });
    expect((await live(back.id))[0]!.body).toContain('second');
  }));

  if (!managed) test('a chat whose page was renamed before the purge stays out too', () => inHome(async () => {
    const renamed = chat();
    renamed.say('user', `${renamed.id}: ${PRIVATE}`);
    await ingest(renamed.path);
    const slug = `notes/renamed-${n}`;
    await engine.updateSlug(await slugOf(renamed.id), slug, { sourceId: SOURCE });
    await purge(slug);
    renamed.say('user', 'One more question');
    expect(await ingest(renamed.path)).toMatchObject({ sessionsSkippedPurged: 1, sessionsErrored: 0 });
    expect(await live(renamed.id)).toEqual([]);
    await call('unpurge_page', { slug });
    await ingest(renamed.path);
    expect(await live(renamed.id)).toHaveLength(1);
  }));

  test('a connected chat that goes on under a new title stays out, and unpurge with --full brings it back', () => inHome(async () => {
    const conversation = { id: `c-${++n}`, title: 'Lunch plans', createTime: T0 - 100, updateTime: T0, turns: [{ role: 'user' as const, text: `c-${n}x: ${PRIVATE}` }, { role: 'assistant' as const, text: 'Understood.' }] };
    const state = newFixtureState([conversation]), handler = chatgptHandler(state);
    let days = 1;
    const sync = async (full = false) => {
      saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
      return runConnectorSync(engine, { provider: 'chatgpt', sourceId: SOURCE, full, ...(managed ? { context: await context() } : {}),
        deps: { fetchImpl: async (url, init) => handler(new Request(url, init as RequestInit)), now: () => (T0 + ++days * 86_400) * 1000, sleep: () => Promise.resolve() } });
    };
    expect((await sync()).ingest?.imported).toBe(1);
    const slug = await slugOf(`c-${n}x`);
    await purge(slug);
    conversation.title = 'Weekend plans';
    conversation.updateTime = T0 + 1000;
    conversation.turns.push({ role: 'user', text: 'One more question about lunch' }, { role: 'assistant', text: 'Noon works.' });
    const next = await sync();
    expect(await live(`c-${n}x`)).toEqual([]);
    expect(next).toMatchObject({ status: 'nothing_new', unresolved: 0, ingest: { purged: 1, errored: 0 } });
    await call('unpurge_page', { slug });
    await sync(true);
    expect((await live(`c-${n}x`))[0]!.body).toContain('Noon works.');
  }));

  for (const cleaned of [false, true]) test(`the first sync of another sign-in leaves out a deleted chat${cleaned ? ', also after the nightly cleanup' : ''}, and --full brings it back`, () => inHome(async () => {
    const made = ['one', 'two'].map(name => ({ id: `d-${++n}`, title: `Chat ${name}`, createTime: T0 - 100, updateTime: T0, turns: [{ role: 'user' as const, text: `d-${n}x: ${name}` }, { role: 'assistant' as const, text: 'Understood.' }] }));
    const handler = chatgptHandler(newFixtureState(made));
    const sync = async (account?: string, full = false) => {
      await commitConnectorCredentialAsync({ provider: 'chatgpt', ...(account ? { account } : {}), strategy: 'browser-session', cookie: 'sessionKey=fixture', savedAt: new Date(0).toISOString() });
      return runConnectorSync(engine, { provider: 'chatgpt', ...(account ? { account } : {}), sourceId: SOURCE, full, ...(managed ? { context: await context() } : {}),
        deps: { fetchImpl: async (url, init) => handler(new Request(url, init as RequestInit)), now: () => (T0 + 86_400) * 1000, sleep: () => Promise.resolve() } });
    };
    const [gone, kept] = made.map(chat => `${chat.id}x`) as [string, string], account = `later-${n}`;
    await sync(`first-${n}`);
    if (cleaned && !managed) await engine.updateSlug(await slugOf(gone), `notes/renamed-${n}`, { sourceId: SOURCE });
    const slug = await slugOf(gone);
    await call('delete_page', { slug, expected_revision: (await call('get_page', { slug })).revision });
    const parts = { deleted: transcriptPartId({ harness: 'chatgpt', sessionId: made[0]!.id }, 1), other: transcriptPartId({ harness: 'claude-export', sessionId: made[0]!.id }, 1) };
    if (cleaned) {
      await purgeDeletedPagesCoordinated(engine, 0);
      expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND slug=$2', [SOURCE, slug])).toEqual([]);
    }
    expect([await deletedPageOfChat(engine, SOURCE, parts.deleted), await deletedPageOfChat(engine, SOURCE, parts.other), await deletedPageOfChat(engine, 'default', parts.deleted)]).toEqual([true, false, false]);
    expect(await sync(account)).toMatchObject({ unresolved: 0, ingest: { deleted: 1, errored: 0 } });
    expect(await live(gone)).toEqual([]);
    expect(await live(kept)).toHaveLength(1);
    await sync(account, true);
    expect(await live(gone)).toHaveLength(1);
  }));
});
