/**
 * #13304: `gbrain connectors sync chatgpt` brings the chats inside the user's Projects.
 *
 * Authoring gate. (1) Protects the chats of a pinned Project: ChatGPT leaves them out of its main conversation list and
 * nothing in the answer says so. (2) Fails when the connector reads the main and archived lists only, when a list it could
 * not read to the end passes for complete, when a refusal on the Projects list keeps the main list's chats out, and when a
 * brain synced by an earlier version never gets the older chats of its Projects. (3) connectors-provider-pagination and
 * connectors-hardening-7515 cover the main list. (4) The account below is a fake that serves the web app's shapes;
 * synthetic chats only, no network.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectorClient } from '../src/core/connectors/client.ts';
import { watermarkKey } from '../src/core/connectors/config-keys.ts';
import { saveCredential } from '../src/core/connectors/credentials.ts';
import { CHATGPT_BASE_URL, chatgptProvider } from '../src/core/connectors/providers/chatgpt.ts';
import { runConnectorSync, type ConnectorSyncOpts } from '../src/core/connectors/sync.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const T0 = 1_786_000_000;
const DAY = 1440;
interface Chat { id: string; title: string; create_time: number; update_time: number }
const chat = (id: string, minutesAgo: number): Chat => ({ id, title: id, create_time: T0 - minutesAgo * 60, update_time: T0 - minutesAgo * 60 });
const iso = (minutesAgo: number) => new Date((T0 - minutesAgo * 60) * 1000).toISOString();

interface Account {
  main: Chat[];
  projects: Record<string, Chat[]>;
  /** Replaces one answer: the first key the path starts with. */
  answers?: Record<string, (url: URL) => Response>;
}
const SIDEBAR = '/backend-api/gizmos/snorlax/sidebar';
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const challenge = () => new Response('<html>Just a moment...</html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } });

function clientFor(account: Account, seen: string[] = []): ConnectorClient {
  return new ConnectorClient({
    baseUrl: CHATGPT_BASE_URL, headers: async () => ({}), minDelayMs: 0, sleep: () => Promise.resolve(),
    fetchImpl: async (input: string) => {
      const url = new URL(input);
      seen.push(url.pathname + url.search);
      const forced = Object.entries(account.answers ?? {}).find(([path]) => url.pathname.startsWith(path));
      if (forced) return forced[1](url);
      const cursor = Number(url.searchParams.get('cursor') ?? '0'), limit = Number(url.searchParams.get('limit'));
      if (url.pathname === '/backend-api/conversations') {
        const pool = url.searchParams.get('is_archived') === 'true' ? [] : account.main;
        const offset = Number(url.searchParams.get('offset'));
        return json({ items: pool.slice(offset, offset + limit), total: pool.length, offset, limit });
      }
      const ids = Object.keys(account.projects);
      if (url.pathname === SIDEBAR) { // one Project a page
        return json({ items: ids.slice(cursor, cursor + 1).map(id => ({ gizmo: { gizmo: { id, display: { name: id } } }, conversations: { items: [] } })), cursor: cursor + 1 < ids.length ? cursor + 1 : null });
      }
      const project = /^\/backend-api\/gizmos\/([^/]+)\/conversations$/.exec(url.pathname)?.[1];
      if (project) {
        const chats = account.projects[project];
        return chats ? json({ items: chats.slice(cursor, cursor + limit), cursor: cursor + limit < chats.length ? String(cursor + limit) : null }) : json({ detail: 'not found' }, 404);
      }
      const id = /^\/backend-api\/conversation\/(.+)$/.exec(url.pathname)?.[1];
      const found = [...account.main, ...Object.values(account.projects).flat()].find(c => c.id === id);
      return found ? json({
        title: found.title, create_time: found.create_time, update_time: found.update_time, current_node: 'a',
        mapping: {
          root: { id: 'root', message: null, parent: null, children: ['u'] },
          u: { id: 'u', message: { id: 'u', author: { role: 'user' }, create_time: found.create_time, content: { content_type: 'text', parts: [`Question about ${found.id}`] } }, parent: 'root', children: ['a'] },
          a: { id: 'a', message: { id: 'a', author: { role: 'assistant' }, create_time: found.create_time, content: { content_type: 'text', parts: [`Answer about ${found.id}`] } }, parent: 'u', children: [] },
        },
      }) : json({ detail: 'not found' }, 404);
    },
  });
}

async function list(account: Account, opts: { stopBefore?: string; wholeProjects?: boolean } = {}, seen: string[] = []) {
  const ids: string[] = [];
  let error = '';
  try { for await (const stub of chatgptProvider.listConversations(clientFor(account, seen), opts)) ids.push(stub.id); } catch (e) { error = (e as Error).message; }
  return { ids, error };
}

const pinned = Array.from({ length: 70 }, (_, i) => chat(`pinned-${i}`, 10 + i));

describe('#13304 the ChatGPT listing includes Projects', () => {
  test('every chat of every Project is listed, each once', async () => {
    const seen: string[] = [];
    const { ids, error } = await list({ main: [chat('main-1', 1), chat('shared', 2)], projects: { 'g-p-1': pinned, 'g-p-2': [chat('shared', 2), chat('unlisted', 3)] } }, {}, seen);
    expect(error).toBe('');
    expect(ids).toEqual(['main-1', 'shared', ...pinned.map(c => c.id), 'unlisted']);
    expect(seen.filter(p => p.startsWith(SIDEBAR))).toEqual([`${SIDEBAR}?conversations_per_gizmo=0`, `${SIDEBAR}?conversations_per_gizmo=0&cursor=1`]);
  });

  test('with a since bound a Project stops at its first page of older chats, unless its chats are wanted whole', async () => {
    const chats = [chat('new', 5), ...Array.from({ length: 160 }, (_, i) => chat(`old-${i}`, 100 + i))];
    const seen: string[] = [];
    expect((await list({ main: [], projects: { p: chats } }, { stopBefore: iso(50) }, seen)).ids).toEqual(['new']);
    expect(seen.filter(p => p.startsWith('/backend-api/gizmos/p/'))).toHaveLength(2);
    expect((await list({ main: [], projects: { p: chats } }, { stopBefore: iso(50), wholeProjects: true })).ids).toHaveLength(161);
  });

  test('an account without the Projects endpoint lists as before', async () => {
    expect(await list({ main: [chat('main-1', 1)], projects: {}, answers: { [SIDEBAR]: () => json({ detail: 'Not Found' }, 404) } })).toEqual({ ids: ['main-1'], error: '' });
  });

  const incomplete: Array<[string, Record<string, (url: URL) => Response>]> = [
    ['a refused Projects list', { [SIDEBAR]: () => json({ detail: 'no access' }, 403) }],
    ['a bot challenge', { [SIDEBAR]: challenge }],
    ['a rate limit', { [SIDEBAR]: () => json({}, 429, { 'retry-after': '3600' }) }],
    ['a server error', { [SIDEBAR]: () => json({}, 500) }],
    ['no items array', { [SIDEBAR]: () => json({ projects: [] }) }],
    ['a Project without an id', { [SIDEBAR]: () => json({ items: [{ project: { id: 'p' } }], cursor: null }) }],
    ['a repeated cursor', { [SIDEBAR]: () => json({ items: [{ gizmo: { gizmo: { id: 'p' } } }], cursor: 'again' }) }],
    ['a chat without an id', { '/backend-api/gizmos/p/': () => json({ items: [{ conversation: 'x' }], cursor: null }) }],
  ];
  test.each(incomplete)('%s is an incomplete listing, and the main list still arrives', async (_name, answers) => {
    const { ids, error } = await list({ main: [chat('main-1', 1)], projects: { p: [] }, answers });
    expect(ids).toEqual(['main-1']);
    expect(error).toContain('some chats inside Projects could not be listed');
  });

  test('one Project that cannot be listed does not hide the others', async () => {
    const { ids, error } = await list({ main: [], projects: { broken: [chat('lost', 1)], fine: [chat('kept', 2)] }, answers: { '/backend-api/gizmos/broken/': () => json({ detail: 'gone' }, 404) } });
    expect(ids).toEqual(['kept']);
    expect(error).toContain('/backend-api/gizmos/broken/conversations');
  });
});

describe('#13304 a whole sync', () => {
  let engine: PGLiteEngine;
  let home: string;
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); home = mkdtempSync(join(tmpdir(), 'gbrain-project-chats-')); }, 60_000);
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  const sync = (account: Account, opts: Partial<ConnectorSyncOpts> = {}) => withEnv({ GBRAIN_HOME: home, GBRAIN_CHATGPT_COOKIE: undefined }, async () => {
    saveCredential({ provider: 'chatgpt', strategy: 'browser-session', cookie: 'session=example', savedAt: new Date(0).toISOString() });
    return runConnectorSync(engine, { provider: 'chatgpt', ...opts, deps: { client: clientFor(account), now: () => T0 * 1000, log: () => {} } });
  });
  const pages = async () => (await engine.executeRaw<{ n: number }>("SELECT count(*)::int AS n FROM pages WHERE deleted_at IS NULL AND compiled_truth LIKE '%Answer about%'"))[0]!.n;
  const answered = async (id: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE deleted_at IS NULL AND compiled_truth LIKE $1', [`%Answer about ${id}%`]))[0]!.n;

  test('a brain synced before this version gets the older chats of its Projects on its next ordinary sync, once', async () => {
    const account: Account = { main: [chat('main-1', 1)], projects: { p: [chat('recent', 5), chat('from-spring', 90 * DAY)] } };
    await engine.setConfig(watermarkKey('chatgpt', 'default'), iso(2));
    const dry = await sync(account, { dryRun: true });
    expect(dry.wouldFetch).toBe(3);
    const first = await sync(account);
    expect(first.status).toBe('success');
    expect(await answered('from-spring')).toBe(1);
    expect(await pages()).toBe(3);

    const second = await sync(account);
    expect(second.listed).toBe(2);
    expect(second.fetched).toBe(0);
  }, 120_000);

  test('a Projects list that is blocked leaves the run partial and says so, then the next sync catches up', async () => {
    const account: Account = { main: [chat('main-1', 1)], projects: { p: [chat('from-spring', 90 * DAY)] }, answers: { [SIDEBAR]: challenge } };
    const blocked = await sync(account);
    expect(blocked.status).toBe('partial');
    expect(blocked.hint).toContain('some chats inside Projects could not be listed');
    expect(await answered('main-1')).toBe(1);
    expect(await engine.getConfig(watermarkKey('chatgpt', 'default'))).toBeNull();

    delete account.answers;
    expect((await sync(account)).status).toBe('success');
    expect(await pages()).toBe(2);
    expect(await engine.getConfig(watermarkKey('chatgpt', 'default'))).toBe(iso(1));
  }, 120_000);
});
