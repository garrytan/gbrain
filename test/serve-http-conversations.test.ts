/**
 * The web admin's import of ChatGPT and Claude history: preview, sample, whole import, stop, the owner's answer about
 * unsure conversations, the daily switch, and a run that a restart cut off. Real routes, engine and importer; the
 * services are fixtures. PGLite, and PostgreSQL when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import cookieParser from 'cookie-parser';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConnectorSyncCmd } from '../src/commands/connectors/sync.ts';
import { createRequireAdmin } from '../src/commands/serve-http-admin-api.ts';
import { createAdminLimiters } from '../src/commands/serve-http-admin-limits.ts';
import { mountAdminConnections } from '../src/commands/serve-http-connections.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { chooseSourceOfSignIn } from '../src/core/connectors/config-keys.ts';
import { commitConnectorCredentialAsync, deleteCredential, deleteCredentialAsync, saveCredential } from '../src/core/connectors/credentials.ts';
import { connectorSyncLockId, readRun, startRun, syncWhatIsDue } from '../src/core/connectors/recorded-run.ts';
import { tryAcquireDbLock } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeConnectorSyncHandler } from '../src/core/minions/handlers/connector-sync.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { chatgptHandler, newFixtureState, type FixtureConversation, type FixtureState } from './fixtures/connectors/fixture-server.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { PERPLEXITY_BASE_URL } from '../src/core/connectors/providers/perplexity.ts';
import { perplexityHandler, perplexityState } from './fixtures/connectors/perplexity.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { envForFile, withEnv } from './helpers/with-env.ts';

setDefaultTimeout(60_000);
const home = mkdtempSync(join(tmpdir(), 'gbrain-conversations-'));
envForFile({ GBRAIN_HOME: home, GBRAIN_CONNECTOR_CHATGPT_COOKIE: undefined, GBRAIN_CONNECTOR_CHATGPT_TOKEN: undefined, GBRAIN_CONNECTOR_CLAUDE_COOKIE: undefined, GBRAIN_CONNECTOR_CLAUDE_TOKEN: undefined });
afterAll(() => rmSync(home, { recursive: true, force: true }));

const T0 = Date.parse('2026-04-12T09:30:00Z') / 1000, COOKIE = '__Secure-next-auth.session-token=made-up-cookie-value';
const PATH = '/admin/api/v1/conversations';
interface Run { id: string; kind: string; state: string; step: string | null; listed: number; fetched: number; saved: number; to_fetch: number | null; counts: Record<string, number> | null; finished_at: string | null; message: string | null }
interface Service { provider: string; name: string; sign_in: string; saved_key_encrypted: boolean; daily: { on: boolean; last_sync_at: string | null }; undecided: Array<Record<string, unknown>>; undecided_count: number; not_saved_count: number; run: Run | null }

for (const backend of testBackends()) describe(`conversation imports in the web admin [${backend}]`, () => {
  let engine: BrainEngine, close: () => Promise<void>, server: Server, base: string, state: FixtureState, gate: Promise<void> | null = null, n = 0;
  const databaseUrl = process.env.DATABASE_URL, perplexity = perplexityState();
  const fetchImpl = async (url: string, init?: unknown) => {
    const request = new Request(url, init as RequestInit);
    if (gate && /\/conversation\//.test(url)) await gate;
    return url.startsWith(PERPLEXITY_BASE_URL) ? perplexityHandler(perplexity)(request) : chatgptHandler(state)(request);
  };
  const deps = { fetchImpl: fetchImpl as never, sleep: () => Promise.resolve() };
  const session = 'a'.repeat(64), cookie = `gbrain_admin=${session}`;

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(databaseUrl!));
    else { engine = await connectTemplateBrain(join(home, `database-${backend}`)); close = () => engine.disconnect(); }
    const app = express();
    app.use(cookieParser());
    await new Promise<void>(resolve => { server = app.listen(0, '127.0.0.1', () => resolve()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const limits = createAdminLimiters();
    mountAdminConnections(app, { engine, issuerUrl: new URL(base), requireAdmin: createRequireAdmin(new Map([[session, Date.now() + 3_600_000]])), adminLimits: { ...limits, connections: Object.assign(((_req, _res, next) => next()) as express.RequestHandler, { resetKey: () => {}, getKey: () => undefined }) }, usageGbrainHome: home },
      { env: {}, log: () => {}, conversations: deps });
  });
  afterAll(async () => { await new Promise<void>(resolve => server.close(() => resolve())); await close(); });
  beforeEach(async () => {
    gate = null;
    state = newFixtureState();
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: COOKIE, savedAt: new Date(Date.now() - 1_000).toISOString() });
    for (const key of ['source.default.run', 'source.default.stop_run', 'source.default.synced', 'source.default.failed', 'source.default.watermark_iso', 'source.default.last_sync_at', 'source.default.daily_tried_at', 'auth_error_at', 'auto_sync']) await engine.unsetConfig(`connectors.chatgpt.${key}`);
  });

  const chat = (title = 'Garden plan'): FixtureConversation => {
    const mark = `${backend}chat${++n}`;
    return { id: randomUUID(), title: `${title} ${mark}`, createTime: T0 + n * 86_400, updateTime: T0 + n * 86_400 + 90, turns: [
      { role: 'user', text: `${mark}: how do I plan a garden with raised beds?` },
      { role: 'assistant', text: `Start with the sun, ${mark}. Measure where it falls, then draw three beds.` },
    ] };
  };
  const mark = (c: FixtureConversation) => c.title.split(' ').at(-1)!;
  const copies = async (c: FixtureConversation) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE deleted_at IS NULL AND strpos(compiled_truth, $1) > 0', [mark(c)])).map(p => p.slug);
  const get = async () => {
    const res = await fetch(base + PATH, { headers: { Cookie: cookie } }), text = await res.text();
    expect(res.status).toBe(200);
    expect(text).not.toContain('made-up-cookie-value');
    return JSON.parse(text) as { csrf_token: string; services: Service[] };
  };
  const chatgpt = async () => (await get()).services.find(s => s.provider === 'chatgpt')!;
  const post = async (path: string, body: unknown, headers: Record<string, string> = { Origin: base }) => {
    const res = await fetch(`${base}${PATH}/${path}`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> & { run: Run } };
  };
  const until = async (what: (s: Service) => boolean): Promise<Service> => {
    for (let i = 0; i < 400; i++) { const s = await chatgpt(); if (what(s)) return s; await Bun.sleep(50); }
    throw new Error(`never: ${JSON.stringify(await chatgpt())}`);
  };
  const run = async (kind: string): Promise<Service> => {
    const started = await post('chatgpt/run', { kind });
    expect(started).toMatchObject({ status: 200, body: { run: { kind, state: 'running', step: 'listing', counts: null, finished_at: null } } });
    return until(s => s.run!.id === started.body.run.id && s.run!.state !== 'running');
  };

  test('only the signed-in owner, with a token for changes', async () => {
    expect((await fetch(base + PATH)).status).toBe(401);
    for (const path of ['run', 'stop', 'decide', 'daily']) {
      expect((await fetch(`${base}${PATH}/chatgpt/${path}`, { method: 'POST' })).status).toBe(401);
      expect((await post(`chatgpt/${path}`, {}, {})).status).toBe(403);
      expect((await post(`chatgpt/${path}`, {}, { Origin: 'https://attacker.example' })).status).toBe(403);
    }
    const { csrf_token } = await get();
    expect(await post('chatgpt/daily', { on: true }, { 'X-GBrain-CSRF': csrf_token })).toMatchObject({ status: 200, body: { daily: { on: true } } });
    const capabilities = await (await fetch(`${base}/admin/api/v1/capabilities`, { headers: { Cookie: cookie } })).json() as { features: Record<string, boolean> };
    expect(capabilities.features.conversation_imports).toBe(true);
  });

  test('preview saves nothing, the sample saves five, and the import goes on from there', async () => {
    state.conversations = Array.from({ length: 7 }, () => chat());
    expect(await chatgpt()).toMatchObject({ name: 'ChatGPT', sign_in: 'saved', run: null, undecided: [], undecided_count: 0, not_saved_count: 0, daily: { on: false, last_sync_at: null } });
    const preview = await run('preview');
    expect(preview.run).toMatchObject({ state: 'done', step: null, listed: 7, fetched: 0, saved: 0, counts: { new: 7, already_there: 0, continued: 0, unsure: 0 } });
    expect(state.hits.detail ?? 0).toBe(0);
    expect(await copies(state.conversations[0]!)).toEqual([]);

    expect((await run('sample')).run).toMatchObject({ state: 'done', fetched: 5, saved: 5, to_fetch: 5, counts: { new: 5, already_there: 0, continued: 0, unsure: 0 }, message: null });
    const all = await run('all');
    expect(all.run).toMatchObject({ state: 'done', fetched: 2, saved: 2, counts: { new: 2, already_there: 5, continued: 0, unsure: 0 } });
    expect(all.daily.last_sync_at).not.toBeNull();
    for (const c of state.conversations) expect((await copies(c)).length).toBe(1);

    const first = state.conversations[0]!;
    first.updateTime += 30 * 86_400;
    first.turns.push({ role: 'user', text: `And tomatoes, ${mark(first)}?` });
    expect((await run('all')).run).toMatchObject({ saved: 1, counts: { new: 0, continued: 1, unsure: 0 } });
    expect((await copies(first)).length).toBe(1);
  });

  test('unsure conversations wait for the owner, and his answer counts', async () => {
    const same = chat(), both = chat(), later = chat();
    state.conversations = [same, both, later];
    for (const c of state.conversations) await importFromContent(engine, `old/${new Date(c.createTime * 1000).toISOString().slice(0, 10)}-${mark(c)}`, `---\ntype: note\ntitle: ${c.title}\n---\n\nA summary of ${mark(c)}.\n`, { sourceId: 'default', noEmbed: true });
    expect((await run('preview')).run!.counts).toEqual({ new: 0, already_there: 0, continued: 0, unsure: 3 });
    const all = await run('all');
    expect(all).toMatchObject({ undecided_count: 3, not_saved_count: 0, run: { state: 'done', saved: 0, counts: { new: 0, already_there: 0, continued: 0, unsure: 3 } } });
    expect(all.undecided).toContainEqual({ id: same.id, title: same.title, old_page: expect.stringContaining(mark(same)), old_source: 'default', reason: 'maybe_same' });

    expect((await post('chatgpt/decide', { same: [same.id], as_new: [same.id] })).status).toBe(400);
    expect((await post('chatgpt/decide', { same: 'all' })).status).toBe(400);
    const decided = await post('chatgpt/decide', { same: [same.id], as_new: [both.id, 'never-seen'] });
    expect(decided).toMatchObject({ status: 200, body: { undecided_count: 1, not_saved_count: 0, undecided: [{ id: later.id }] } });
    expect((await run('all')).run).toMatchObject({ state: 'done', saved: 1, counts: { new: 1, unsure: 1 } });
    expect([(await copies(same)).length, (await copies(both)).length, (await copies(later)).length]).toEqual([1, 2, 1]);
  });

  test('one run at a time; stopping keeps what is saved, and the next import goes on', async () => {
    state.conversations = Array.from({ length: 3 }, () => chat());
    let open = () => {};
    gate = new Promise(resolve => { open = resolve; });
    const started = await post('chatgpt/run', { kind: 'all' });
    expect(started.status).toBe(200);
    const busy = await until(s => s.run!.listed === 3);
    expect(busy.run).toMatchObject({ state: 'running', counts: null, finished_at: null });
    expect(busy.run).not.toHaveProperty('beat_at');
    expect(await post('chatgpt/run', { kind: 'preview' })).toMatchObject({ status: 409, body: { code: 'CONVERSATIONS_BUSY', detail: expect.stringContaining('ChatGPT') } });
    expect((await post('chatgpt/decide', { same: [] })).status).toBe(409);
    expect((await post('chatgpt/stop', {})).status).toBe(200);
    await Bun.sleep(2_500);
    open();
    gate = null;
    const stopped = await until(s => s.run!.state !== 'running');
    expect(stopped.run).toMatchObject({ state: 'stopped', message: expect.stringContaining('Stopped') });
    expect(stopped.not_saved_count).toBe(0);
    expect((await run('all')).run).toMatchObject({ state: 'done' });
    for (const c of state.conversations) expect((await copies(c)).length).toBe(1);
  });

  test('Perplexity goes the same way, and a block names the way through the browser', async () => {
    const turns = [{ question: 'Which roof plants feed bees?', answer: 'Lavender and thyme.[1]', sources: [{ name: 'Roofs', url: 'https://example.com/roofs' }] }];
    perplexity.threads = [{ id: randomUUID(), title: `Roof plants ${backend}`, createTime: T0, updateTime: T0 + 60, turns }];
    await withEnv({ GBRAIN_CONNECTOR_PERPLEXITY_COOKIE: 'made-up-cookie-value' }, async () => {
      const now = async () => (await get()).services.find(s => s.provider === 'perplexity')!;
      const through = async (kind: string) => {
        const { body } = await post('perplexity/run', { kind });
        for (let i = 0; i < 400; i++) { const s = await now(); if (s.run!.id === body.run.id && s.run!.state !== 'running') return s; await Bun.sleep(50); }
        throw new Error(`never: ${JSON.stringify(await now())}`);
      };
      expect((await through('preview')).run).toMatchObject({ state: 'done', counts: { new: 1, already_there: 0, continued: 0, unsure: 0 } });
      expect((await through('all')).run).toMatchObject({ state: 'done', saved: 1 });
      perplexity.refuse = () => new Response('<html>Just a moment...</html>', { status: 403, headers: { 'content-type': 'text/html' } });
      expect(await through('all')).toMatchObject({ run: { state: 'failed', message: expect.stringContaining('your own browser') } });
      perplexity.refuse = undefined;
      perplexity.signedOut = true;
      expect(await through('all')).toMatchObject({ run: { message: 'Perplexity no longer accepts the saved sign-in. Connect it again.' } });
    });
    expect(await engine.executeRaw("SELECT 1 FROM pages WHERE strpos(compiled_truth, 'https://example.com/roofs') > 0")).toHaveLength(1);
  });

  test('Stop says so when a sync it does not reach goes on', async () => {
    const lock = (await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 5))!;
    try {
      for (const [path, body] of [['run', { kind: 'all' }], ['stop', {}], ['decide', { same: [] }]] as const)
        expect(await post(`chatgpt/${path}`, body)).toMatchObject({ status: 409, body: { code: 'CONVERSATIONS_BUSY', detail: expect.stringContaining('where it was started'), fix: expect.stringContaining('where it was started') } });
    } finally { await lock.release(); }
    expect((await post('chatgpt/stop', {})).status).toBe(200);
  });

  test('a sign-in the service refuses is named, and a new one clears it', async () => {
    state.conversations = [chat()];
    state.script = [{ pathIncludes: '/api/auth/session', status: 401, body: {} }, { pathIncludes: '/backend-api/', status: 401, body: {} }];
    for (const kind of ['preview', 'all']) expect(await run(kind)).toMatchObject({ sign_in: 'expired', run: { state: 'failed', counts: null, message: 'ChatGPT no longer accepts the saved sign-in. Connect it again.' } });
    state.script = [{ pathIncludes: '/', status: 403, contentType: 'text/html', body: '<html>Just a moment...</html>' }];
    expect(await run('preview')).toMatchObject({ sign_in: 'blocked', run: { state: 'failed', message: expect.stringContaining('export') } });
    state.script = [];
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: COOKIE, savedAt: new Date(Date.now() + 1_000).toISOString() });
    expect(await chatgpt()).toMatchObject({ sign_in: 'saved' });
    expect((await run('all')).run).toMatchObject({ state: 'done', saved: 1 });
    await deleteCredential('chatgpt');
    expect(await chatgpt()).toMatchObject({ sign_in: 'none' });
    expect(await post('chatgpt/run', { kind: 'all' })).toMatchObject({ status: 404, body: { detail: expect.stringContaining('Connect it first') } });
  });

  test('messages an old page lacks count as continued, on a page of their own', async () => {
    const c = chat(), body = (turns: FixtureConversation['turns']) => turns.map(t => `**${t.role === 'user' ? 'You' : 'ChatGPT'}:** ${t.text}`).join('\n\n');
    await importFromContent(engine, `old/${mark(c)}`, `---\ntype: note\ntitle: ${c.title}\nurl: https://chatgpt.com/c/${c.id}\n---\n\n${body(c.turns)}\n`, { sourceId: 'default', noEmbed: true });
    state.conversations = [{ ...c, updateTime: c.updateTime + 600, turns: [...c.turns, { role: 'user', text: 'And what about tomatoes next to them?' }, { role: 'assistant', text: 'Put them on the south side.' }] }];
    expect((await run('all')).run).toMatchObject({ state: 'done', saved: 1, counts: { new: 0, already_there: 0, continued: 1, unsure: 0 } });
    const before = await engine.getPage(`old/${mark(c)}`, { sourceId: 'default' });
    expect(before!.compiled_truth).not.toContain('tomatoes');
    expect((await run('all')).run).toMatchObject({ state: 'done', saved: 0, counts: { new: 0, already_there: 1, continued: 0, unsure: 0 } });
  });

  test('the command named for conversations of an archived source is complete', async () => {
    const c = chat();
    await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('closed', 'closed', '{}'::jsonb) ON CONFLICT (id) DO NOTHING");
    await importFromContent(engine, `old/${mark(c)}`, `---\ntype: note\ntitle: ${c.title}\nurl: https://chatgpt.com/c/${c.id}\n---\n\n${c.turns.map(t => `**${t.role === 'user' ? 'You' : 'ChatGPT'}:** ${t.text}`).join('\n\n')}\n`, { sourceId: 'closed', noEmbed: true });
    state.conversations = [c];
    expect((await run('all')).run).toMatchObject({ saved: 0, counts: { already_there: 1 }, message: null });
    await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'closed'");
    expect((await run('all')).run!.message).toEndWith('To save them again, with everything else: gbrain connectors sync chatgpt --full --source default');
  });

  test('sign-ins that do not open are not taken for missing ones', async () => {
    state.conversations = [chat()];
    await commitConnectorCredentialAsync({ provider: 'chatgpt', account: 'work', strategy: 'browser-session', cookie: COOKIE, savedAt: new Date().toISOString() });
    await deleteCredential('chatgpt');
    const vault = join(home, '.gbrain', 'credentials.json'), saved = readFileSync(vault, 'utf8');
    try {
      writeFileSync(vault, '{"key_id":"unknown');
      expect(await chatgpt()).toMatchObject({ sign_in: 'locked' });
      expect(await post('chatgpt/run', { kind: 'all' })).toMatchObject({ body: { code: 'VAULT_KEY_UNAVAILABLE' } });
    } finally { writeFileSync(vault, saved); }
    expect(await chatgpt()).toMatchObject({ sign_in: 'none' });
  });

  test('the daily sync takes a sign-in with a name of its own once its source is named, and keeps its record apart', async () => {
    const work = chat();
    state.conversations = [work];
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('apart', 'apart') ON CONFLICT DO NOTHING");
    await deleteCredential('chatgpt');
    await commitConnectorCredentialAsync({ provider: 'chatgpt', account: 'work', strategy: 'browser-session', cookie: COOKIE, savedAt: new Date().toISOString() });
    await post('chatgpt/daily', { on: true });
    const due = () => syncWhatIsDue(engine, { deps });
    expect(await due()).toEqual([]);
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'apart');
    expect(await due()).toEqual(['chatgpt:work']);
    expect(await due()).toEqual([]);
    expect(await readRun(engine, 'chatgpt:work', 'apart')).toMatchObject({ kind: 'daily', state: 'done', saved: 1 });
    expect(await chatgpt()).toMatchObject({ run: null });
    expect(await engine.executeRaw('SELECT source_id FROM pages WHERE strpos(compiled_truth, $1) > 0', [mark(work)])).toEqual([{ source_id: 'apart' }]);
    await deleteCredentialAsync('chatgpt', { account: 'work' });
  });

  test('a service that asks for a break leaves the import to be continued', async () => {
    state.conversations = Array.from({ length: 3 }, () => chat());
    state.script = [{ pathIncludes: '/conversation/', status: 429, body: {}, headers: { 'retry-after': '3600' } }];
    expect((await run('all')).run).toMatchObject({ state: 'more', message: expect.stringContaining('slow down') });
    state.script = [];
    expect((await run('all')).run).toMatchObject({ state: 'done', saved: 3 });
  });

  test('a run that a restart cut off says so, and can be started again', async () => {
    state.conversations = [chat()];
    await engine.setConfig('connectors.chatgpt.source.default.run', JSON.stringify({ id: 'old', kind: 'all', state: 'running', step: 'fetching', listed: 9, fetched: 4, saved: 3, to_fetch: 9, counts: null, started_at: '2026-04-12T09:00:00.000Z', finished_at: null, message: null, sign_in_problem: null, beat_at: '2026-04-12T09:10:00.000Z' }));
    expect((await chatgpt()).run).toMatchObject({ id: 'old', state: 'interrupted', step: null, saved: 3, finished_at: '2026-04-12T09:10:00.000Z', message: expect.stringContaining('restarted') });
    expect((await run('all')).run).toMatchObject({ state: 'done', saved: 1 });
  });

  test('what is wrong with a request is said', async () => {
    expect((await post('chatgpt/run', { kind: 'everything' })).status).toBe(400);
    expect((await post('chatgpt/daily', { on: 'yes' })).status).toBe(400);
    expect((await post('fireflies/run', { kind: 'all' })).status).toBe(404);
  });

  test('the daily sync runs only where it is on, once a day, and leaves a failed service alone for a while', async () => {
    state.conversations = [chat()];
    const due = (hours = 0) => syncWhatIsDue(engine, { deps, nowMs: Date.now() + hours * 3_600_000 });
    expect(await due()).toEqual([]);
    await post('chatgpt/daily', { on: true });
    expect(await due()).toEqual(['chatgpt']);
    expect(await chatgpt()).toMatchObject({ daily: { on: true }, run: { kind: 'daily', state: 'done', saved: 1 } });
    expect(await due(12)).toEqual([]);
    state.script = [{ pathIncludes: '/', status: 403, contentType: 'text/html', body: '<html>Just a moment...</html>' }];
    expect(await due(25)).toEqual(['chatgpt']);
    expect(await chatgpt()).toMatchObject({ sign_in: 'blocked', run: { kind: 'daily', state: 'failed' } });
    await engine.unsetConfig('connectors.chatgpt.source.default.last_sync_at');
    expect(await due(1)).toEqual([]);
    expect(await due(7)).toEqual(['chatgpt']);
  });

  test('a scheduled job leaves the same record, and its failure still reaches the queue', async () => {
    state.conversations = [chat()];
    await engine.setConfig('connectors.chatgpt.auto_sync', 'true');
    const job = (d = deps) => makeConnectorSyncHandler(engine, d)({ data: { provider: 'chatgpt', sourceId: 'default' }, signal: new AbortController().signal, updateProgress: async () => {} } as unknown as MinionJobContext);
    expect(await job()).toMatchObject({ status: 'success', saved: 1 });
    expect((await chatgpt()).run).toMatchObject({ kind: 'daily', state: 'done', counts: { new: 1 } });
    state.conversations.push(chat());
    await expect(job({ ...deps, runIngest: (async () => { throw new Error('disk full'); }) as never } as never)).rejects.toThrow('disk full');
    expect((await chatgpt()).run).toMatchObject({ kind: 'daily', state: 'failed', message: expect.not.stringContaining('disk full') });
  });

  test('a running import keeps its lock fresh and gives it back', async () => {
    state.conversations = [chat()];
    const started = await startRun(engine, { provider: 'chatgpt', sourceId: 'default', kind: 'all', deps });
    expect(await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 1)).toBeNull();
    expect((await started!.finished).run.state).toBe('done');
    const lock = await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 1);
    expect(lock).not.toBeNull();
    await lock!.release();
    expect((await readRun(engine, 'chatgpt', 'default'))!.state).toBe('done');
  });

  test('a run that lost its lock saves nothing more and leaves the other run\'s progress and record alone', async () => {
    state.conversations = [chat(), chat()];
    let open = () => {};
    gate = new Promise(resolve => { open = resolve; });
    const started = await startRun(engine, { provider: 'chatgpt', sourceId: 'default', kind: 'all', deps, beatMs: 10, renewMs: 0 });
    await until(s => s.run!.listed === 2);
    await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id=$1', [connectorSyncLockId('chatgpt')]);
    const lock = await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 1);
    expect(lock).not.toBeNull();
    await Bun.sleep(300);
    const theirs = { 'source.default.run': JSON.stringify({ ...started!.run, id: 'theirs', beat_at: new Date().toISOString() }), 'source.default.synced': '{"theirs":"2026-04-12T09:30:00.000Z"}' };
    for (const [key, value] of Object.entries(theirs)) await engine.setConfig(`connectors.chatgpt.${key}`, value);
    open();
    expect((await started!.finished).run).toMatchObject({ state: 'interrupted' });
    for (const [key, value] of Object.entries(theirs)) expect(await engine.getConfig(`connectors.chatgpt.${key}`)).toBe(value);
    for (const key of ['last_sync_at', 'watermark_iso', 'failed']) expect(await engine.getConfig(`connectors.chatgpt.source.default.${key}`)).toBeNull();
    for (const c of state.conversations) expect(await copies(c)).toEqual([]);
    await lock!.release();
  });

  test('a run that could not renew its lock in time saves nothing more', async () => {
    state.conversations = [chat()];
    let open = () => {};
    gate = new Promise(resolve => { open = resolve; });
    const started = await startRun(engine, { provider: 'chatgpt', sourceId: 'default', kind: 'all', deps, beatMs: 10, renewMs: 60_000, lockMs: 1_500 });
    await until(s => s.run!.listed === 1);
    await Bun.sleep(1_600);
    open();
    expect((await started!.finished).run).toMatchObject({ state: 'interrupted' });
    expect(await copies(state.conversations[0]!)).toEqual([]);
  });

  test('a service that stops answering ends the run, and Stop reaches a renewal of the sign-in', async () => {
    state.conversations = [chat()];
    const silent = (path: RegExp) => (url: string, init?: { signal?: AbortSignal }) => path.test(url)
      ? new Promise<Response>((_, reject) => { init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)); }) : fetchImpl(url, init);
    const ended = await startRun(engine, { provider: 'chatgpt', sourceId: 'default', kind: 'all', deps: { ...deps, fetchImpl: silent(/\/conversation\//) as never, requestTimeoutMs: 50 } });
    expect((await ended!.finished).run).toMatchObject({ state: 'done', saved: 0, message: expect.stringContaining("couldn't be saved yet") });
    state.script = [{ pathIncludes: '/backend-api/conversations', status: 401, contentType: 'application/json', body: '{}' }];
    const renewing = await startRun(engine, { provider: 'chatgpt', sourceId: 'default', kind: 'all', deps: { ...deps, fetchImpl: silent(/auth\/session/) as never }, beatMs: 10 });
    await Bun.sleep(200);
    expect((await post('chatgpt/stop', {})).status).toBe(200);
    expect((await renewing!.finished).run).toMatchObject({ state: 'stopped' });
  });

  test('a conversation of which only a part was saved does not count as saved', async () => {
    const half = chat(), whole = chat();
    state.conversations = [half, whole];
    const runIngest: typeof runTranscriptsIngest = async (...args) => {
      const r = await runTranscriptsIngest(...args);
      for (const session of r.files.flatMap(f => f.sessions)) if (session.sessionId === half.id) Object.assign(session, { statuses: ['imported', 'error'], error: 'the second part' });
      return r;
    };
    const started = await startRun(engine, { provider: 'chatgpt', sourceId: 'default', kind: 'all', deps: { ...deps, runIngest } });
    expect((await started!.finished).run).toMatchObject({ saved: 1, counts: { new: 1 }, message: expect.stringContaining("1 conversation couldn't be saved yet") });
  });

  test('a preview does not make the daily sync ask a service again that just refused', async () => {
    state.conversations = [chat()];
    await engine.setConfig('connectors.chatgpt.auto_sync', 'true');
    state.script = [{ pathIncludes: '/', status: 403, contentType: 'text/html', body: '<html>Just a moment...</html>' }];
    expect(await syncWhatIsDue(engine, { deps })).toEqual(['chatgpt']);
    expect((await run('preview')).run).toMatchObject({ kind: 'preview' });
    expect(await syncWhatIsDue(engine, { deps })).toEqual([]);
    expect(await syncWhatIsDue(engine, { deps, nowMs: Date.now() + 7 * 3_600_000 })).toEqual(['chatgpt']);
  });

  test('gbrain connectors sync waits its turn while an import of that sign-in runs', async () => {
    _resetCliExitVerdictForTests();
    const lock = await tryAcquireDbLock(engine, connectorSyncLockId('chatgpt'), 1), said: string[] = [], real = console.error;
    console.error = (...line: unknown[]) => { said.push(line.join(' ')); };
    try { await runConnectorSyncCmd(engine, ['chatgpt']); } finally { console.error = real; await lock!.release(); }
    expect(said.join('\n')).toContain('Nothing was synced: another sync of chatgpt is running.');
    expect(currentExitCode()).toBe(1);
    expect(await engine.getConfig('connectors.chatgpt.source.default.last_sync_at')).toBeNull();
    _resetCliExitVerdictForTests();
    process.exitCode = 0;
  });
});
