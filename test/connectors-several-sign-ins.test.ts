/**
 * Several sign-ins of one chat service (`--account`): each reads its own conversations, keeps its own progress and
 * its own error, and one that always fails doesn't keep the others from syncing. Made-up keys; no network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maybeDispatchConnectorSyncs } from '../src/commands/autopilot-fanout.ts';
import { splitFlagEquals } from '../src/cli/flag-equals.ts';
import { runConnectorAuth, runConnectorLogout } from '../src/commands/connectors/auth.ts';
import { verifyAndSaveApiToken } from '../src/commands/connectors/auth-token.ts';
import { runConnectorStatus } from '../src/commands/connectors/status.ts';
import { runConnectorSyncCmd } from '../src/commands/connectors/sync.ts';
import { registerBuiltinHandlers } from '../src/commands/jobs.ts';
import { connectorsHealthCheck } from '../src/commands/doctor/checks/connectors.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { _resetCliExitVerdictForTests } from '../src/core/cli-force-exit.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { authErrorAtKey, autoSyncKey, chooseSourceOfSignIn, chosenSource, readConnectorState, sourceOfSignIn } from '../src/core/connectors/config-keys.ts';
import { commitConnectorCredentialAsync, listConnectorAccounts, resolveApiToken } from '../src/core/connectors/credentials.ts';
import { getConnectorProvider } from '../src/core/connectors/registry.ts';
import { CHATGPT_BASE_URL } from '../src/core/connectors/providers/chatgpt.ts';
import { removeSpool, writeSpool } from '../src/core/connectors/spool.ts';
import { runConnectorSync } from '../src/core/connectors/sync.ts';
import { meetingsSourceConfig } from '../src/core/meetings/source-add.ts';
import { ACCOUNT_NEEDS_NEWER_GBRAIN, parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { makeConnectorSyncHandler } from '../src/core/minions/handlers/connector-sync.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { connectorsOperations } from '../src/core/ops/connectors.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { chatgptHandler, newFixtureState, startFixture, type FixtureState } from './fixtures/connectors/fixture-server.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const T0 = 1_786_000_000;
const realFetch = globalThis.fetch;
let engine: PGLiteEngine;
let home: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => {
  _resetCliExitVerdictForTests();
  await resetPgliteState(engine);
  await engine.setConfig('version', String(LATEST_VERSION));
  home = mkdtempSync(join(tmpdir(), 'gbrain-sign-ins-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_CONNECTOR_CHATGPT_COOKIE: undefined, GBRAIN_CONNECTOR_CHATGPT_TOKEN: undefined,
  GBRAIN_CONNECTOR_CLAUDE_COOKIE: undefined, GBRAIN_CONNECTOR_CLAUDE_TOKEN: undefined, GBRAIN_CONNECTOR_FIREFLIES_TOKEN: undefined }, run);
const save = (account: string | undefined, accessToken: string, provider: 'chatgpt' | 'claude' = 'chatgpt') => commitConnectorCredentialAsync({ provider, ...(account ? { account } : {}),
  strategy: 'browser-session', accessToken, savedAt: new Date(0).toISOString() });
const talk = (id: string, minute: number): FixtureState => newFixtureState([{ id, title: id, createTime: T0 + minute * 60, updateTime: T0 + minute * 60, turns: [{ role: 'user', text: `asked ${id}` }, { role: 'assistant', text: `answered ${id}` }] }]);
const captured = async (run: () => Promise<unknown>): Promise<string> => {
  const lines: string[] = [], log = spyOn(console, 'log').mockImplementation((...parts) => { lines.push(parts.join(' ')); });
  try { await run(); } finally { log.mockRestore(); }
  return lines.join('\n');
};
const talks = async () => (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE slug LIKE 'conversations/%' ORDER BY slug")).map(page => page.slug);

/** A ChatGPT that answers each token with that person's own conversations, and any other with 401. */
async function withChatgpt<T>(people: Record<string, FixtureState>, run: (deps: { fetchImpl: typeof fetch; sleep: () => Promise<void>; now: () => number }) => Promise<T>): Promise<T> {
  const handlers = new Map(Object.entries(people).map(([token, state]) => [`Bearer ${token}`, chatgptHandler(state)]));
  const server = startFixture(req => handlers.get(req.headers.get('authorization') ?? '')?.(req) ?? new Response('{}', { status: 401, headers: { 'content-type': 'application/json' } }));
  try {
    return await run({ now: () => (T0 + 100_000) * 1000, sleep: () => Promise.resolve(),
      fetchImpl: ((url: string, init?: RequestInit) => url.startsWith(CHATGPT_BASE_URL) ? realFetch(server.baseUrl + url.slice(CHATGPT_BASE_URL.length), init) : Promise.reject(new Error('unrouted'))) as typeof fetch });
  } finally { server.stop(); }
}

describe('two ChatGPT sign-ins', () => {
  test('the steps for a new cookie name the sign-in that needs it', () => inHome(() => withChatgpt({ 'fake-home': talk('home-talk', 1) }, async deps => {
    await save(undefined, 'fake-home');
    await save('work', 'expired');
    for (const account of ['work', 'missing']) {
      expect(await runConnectorSync(engine, { provider: 'chatgpt', account, deps })).toMatchObject({ status: 'auth_required', hint: expect.stringContaining(`gbrain connectors auth chatgpt --account ${account} --cookie -`) });
    }
    expect(getConnectorProvider('claude')!.sessionInstructions('work')).toContain('gbrain connectors auth claude --account work --cookie -');
    expect(getConnectorProvider('claude')!.sessionInstructions()).toContain('gbrain connectors auth claude --cookie -');
  })));

  test('each syncs its own conversations and keeps its own progress', () => inHome(() => withChatgpt({ 'fake-home': talk('home-talk', 500), 'fake-work': talk('work-talk', 5) }, async deps => {
    await save(undefined, 'fake-home');
    await save('work', 'fake-work');
    const first = await runConnectorSync(engine, { provider: 'chatgpt', deps });
    expect(first).toMatchObject({ status: 'success', fetched: 1 });
    expect(first.account).toBeUndefined();
    expect(await readConnectorState(engine, 'chatgpt:work', 'default', 'watermark_iso')).toBeNull();
    // Its conversation is older than the first one's progress: with shared progress it would be left out as seen.
    expect(await runConnectorSync(engine, { provider: 'chatgpt', account: 'Work', deps })).toMatchObject({ status: 'success', fetched: 1, account: 'work' });
    expect(await talks()).toEqual([expect.stringContaining('home'), expect.stringContaining('work')]);
    const progress = await Promise.all((['chatgpt', 'chatgpt:work'] as const).map(ref => readConnectorState(engine, ref, 'default', 'watermark_iso')));
    expect(progress[0]! > progress[1]!).toBe(true);
    expect(await runConnectorSync(engine, { provider: 'chatgpt', account: 'work', deps })).toMatchObject({ fetched: 0 });
  })));

  test('a rejected one is marked alone, and every message names it', () => inHome(() => withChatgpt({ 'fake-home': talk('home-talk', 1) }, async deps => {
    await save(undefined, 'fake-home');
    await save('work', 'fake-expired');
    expect(await runConnectorSync(engine, { provider: 'chatgpt', account: 'work', deps })).toMatchObject({ status: 'auth_required', account: 'work' });
    expect(await runConnectorSync(engine, { provider: 'chatgpt', deps })).toMatchObject({ status: 'success' });
    expect(await engine.getConfig(authErrorAtKey('chatgpt:work'))).toBeTruthy();
    expect(await engine.getConfig(authErrorAtKey('chatgpt')) || null).toBeNull();

    const { providers } = JSON.parse(await captured(() => runConnectorStatus(engine, ['chatgpt', '--json'])));
    expect(providers.map((row: Record<string, unknown>) => [row.account, row.credential_present, row.auth_error_at !== null, row.last_sync_at !== null])).toEqual([['default', true, false, true], ['work', true, true, false]]);
    const text = await captured(() => runConnectorStatus(engine, ['chatgpt']));
    expect(text).toContain('chatgpt:work  [');
    expect(text).toContain('gbrain connectors auth chatgpt --account work');
    const check = await connectorsHealthCheck(engine);
    expect(check.message).toContain('chatgpt:work: re-auth needed — run `gbrain connectors auth chatgpt --account work`');
    expect(check.message).not.toContain('chatgpt: re-auth');
  })));

  test('logging one out leaves the other', () => inHome(async () => {
    await save(undefined, 'fake-home');
    await save('work', 'fake-work');
    expect(await captured(() => runConnectorLogout(['chatgpt', '--account', 'work']))).toBe('Removed chatgpt:work credential.');
    expect(listConnectorAccounts('chatgpt').map(saved => saved.account)).toEqual(['default']);
  }));

  test('two names in one command, or a name written with =, change no sign-in', () => inHome(async () => {
    await save(undefined, 'fake-home');
    await save('work', 'fake-work');
    const twice = ['chatgpt', '--account', 'work', '--account', 'default'];
    await expect(runConnectorLogout(twice)).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(runConnectorAuth(engine, [...twice, '--token', 'fake-new'])).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(runConnectorSyncCmd(engine, twice)).rejects.toMatchObject({ code: 'invalid_params' });
    for (const sub of ['logout', 'auth', 'sync', 'status']) expect(await splitFlagEquals('connectors', [sub, 'chatgpt', '--account=work'])).toMatchObject({ refusal: { code: 'invalid_params' } });
    expect(listConnectorAccounts('chatgpt').map(saved => saved.account).sort()).toEqual(['default', 'work']);
  }));

  test('two syncs of one service in the same millisecond keep their own conversations', () => inHome(async () => {
    const paths = ['a', 'b'].map(id => writeSpool('chatgpt', [{ id }], '2026-12-31T00-00-00-000Z-b0'));
    try { expect(paths.map(path => JSON.parse(readFileSync(path, 'utf8'))[0].id)).toEqual(['a', 'b']); } finally { paths.forEach(removeSpool); }
  }));

  test('a name of its own is enough: status and --all need no default sign-in', () => inHome(async () => {
    await save('work', 'fake-work');
    const { providers } = JSON.parse(await captured(() => runConnectorStatus(engine, ['chatgpt', '--json'])));
    expect(providers.map((row: Record<string, unknown>) => row.account)).toEqual(['work']);
    const errors = spyOn(console, 'error').mockImplementation(() => {});
    try {
      await runConnectorSyncCmd(engine, ['--all']);
      expect(errors.mock.calls.flat().join('\n')).toContain('Skipped chatgpt: connectors.chatgpt.auto_sync is off');
    } finally { errors.mockRestore(); }
  }));

  test('--account needs a usable name, and not with --all', () => inHome(async () => {
    for (const args of [['chatgpt', '--account'], ['chatgpt', '--account', '--json'], ['chatgpt', '--account', 'a b'], ['--all', '--account', 'work']]) await expect(runConnectorSyncCmd(engine, args)).rejects.toMatchObject({ code: 'invalid_params' });
  }));
});

describe('the source of a sign-in with a name', () => {
  const printed = async (run: () => Promise<unknown>): Promise<string> => {
    const lines: string[] = [], spies = (['log', 'error'] as const).map(name => spyOn(console, name).mockImplementation((...parts) => { lines.push(parts.join(' ')); }));
    try { await run(); } finally { spies.forEach(spy => spy.mockRestore()); }
    return lines.join('\n');
  };
  const pages = async () => (await engine.executeRaw<{ at: string }>("SELECT source_id || ' ' || title AS at FROM pages WHERE slug LIKE 'conversations/%' AND deleted_at IS NULL ORDER BY 1")).map(page => page.at);
  const addSource = (id: string) => engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [id]);

  const tick = (slot: string) => maybeDispatchConnectorSyncs(engine, new MinionQueue(engine), { slot, timeoutMs: 1000, jsonMode: true, emit: () => {} });

  test('is the one its owner named, and every later sync keeps to it', () => inHome(() => withChatgpt({ 'fake-home': talk('home-talk', 1), 'fake-work': talk('work-talk', 2) }, async deps => {
    await addSource('apart');
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    await save(undefined, 'fake-work');
    await save('home', 'fake-home');
    const sync = async (...args: string[]) => {
      const network = spyOn(globalThis, 'fetch').mockImplementation(deps.fetchImpl);
      try { return await printed(() => runConnectorSyncCmd(engine, args)); } finally { network.mockRestore(); }
    };
    const left = "chatgpt:home: its source isn't chosen yet. Name it once, and every later sync uses it: gbrain connectors sync chatgpt --account home --source <id>";
    expect(await sync('--all')).toContain(`Skipped ${left}`);
    expect((await tick('1')).dispatched).toEqual([]);
    expect(await pages()).toEqual(['default work-talk']);
    expect((await connectorsHealthCheck(engine)).message).toContain('chatgpt:home: auto_sync leaves it out');

    // Neither a preview nor a source that isn't there chooses one.
    await sync('chatgpt', '--account', 'home', '--source', 'apart', '--dry-run');
    await sync('chatgpt', '--account', 'home', '--source', 'missing');
    expect(await sourceOfSignIn(engine, 'chatgpt:home')).toBeNull();

    await sync('chatgpt', '--account', 'home', '--source', 'apart', '--limit', '1');
    expect(await sourceOfSignIn(engine, 'chatgpt:home')).toBe('apart');
    expect(await sync('chatgpt', '--account', 'home', '--full')).toContain('chatgpt');
    const network = spyOn(globalThis, 'fetch').mockImplementation(deps.fetchImpl);
    try {
      const run = connectorsOperations.find(op => op.name === 'connector_sync')!.handler({ engine, remote: false, sourceId: 'default', dryRun: false } as never, { provider: 'chatgpt', account: ' Home', full: true });
      expect(await run).toMatchObject({ account: 'home', fetched: 1 });
    } finally { network.mockRestore(); }
    expect(await sync('--all')).not.toContain('Skipped');
    expect(await sync('--all', '--source', 'default')).toContain('Skipped chatgpt:home: its conversations go to the source apart, not to default.');
    expect(await pages()).toEqual(['apart home-talk', 'default work-talk']);
    expect((await connectorsHealthCheck(engine)).message).not.toContain('leaves it out');
    const status = JSON.parse(await captured(() => runConnectorStatus(engine, ['chatgpt', '--json'])));
    expect(status.providers.map((row: Record<string, unknown>) => [row.account, row.last_sync_at !== null])).toEqual([['default', true], ['home', true]]);

    await engine.executeRaw("UPDATE config SET value='2026-01-01T00:00:00.000Z' WHERE key LIKE 'connectors.%last_sync_at'");
    expect((await tick('2')).dispatched.sort()).toEqual(['chatgpt', 'chatgpt:home']);
    const jobs = await engine.executeRaw<{ data: Record<string, unknown> }>("SELECT data FROM minion_jobs WHERE name LIKE 'connector-sync%' ORDER BY id");
    expect(jobs.map(job => [job.data.account ?? 'default', job.data.sourceId]).sort()).toEqual([['default', 'default'], ['home', 'apart']]);
  })), 60_000);

  test('chosen after a scheduled sync was queued is the one that sync uses, and without one it does nothing', () => inHome(() => withChatgpt({ 'fake-home': talk('home-talk', 1) }, async deps => {
    await addSource('apart');
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    await save('home', 'fake-home');
    const job = { id: 1, name: 'connector-sync', data: { provider: 'chatgpt', account: 'home', sourceId: 'default' }, signal: new AbortController().signal, updateProgress: async () => {} } as unknown as MinionJobContext;
    expect(await makeConnectorSyncHandler(engine, deps)(job)).toMatchObject({ status: 'skipped', reason: 'no_source_yet', account: 'home' });
    await chooseSourceOfSignIn(engine, 'chatgpt:home', 'apart');
    expect(await makeConnectorSyncHandler(engine, deps)(job)).toMatchObject({ status: 'success', fetched: 1 });
    expect(await pages()).toEqual(['apart home-talk']);
  })));

  test('is not changed by where a sync without one went', () => inHome(() => withChatgpt({ 'fake-home': talk('home-talk', 1) }, async deps => {
    await save('home', 'fake-home');
    expect(await runConnectorSync(engine, { provider: 'chatgpt', account: 'home', deps })).toMatchObject({ status: 'success', fetched: 1 });
    expect(await sourceOfSignIn(engine, 'chatgpt:home')).toBeNull();
    expect(await sourceOfSignIn(engine, 'chatgpt')).toBe('default');
  })));

  test('the import log names the service', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1) }, async deps => {
    await save('alice@example.com', 'fake-work');
    await runConnectorSync(engine, { provider: 'chatgpt', account: 'alice@example.com', deps });
    const log = JSON.stringify(await dispatchToolCall(engine, 'get_ingest_log', {}, { remote: true, sourceId: 'default' }));
    expect(log).toContain('connector chatgpt: listed 1');
    expect(log).not.toContain('alice@example.com');
  })));

  const syncing = (deps: { fetchImpl: typeof fetch }) => async (...args: string[]) => {
    const network = spyOn(globalThis, 'fetch').mockImplementation(deps.fetchImpl);
    try { return await printed(() => runConnectorSyncCmd(engine, args)); } finally { network.mockRestore(); }
  };
  const handle = (data: Record<string, unknown>, deps: Parameters<typeof makeConnectorSyncHandler>[1]) => makeConnectorSyncHandler(engine, deps)({ id: 1, name: 'connector-sync-account', data, signal: new AbortController().signal, updateProgress: async () => {} } as unknown as MinionJobContext);

  for (const way of ['after signing out', 'without signing out first']) test(`is named again for what is signed in next under the same name, ${way}`, () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1), 'fake-home': talk('home-talk', 2) }, async deps => {
    await addSource('apart');
    await addSource('own');
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    await save('work', 'fake-work');
    const sync = syncing(deps), queued = { provider: 'chatgpt', account: 'work', sourceId: 'apart' };
    await sync('chatgpt', '--account', 'work', '--source', 'apart');
    expect(await pages()).toEqual(['apart work-talk']);
    const chosen = await chosenSource(engine, 'chatgpt:work');
    expect(chosen).toMatchObject({ sourceId: 'apart' });

    if (way === 'after signing out') await captured(() => runConnectorLogout(['chatgpt', '--account', 'work']));
    const network = spyOn(globalThis, 'fetch').mockImplementation(deps.fetchImpl);
    let said: string;
    try { said = await captured(() => runConnectorAuth(engine, ['chatgpt', '--account', 'work', '--token', 'fake-home'])); } finally { network.mockRestore(); }
    const all = await sync('--all');
    expect(await pages()).toEqual(['apart work-talk']);
    expect(all).toContain("Skipped chatgpt:work: its source isn't chosen yet.");
    expect(said).toContain('What was saved under this name before went to the source apart. If this is the same account, go on there with: gbrain connectors sync chatgpt --account work --source apart');
    expect((await tick('1')).dispatched).toEqual([]);
    expect(await sync('chatgpt', '--account', 'work')).toContain("Nothing was synced: chatgpt:work, its source isn't chosen yet.");
    for (const explicit of [false, true]) expect(await handle({ ...queued, explicit }, deps)).toMatchObject({ status: 'skipped', reason: 'no_source_yet' });
    await expect(runConnectorSync(engine, { provider: 'chatgpt', account: 'work', ...chosen, deps })).rejects.toThrow('chatgpt:work was signed in again meanwhile');
    const op = connectorsOperations.find(op => op.name === 'connector_sync')!.handler({ engine, remote: false, sourceId: 'default', dryRun: false } as never, { provider: 'chatgpt', account: 'work' });
    await expect(op).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await captured(() => runConnectorStatus(engine, ['chatgpt']))).toContain("source: its source isn't chosen yet.");
    expect(await pages()).toEqual(['apart work-talk']);

    await sync('chatgpt', '--account', 'work', '--source', 'own');
    expect(await pages()).toEqual(['apart work-talk', 'own home-talk']);
    expect(await captured(() => runConnectorStatus(engine, ['chatgpt']))).toContain('source: own');
  })));

  test('is kept for each computer that signed in under that name', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1), 'fake-home': talk('home-talk', 2) }, async deps => {
    for (const id of ['apart', 'own']) await addSource(id);
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    const second = mkdtempSync(join(tmpdir(), 'gbrain-second-computer-'));
    const there = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: second }, run);
    const signIn = (accessToken: string, savedAt: string) => commitConnectorCredentialAsync({ provider: 'chatgpt', account: 'work', strategy: 'browser-session', accessToken, savedAt });
    const sync = syncing(deps), job = { provider: 'chatgpt', account: 'work', sourceId: 'apart', explicit: true };
    try {
      await signIn('fake-work', '2027-01-01T00:00:00.000Z');
      await there(() => signIn('fake-work', '2027-01-01T00:05:00.000Z'));
      await sync('chatgpt', '--account', 'work', '--source', 'apart');
      expect(await there(() => sync('chatgpt', '--account', 'work'))).toContain("its source isn't chosen yet");
      await there(() => sync('chatgpt', '--account', 'work', '--source', 'apart'));
      for (const at of [inHome, there]) {
        expect(await at(() => sourceOfSignIn(engine, 'chatgpt:work'))).toBe('apart');
        expect(await at(() => sync('chatgpt', '--account', 'work'))).not.toContain('Nothing was synced');
        expect(await at(() => handle(job, deps))).not.toMatchObject({ status: 'skipped' });
      }
      for (const [slot, at] of [['1', inHome], ['2', there]] as const) {
        await engine.executeRaw("UPDATE config SET value='2026-01-01T00:00:00.000Z' WHERE key LIKE 'connectors.%last_sync_at'");
        expect((await at(() => tick(slot))).dispatched).toEqual(['chatgpt:work']);
        await engine.executeRaw('DELETE FROM minion_jobs');
      }

      // Another account under the same name on the second computer: each goes where its own owner said.
      await there(() => signIn('fake-home', '2027-01-01T00:10:00.000Z'));
      expect(await there(() => handle(job, deps))).toMatchObject({ status: 'skipped', reason: 'no_source_yet' });
      await there(() => sync('chatgpt', '--account', 'work', '--source', 'own'));
      await there(() => handle(job, deps));
      await sync('chatgpt', '--account', 'work');
      expect(await pages()).toEqual(['apart work-talk', 'own home-talk']);
    } finally { rmSync(second, { recursive: true, force: true }); }
  })));

  /** Two computers on one brain, signed in to one account under one name. Its conversations went to `apart` from both, and then the owner named `own` on the first. */
  const moved = (way: 'straight' | 'after signing in again' | 'after signing out', run: (at: {
    deps: Parameters<typeof makeConnectorSyncHandler>[1] & { fetchImpl: typeof fetch }; there: <T>(run: () => Promise<T>) => Promise<T>; sync: (...args: string[]) => Promise<string>; write: (id: string, minute: number) => void; said: string;
  }) => Promise<void>) => inHome(() => {
    const account = talk('first-talk', 1);
    return withChatgpt({ 'fake-work': account }, async deps => {
      for (const id of ['apart', 'own']) await addSource(id);
      await engine.setConfig(autoSyncKey('chatgpt'), 'true');
      const second = mkdtempSync(join(tmpdir(), 'gbrain-second-computer-')), sync = syncing(deps);
      const there = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: second }, run);
      const signIn = (savedAt: string) => commitConnectorCredentialAsync({ provider: 'chatgpt', account: 'work', strategy: 'browser-session', accessToken: 'fake-work', savedAt });
      try {
        await signIn('2027-01-01T00:00:00.000Z');
        await there(() => signIn('2027-01-01T00:05:00.000Z'));
        await sync('chatgpt', '--account', 'work', '--source', 'apart');
        await there(() => sync('chatgpt', '--account', 'work', '--source', 'apart'));
        if (way === 'after signing out') await captured(() => runConnectorLogout(['chatgpt', '--account', 'work']));
        if (way !== 'straight') await signIn('2027-01-01T00:10:00.000Z');
        const said = await sync('chatgpt', '--account', 'work', '--source', 'own');
        expect(await pages()).toEqual(['apart first-talk', 'own first-talk']);
        const write = (id: string, minute: number) => { account.conversations.push(...talk(id, minute).conversations); };
        await run({ deps, there, sync, write, said });
      } finally { rmSync(second, { recursive: true, force: true }); }
    });
  });
  const due = () => engine.executeRaw("UPDATE config SET value='2026-01-01T00:00:00.000Z' WHERE key LIKE 'connectors.%last_sync_at'");

  for (const way of ['straight', 'after signing in again', 'after signing out'] as const) test(`named anew on one computer, ${way}: another one waits until it is named there`, () => moved(way, async ({ deps, there, sync, write, said }) => {
    write('new-talk', 3);
    await due();
    expect((await there(() => tick('1'))).dispatched).toEqual([]);
    for (const explicit of [false, true]) expect(await there(() => handle({ provider: 'chatgpt', account: 'work', sourceId: 'own', explicit }, deps))).toMatchObject({ status: 'skipped', reason: 'no_source_yet' });
    for (const args of [['--all'], ['chatgpt', '--account', 'work'], ['chatgpt', '--account', 'work', '--background']]) expect(await there(() => sync(...args))).toContain("its source isn't chosen yet");
    const op = there(async () => connectorsOperations.find(op => op.name === 'connector_sync')!.handler({ engine, remote: false, sourceId: 'default', dryRun: false } as never, { provider: 'chatgpt', account: 'work' }));
    await expect(op).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await there(() => captured(() => runConnectorStatus(engine, ['chatgpt'])))).toContain("source: its source isn't chosen yet.");
    expect(await pages()).toEqual(['apart first-talk', 'own first-talk']);

    expect(await there(() => sync('chatgpt', '--account', 'work', '--source', 'own'))).not.toContain('from now on');
    for (const at of [inHome, there]) {
      expect(await at(() => sourceOfSignIn(engine, 'chatgpt:work'))).toBe('own');
      expect(await at(() => sync('chatgpt', '--account', 'work'))).not.toContain('Nothing was synced');
    }
    expect(await pages()).toEqual(['apart first-talk', 'own first-talk', 'own new-talk']);
    expect(said).toContain('chatgpt:work goes to own from now on. Another computer signed in under this name brings in nothing of it until you name its source there too.');
  }));

  test('named anew and then back: a computer that was not asked again still waits', () => moved('straight', async ({ there, sync, write }) => {
    await sync('chatgpt', '--account', 'work', '--source', 'apart');
    write('new-talk', 3);
    expect(await there(() => sync('chatgpt', '--account', 'work'))).toContain('On this brain its conversations go to apart now.');
    expect(await pages()).toEqual(['apart first-talk', 'own first-talk']);
  }));

  test('named anew on one computer: what was purged or deleted there does not come back through another one', () => moved('straight', async ({ deps, there, sync, write }) => {
    write('purged-talk', 3);
    write('deleted-talk', 4);
    await sync('chatgpt', '--account', 'work');
    expect(await pages()).toEqual(['apart first-talk', 'own deleted-talk', 'own first-talk', 'own purged-talk']);
    for (const [title, purge] of [['purged-talk', true], ['deleted-talk', false]] as const) {
      const [page] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='own' AND title=$1", [title]);
      const call = async (name: string, args: Record<string, unknown>) => JSON.parse((await dispatchToolCall(engine, name, { slug: page!.slug, ...args }, { remote: false, sourceId: 'own' })).content[0]!.text);
      const revision = purge ? (await call('delete_page', { purge, dry_run: true })).expected_revision : (await call('get_page', {})).revision;
      expect(await call('delete_page', { purge, ...(revision ? { expected_revision: revision } : {}) })).not.toHaveProperty('error');
    }
    const left = ['apart first-talk', 'own first-talk'];
    expect(await pages()).toEqual(left);
    await due();
    await there(() => tick('1'));
    await there(() => handle({ provider: 'chatgpt', account: 'work', sourceId: 'own' }, deps));
    await there(() => sync('--all'));
    expect(await pages()).toEqual(left);
    await there(() => sync('chatgpt', '--account', 'work', '--source', 'own'));
    await sync('chatgpt', '--account', 'work');
    expect(await pages()).toEqual(left);
  }));

  test('named anew while another computer is syncing: that sync saves nothing more', () => moved('straight', async ({ deps, there, sync, write }) => {
    await there(() => sync('chatgpt', '--account', 'work', '--source', 'apart'));
    write('new-talk', 3);
    const ownerMoves = async () => { await chooseSourceOfSignIn(engine, 'chatgpt:work', 'own'); };
    let asked = false;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      if (!asked && url.includes('/conversation/')) { asked = true; await withEnv({ GBRAIN_HOME: home }, ownerMoves); }
      return deps.fetchImpl(url, init);
    }) as typeof fetch;
    await expect(there(() => handle({ provider: 'chatgpt', account: 'work', sourceId: 'apart', explicit: true }, { ...deps, fetchImpl }))).rejects.toThrow('chatgpt:work no longer goes to apart');
    expect(asked).toBe(true);
    expect(await pages()).toEqual(['apart first-talk', 'own first-talk']);
    await sync('chatgpt', '--account', 'work');
    expect(await pages()).toEqual(['apart first-talk', 'own first-talk', 'own new-talk']);
  }));

  test('a job says when its sign-in is gone or cannot be opened, and not that the source is missing', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1) }, async deps => {
    await addSource('apart');
    await save('work', 'fake-work');
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'apart');
    const job = { provider: 'chatgpt', account: 'work', sourceId: 'apart', explicit: true }, vault = join(home, '.gbrain', 'credentials.json'), saved = readFileSync(vault, 'utf8');
    writeFileSync(vault, '{"key_id":"unknown');
    await expect(handle(job, deps)).rejects.toMatchObject({ code: 'vault_key_unavailable' });
    writeFileSync(vault, saved);
    expect(await handle(job, deps)).toMatchObject({ status: 'success', fetched: 1 });
    await captured(() => runConnectorLogout(['chatgpt', '--account', 'work']));
    expect(await handle(job, deps)).toMatchObject({ status: 'auth_required', hint: expect.stringContaining('--account work') });
    expect(await pages()).toEqual(['apart work-talk']);
  })));

  test('another account signed in under the same name brings in its older conversations too', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1), 'fake-home': talk('home-talk', -86_400) }, async deps => {
    await addSource('apart');
    for (const token of ['fake-work', 'fake-home']) {
      await save('work', token);
      await syncing(deps)('chatgpt', '--account', 'work', '--source', 'apart');
    }
    expect(await pages()).toEqual(['apart home-talk', 'apart work-talk']);
  })));

  test('stays when only what is known about the sign-in changes', () => inHome(async () => {
    await addSource('apart');
    const saved = await save('work', 'fake-work');
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'apart');
    await commitConnectorCredentialAsync({ ...saved, lastVerifiedAt: '2026-12-31T00:00:00.000Z' }, { preserveGeneration: true });
    expect(await sourceOfSignIn(engine, 'chatgpt:work')).toBe('apart');
  }));

  test('a source that is not there is refused, and nothing goes anywhere else', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1) }, async deps => {
    await addSource('apart');
    await save('work', 'fake-work');
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'apart');
    expect(await syncing(deps)('chatgpt', '--account', 'work', '--source', 'missing')).toContain('there is no source missing');
    expect(await pages()).toEqual([]);
  })));

  test('the command to let a purged conversation back in names the sign-in', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1) }, async deps => {
    await addSource('apart');
    await save('work', 'fake-work');
    const sync = syncing(deps);
    await sync('chatgpt', '--account', 'work', '--source', 'apart');
    const [page] = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id='apart' AND slug LIKE 'conversations/%'");
    const local = (args: Record<string, unknown>) => dispatchToolCall(engine, 'delete_page', { slug: page!.slug, purge: true, ...args }, { remote: false, sourceId: 'apart' });
    const { expected_revision } = JSON.parse((await local({ dry_run: true })).content[0]!.text);
    await local(expected_revision ? { expected_revision } : {});
    expect(await pages()).toEqual([]);
    expect(await sync('chatgpt', '--account', 'work', '--full')).toContain('then gbrain connectors sync chatgpt --account work --source apart --full');
  })));
});

describe('a worker that knows only one sign-in per service', () => {
  const claim = (...names: string[]) => new MinionQueue(engine).claim('fake-worker', 600_000, 'default', names);
  const left = async () => {
    expect(await claim('connector-sync')).toMatchObject({ data: { provider: 'chatgpt', sourceId: 'default' } });
    expect(await claim('connector-sync')).toBeNull();
    const worker = new MinionWorker(engine, { queue: 'default' });
    await registerBuiltinHandlers(worker, engine, { quiet: true });
    expect(await claim(...worker.registeredNames.filter(name => name.startsWith('connector-sync')))).toMatchObject({ data: { account: 'work', sourceId: 'apart' } });
  };
  beforeEach(async () => { await engine.executeRaw("INSERT INTO sources(id,name) VALUES('apart','apart')"); });
  const both = async () => { await save(undefined, 'fake-home'); await save('work', 'fake-work'); await chooseSourceOfSignIn(engine, 'chatgpt:work', 'apart'); };

  test('gets no scheduled sync of another one', () => inHome(async () => {
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    await both();
    await maybeDispatchConnectorSyncs(engine, new MinionQueue(engine), { slot: '1', timeoutMs: 1000, jsonMode: true, emit: () => {} });
    await left();
  }));

  test('gets none that was started with --background', () => inHome(async () => {
    await both();
    const queueing = new Proxy(engine, { get: (target, key) => { const value = key === 'kind' ? 'postgres' : Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; } });
    await captured(() => runConnectorSyncCmd(queueing, ['chatgpt', '--background']));
    await captured(() => runConnectorSyncCmd(queueing, ['chatgpt', '--account', 'work', '--background']));
    await left();
  }));
});

describe('autopilot', () => {
  const tick = (slot: string) => maybeDispatchConnectorSyncs(engine, new MinionQueue(engine), { slot, timeoutMs: 1000, jsonMode: true, emit: () => {} });

  test('starts one sync per sign-in, and a second tick adds none while they wait', () => inHome(async () => {
    for (const provider of ['chatgpt', 'claude'] as const) await engine.setConfig(autoSyncKey(provider), 'true');
    await save(undefined, 'fake-home');
    await save('work', 'fake-work');
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'default');
    await save(undefined, 'fake-claude', 'claude');
    expect((await tick('1')).dispatched.sort()).toEqual(['chatgpt', 'chatgpt:work', 'claude']);
    expect((await tick('2')).dispatched).toEqual([]);
    const jobs = await engine.executeRaw<{ data: Record<string, unknown> }>("SELECT data FROM minion_jobs WHERE name LIKE 'connector-sync%' ORDER BY id");
    expect(jobs.map(job => [job.data.provider, job.data.account])).toEqual([['chatgpt', undefined], ['chatgpt', 'work'], ['claude', undefined]]);
  }));

  test('a running sync gets no second one beside it, a finished one none in the same slot, and neither holds up the other sign-in', () => inHome(async () => {
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    await save(undefined, 'fake-home');
    expect((await tick('1')).dispatched).toEqual(['chatgpt']);
    expect(await new MinionQueue(engine).claim('fake-worker', 600_000, 'default', ['connector-sync'])).toMatchObject({ status: 'active' });
    await save('work', 'fake-work');
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'default');
    expect((await tick('2')).dispatched).toEqual(['chatgpt:work']);
    expect((await tick('3')).dispatched).toEqual([]);
    await engine.executeRaw("UPDATE minion_jobs SET status='completed', lock_token=NULL, lock_until=NULL WHERE name LIKE 'connector-sync%'");
    expect((await tick('1')).dispatched).toEqual(['chatgpt:work']);
    expect((await tick('4')).dispatched).toEqual(['chatgpt']);
  }));

  test('a queued sync uses the sign-in it was queued for', () => inHome(() => withChatgpt({ 'fake-work': talk('work-talk', 1) }, async deps => {
    await engine.setConfig(autoSyncKey('chatgpt'), 'true');
    await save('work', 'fake-work');
    await chooseSourceOfSignIn(engine, 'chatgpt:work', 'default');
    const job = { id: 1, name: 'connector-sync', data: { provider: 'chatgpt', account: 'work', sourceId: 'default' }, signal: new AbortController().signal, updateProgress: async () => {} } as unknown as MinionJobContext;
    expect(await makeConnectorSyncHandler(engine, deps)(job)).toMatchObject({ status: 'success', account: 'work', fetched: 1 });
  })));
});

describe('sources that read with a named sign-in', () => {
  const add = (...args: string[]) => (parseSourceLifecycleArgs(['add', ...args]).params.options as Record<string, Record<string, unknown>>);

  test('a meetings source keeps the name, and it is no part of its progress key', () => {
    const meetings = add('notes', '--kind', 'meetings', '--account', 'Team').meetings;
    const config = meetingsSourceConfig(meetings as never, { record: 'database', dir: null }, null, false);
    expect(config.m_account).toBe('team');
    expect(config.m_token_env).toBe(ACCOUNT_NEEDS_NEWER_GBRAIN);
    expect(parseMeetingsSourceConfig(config, '').tokenEnv).toBeUndefined();
    expect(parseMeetingsSourceConfig(config, '').account).toBe('team');
    expect(() => add('notes', '--kind', 'meetings', '--account', 'team', '--token-env', 'X')).toThrow('--account and --token-env conflict');
    expect(() => add('repo', '--kind', 'github', '--account', 'team')).toThrow('--account requires');
  });

  test('a key saved under a name is read under it only', () => inHome(async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ data: { user: { user_id: 'u1', email: 'alice@example.invalid', name: 'Alice Example' } } }), { headers: { 'content-type': 'application/json' } })) as never;
    const text = await captured(() => verifyAndSaveApiToken('fireflies', 'fake-fireflies', { force: false, account: 'team', fetchImpl }));
    expect(text).toContain('gbrain sources add meetings --kind meetings --provider fireflies --account team');
    expect(resolveApiToken('fireflies', undefined, 'team')?.token).toBe('fake-fireflies');
    expect(resolveApiToken('fireflies')).toBeNull();
  }));
});
