/**
 * Slack read as the person, saved through the interface every collector uses, against its store in memory: two
 * workspaces side by side with their own sign-ins, private pages, a start without history that is moved back later,
 * runs that are cut off, and everything that must stop a run before a page is written.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { verifyAndSaveApiToken } from '../src/commands/connectors/auth-token.ts';
import { MemoryCollectorStore } from '../src/core/connectors/saving-memory.ts';
import { commitConnectorCredentialAsync } from '../src/core/connectors/credentials.ts';
import { __resetMountedBrainForTests } from '../src/core/brain-registry.ts';
import { parseMarkdown } from '../src/core/markdown.ts';
import { collectSlackPerson, slackCollector, slackPersonChoice, slackShelf } from '../src/core/slack/collector.ts';
import { slackPersonFlags, slackPersonSpec } from '../src/core/slack/person-add.ts';
import { SLACK_CHAT_KINDS } from '../src/core/slack/types.ts';
import type { CollectorSettings, CollectorSource } from '../src/core/connectors/saving.ts';
import { cleanMachines, machine, type Machine } from './helpers/custody-home.ts';
import { slackFetch, slackTs, type FakeSlack, type FakeSlackMessage } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const say = (when: number, text: string, more: Partial<FakeSlackMessage> = {}): FakeSlackMessage => ({ ts: slackTs(when), user: 'UALICE0001', text, ...more });
const workspace = (over: Partial<FakeSlack> = {}): FakeSlack => ({ teamId: 'TACME00001', person: 'UOWNER0001', calls: [],
  users: { UOWNER0001: { name: 'Olive Example' }, UALICE0001: { name: 'Alice Example' } },
  channels: [{ id: 'DALICE0001', name: '', with: 'UALICE0001', messages: [say(NOW - DAY, 'Lunch on Friday?')] }, { id: 'CGENERAL01', name: 'general', messages: [say(NOW - 2 * DAY, 'Morning.')] }], ...over });

let home: Machine;
beforeEach(() => { __resetMountedBrainForTests(); home = machine(); });
afterEach(cleanMachines);
const here = <T>(work: () => Promise<T>) => withEnv({ ...home.env, GBRAIN_CONNECTOR_SLACK_TOKEN: undefined }, work);
const signIn = (account: string, secret = `${account}-key`) => commitConnectorCredentialAsync({ provider: 'slack', account, strategy: 'api-token', accessToken: secret, accountKind: 'user', savedAt: new Date(NOW).toISOString() });
/** As `gbrain sources add` does it: a second time, only what was given changes. */
const add = async (store: MemoryCollectorStore, fake: FakeSlack, flags: Record<string, string> = {}, sourceId?: string) => {
  const said: string[] = [];
  const spec = await slackPersonSpec({ account: 'acme', ...flags }, { fetchImpl: slackFetch(fake), log: line => said.push(line) });
  const source = await store.openSource({ ...spec, ...(sourceId ? { sourceId } : {}) });
  return { said, source: await store.configure(source, { ...source.settings, ...spec.settings }) };
};
const at = (ms: number) => new Date(ms).toISOString();
const sync = (store: MemoryCollectorStore, source: CollectorSource, fake: FakeSlack, over: { now?: number; maxRequests?: number; signal?: AbortSignal } = {}) =>
  store.withAccount(source, run => collectSlackPerson(run, { fetchImpl: slackFetch(fake), sleep: async () => {}, now: () => over.now ?? NOW, ...(over.maxRequests ? { maxRequests: over.maxRequests } : {}) }), { ...(over.signal ? { signal: over.signal } : {}) });
const items = (store: MemoryCollectorStore, source: CollectorSource) => store.pages(source).map(p => p.item);
const text = (store: MemoryCollectorStore, source: CollectorSource) => store.pages(source).map(p => p.markdown).join('\n');

describe('Slack as the person, saved', () => {
  test('a part of a conversation that a killed run left behind doesn\'t come back with the position of a later one', () => here(async () => {
    await signIn('acme');
    const store = new MemoryCollectorStore(() => NOW), { source } = await add(store, workspace());
    const part = (read_to: number | null) => ({ read_to, threads_at: 0, newest: null, recent: null, older: [], turn: 0, days: {} });
    const position = { version: 1 as const, account: { team: 'TACME00001', user: 'UOWNER0001' }, people: {}, turns: 0 };
    await store.withAccount(source, async run => { await run.keep({ ...position, chats: [] }); await run.keep(part(NOW), 'CFIRST0001'); });
    await store.withAccount(source, async run => {
      const shelf = slackShelf(run), now = (await shelf.position())!;
      Object.assign(now.chats, { CFIRST0001: part(null), CSECOND001: part(null) });
      await shelf.savePosition(now, 'CSECOND001');
      expect(Object.keys((await shelf.position())!.chats)).toEqual(['CSECOND001']);
      await shelf.savePosition(now);
      expect((await shelf.position())!.chats).toEqual({ CFIRST0001: part(null), CSECOND001: part(null) });
    });
  }));

  test('two workspaces side by side: each with its own sign-in, its own source and its own position, every page private', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const acme = workspace(), widget = workspace({ teamId: 'TWIDGET001', person: 'UOLIVE0002', users: { UOLIVE0002: { name: 'Olive Example' }, UBOB000001: { name: 'Bob Example' } },
      channels: [{ id: 'DBOB000001', name: '', with: 'UBOB000001', messages: [say(NOW - DAY, 'The widget is ready.', { user: 'UBOB000001' })] }] });
    await signIn('acme');
    await signIn('widget');
    const one = await add(store, acme, {}, 'slack-acme'), two = await add(store, widget, { account: 'widget' }, 'slack-widget');
    expect([one.source.account.id, two.source.account.id]).toEqual(['TACME00001/UOWNER0001', 'TWIDGET001/UOLIVE0002']);
    expect(one).toMatchObject({ said: ['Slack as Olive Example (Acme Example): dm 1, group_dm 0, private_channel 0, channel 1. Only the brain\'s owner can read the pages.'], source: { ownerOnly: true } });
    expect(await sync(store, one.source, acme)).toMatchObject({ saved: 2, more: false, stopped: null });
    expect(await sync(store, two.source, widget)).toMatchObject({ saved: 1, more: false, stopped: null });
    expect(items(store, one.source)).toEqual(['CGENERAL01/2026-06-13', 'DALICE0001/2026-06-14']);
    expect(items(store, two.source)).toEqual(['DBOB000001/2026-06-14']);
    for (const page of [...store.pages(one.source), ...store.pages(two.source)]) {
      expect(page.private).toBe(true);
      expect(parseMarkdown(page.markdown).frontmatter.visibility).toBe('private');
    }
    expect(JSON.stringify(await store.sources())).not.toMatch(/acme-key|widget-key/);
    acme.calls.length = 0;
    expect(await sync(store, one.source, acme, { now: NOW + HOUR })).toMatchObject({ saved: 0, unchanged: 0, stopped: null });
    expect(acme.calls.filter(c => c.startsWith('conversations.replies'))).toEqual([]);
  }));

  test('with a start, no older message is read; moved back later, what lies between is loaded; a later start takes nothing away', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    fake.channels[1]!.messages = [say(NOW - 90 * DAY, 'Before everything.'), say(NOW - 31 * DAY, 'Which supplier?', { replies: [say(NOW - HOUR, 'We take the second one.')] }), say(NOW - 31 * DAY + HOUR, 'Never mind.'), say(NOW - HOUR, 'New.')];
    await signIn('acme');
    const { source } = await add(store, fake, { start: at(NOW - 2 * HOUR) });
    await sync(store, source, fake);
    expect(items(store, source)).toEqual(['CGENERAL01/2026-05-15', 'CGENERAL01/2026-06-15']);
    expect(text(store, source)).toContain('We take the second one.');
    expect(text(store, source)).not.toMatch(/Never mind|Before everything|Lunch/);

    const earlier = (await add(store, fake, { start: at(NOW - 40 * DAY) })).source;
    expect(earlier.id).toBe(source.id);
    await sync(store, earlier, fake, { now: NOW + HOUR });
    expect(items(store, source)).toEqual(['CGENERAL01/2026-05-15', 'CGENERAL01/2026-06-15', 'DALICE0001/2026-06-14']);
    expect(text(store, source)).toContain('Never mind.');
    expect(text(store, source)).not.toContain('Before everything.');

    const before = store.pages(source);
    fake.channels[1]!.messages[2]!.text = 'Never mind, it is settled.';
    const later = (await add(store, fake, { start: at(NOW), timezone: 'Asia/Tokyo' })).source;
    for (const days of [1, 2]) await sync(store, later, fake, { now: NOW + days * DAY });
    expect(store.pages(source).map(p => p.slug)).toEqual(before.map(p => p.slug));
    expect(text(store, source)).toContain('Never mind, it is settled.');
  }));

  test('while older history loads, a run that read everything new is a good one, and a conversation that can\'t be read doesn\'t keep it loading', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    const newest = NOW - HOUR;
    fake.pageSize = 5;
    fake.channels[1]!.messages = [...Array.from({ length: 100 }, (_, i) => say(NOW - (100 - i) * DAY, `Day ${i}.`)), say(newest, 'New.')];
    await signIn('acme');
    const { source } = await add(store, fake);
    fake.refuse = (method, channel) => method === 'conversations.history' && channel === 'DALICE0001' ? 'access_denied' : undefined;
    const first = await sync(store, source, fake, { maxRequests: 14 });
    expect(first).toMatchObject({ stopped: { reason: 'run_limit' }, more: true, olderLeft: true, upToDate: true });
    expect(await store.status(source)).toMatchObject({ lastGoodAt: NOW, olderItems: 'loading', newestAt: newest });
    for (let i = 1; (await store.status(source)).olderItems !== 'done'; i++) { expect(i).toBeLessThan(40); await sync(store, source, fake, { now: NOW + i * 60_000, maxRequests: 14 }); }
    expect(items(store, source)).toContain('CGENERAL01/2026-03-07');
  }));

  test('runs cut off by the time limit get through a long day, and the next ones go on behind it', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    fake.channels[1]!.messages = Array.from({ length: 40 }, (_, i) => say(NOW - DAY + i * 60_000, `Thread ${i}.`, { replies: [say(NOW - DAY + i * 60_000 + 1000, `Reply ${i}.`)] }));
    fake.channels[1]!.messages.push(say(NOW - 3 * DAY, 'The day behind it.'));
    await signIn('acme');
    const { source } = await add(store, fake);
    const cut = new AbortController(), served = slackFetch(fake);
    let calls = 0;
    const first = await store.withAccount(source, run => collectSlackPerson(run, { sleep: async () => {}, now: () => NOW,
      fetchImpl: async (url, init) => { if (++calls === 20) { cut.abort(); throw cut.signal.reason; } return served(url, init); } }), { signal: cut.signal });
    expect(first).toMatchObject({ stopped: { reason: 'cancelled' }, more: true });
    for (let i = 1; i <= 3; i++) await sync(store, source, fake, { now: NOW + i * 4 * HOUR, maxRequests: 30 });
    expect(items(store, source)).toContain('CGENERAL01/2026-06-12');
    expect(items(store, source)).not.toContain('CGENERAL01/2026-06-14');
    await sync(store, source, fake, { now: NOW + 20 * HOUR });
    expect(items(store, source)).toContain('CGENERAL01/2026-06-14');
  }));

  test('a day of which Slack dropped the older part keeps its page; what someone deletes leaves it', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    fake.channels[1]!.messages = [say(NOW - 3 * DAY, 'Oldest.'), say(NOW - 3 * DAY + HOUR, 'Second.'), say(NOW - HOUR, 'A slip.')];
    await signIn('acme');
    const { source } = await add(store, fake);
    await sync(store, source, fake);
    fake.hiddenBefore = (NOW - 3 * DAY + 1) / 1000;
    fake.channels[1]!.messages.pop();
    await sync(store, source, fake, { now: NOW + HOUR });
    expect(text(store, source)).toContain('Oldest.');
    expect(items(store, source)).not.toContain('CGENERAL01/2026-06-15');
  }));

  test('a page that is refused is tried again later, and the rest arrives', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    await signIn('acme');
    const { source } = await add(store, fake);
    store.refuse('DALICE0001/2026-06-14', { code: 'connector_item_too_large', message: 'The page is too large.' });
    expect(await sync(store, source, fake)).toMatchObject({ saved: 1, refused: 1, more: true, stopped: null });
    store.refuse('DALICE0001/2026-06-14', null);
    expect(await sync(store, source, fake, { now: NOW + 4 * HOUR })).toMatchObject({ saved: 1, aside: 0, more: false });
  }));

  test('moved back later, a thread gets its replies from before the old start as well', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    fake.channels[1]!.messages = [say(NOW - 31 * DAY, 'Which supplier?', { replies: [say(NOW - 20 * DAY, 'Ask the first one.'), say(NOW - HOUR, 'We take the second one.')] })];
    await signIn('acme');
    const { source } = await add(store, fake, { start: at(NOW - 2 * HOUR) });
    await sync(store, source, fake);
    expect(text(store, source)).toContain('We take the second one.');
    expect(text(store, source)).not.toContain('Ask the first one.');
    await sync(store, (await add(store, fake, { start: at(NOW - 40 * DAY) })).source, fake, { now: NOW + HOUR });
    expect(text(store, source)).toContain('Ask the first one.');
  }));

  test('the owner is told of a day that is too large and of a conversation Slack refuses, until they are read', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    const fake = workspace();
    const [large, refused] = [fake.channels[0]!.messages[0]!, { id: 'CREFUSED01', name: 'refused', messages: [say(NOW - DAY, 'Back again.')] }];
    fake.channels.push(refused);
    large.text = 'x'.repeat(2 * 1024 * 1024);
    fake.refuse = (_method, channel) => channel === 'CREFUSED01' ? 'access_denied' : undefined;
    await signIn('acme');
    const { source } = await add(store, fake, { conversations: 'dm,channel' });
    expect(await sync(store, source, fake)).toMatchObject({ saved: 1, aside: 2, more: true, stopped: null });
    large.text = 'Lunch on Friday?';
    fake.refuse = undefined;
    expect(await sync(store, source, fake, { now: NOW + 7 * HOUR })).toMatchObject({ saved: 2, aside: 0, more: false });
    expect(items(store, source)).toEqual(['CGENERAL01/2026-06-13', 'CREFUSED01/2026-06-14', 'DALICE0001/2026-06-14']);

    large.text = 'x'.repeat(2 * 1024 * 1024);
    expect(await sync(store, source, fake, { now: NOW + 8 * HOUR })).toMatchObject({ aside: 1 });
    fake.channels[0]!.messages = [];
    expect(await sync(store, source, fake, { now: NOW + 9 * HOUR })).toMatchObject({ aside: 0 });
  }));
});

describe('what stops it before a page is written', () => {
  const ready = async () => {
    const store = new MemoryCollectorStore(() => NOW), fake = workspace();
    await signIn('acme');
    const { source } = await add(store, fake);
    fake.calls.length = 0;
    return { store, fake, source };
  };

  test('another person\'s or another workspace\'s token under the same name, also after the position is gone', async () => here(async () => {
    for (const other of [{ person: 'UBOB000001' }, { teamId: 'TOTHER0001' }]) {
      const { store, fake, source } = await ready();
      await expect(sync(store, source, { ...fake, ...other })).rejects.toMatchObject({ code: 'connector_account_changed' });
      expect(store.pages(source)).toEqual([]);
    }
  }));

  test('a source that was shared: Slack isn\'t asked', async () => here(async () => {
    const { store, fake, source } = await ready();
    store.share(source);
    await expect(sync(store, source, fake)).rejects.toThrow('is shared');
    expect(fake.calls).toEqual([]);
  }));

  test('no sign-in under that name, although there is another one', async () => here(async () => {
    const { store, fake, source } = await ready();
    await signIn('widget');
    const moved = await store.configure(source, { ...source.settings, sign_in: 'nobody' });
    expect(await sync(store, moved, fake)).toMatchObject({ stopped: { reason: 'signed_out' } });
    expect(fake.calls).toEqual([]);
  }));

  test('settings that can\'t be read: nothing that was left out comes in', async () => here(async () => {
    const good = slackPersonFlags({ account: 'acme', timezone: 'Asia/Tokyo', start: '2026-06-01', conversations: 'dm,channel', 'leave-out': 'DALICE0001', skip: 'none' });
    expect(slackPersonChoice(good)).toEqual({ signIn: 'acme', timezone: 'Asia/Tokyo', start: Date.parse('2026-05-31T15:00:00Z'), kinds: ['dm', 'channel'], leaveOut: ['DALICE0001'], skip: [] });
    expect(slackPersonChoice({ sign_in: 'acme' })).toEqual({ signIn: 'acme', timezone: 'UTC', start: null, kinds: SLACK_CHAT_KINDS, leaveOut: [], skip: ['channel_join'] });
    for (const bad of [{ leave_out: 'DALICE0001' }, { leave_out: null }, { kinds: ['dm', 'canvas'] }, { start: 'yesterday' }, { timezone: 'Mars/Base' }, { sign_in: '' }, { skip: null }]) {
      expect(() => slackPersonChoice({ ...good, ...bad } as unknown as CollectorSettings)).toThrow('can\'t be read');
    }
  }));

  test('adding refuses a bot\'s token and a missing permission, asks only for the kinds wanted, and stores nothing', async () => here(async () => {
    const store = new MemoryCollectorStore(() => NOW);
    await expect(add(store, workspace())).rejects.toMatchObject({ code: 'connector_auth_required' });
    await signIn('acme');
    await expect(add(store, workspace({ person: undefined }))).rejects.toThrow('app\'s own token');
    await expect(add(store, workspace({ missingScope: ['conversations.history'] }))).rejects.toMatchObject({ code: 'connector_access_denied' });
    expect(await store.sources()).toEqual([]);
    const fake = workspace(), urls: string[] = [], served = slackFetch(fake);
    await slackPersonSpec({ account: 'acme', conversations: 'channel' }, { log: () => {}, fetchImpl: async (url, init) => { urls.push(url); return served(url, init); } });
    expect(new URL(urls.find(url => url.includes('users.conversations'))!).searchParams.get('types')).toBe('public_channel');
  }));

  test('after the token is saved, the next step is the one for that kind of token', async () => here(async () => {
    const said: string[] = [], log = console.log;
    console.log = (line: string) => { said.push(line); };
    try {
      for (const [person, account] of [['UOWNER0001', 'acme'], ['UOWNER0001', undefined], ['UOWNER0001', 'olive@acme.example'], [undefined, 'acme']] as const) {
        await verifyAndSaveApiToken('slack', 'made-up', { force: false, ...(account ? { account } : {}), fetchImpl: slackFetch(workspace({ person })) });
      }
    } finally { console.log = log; }
    expect(said.join('\n').match(/gbrain s\S+ .*?(?=   #)/g)).toEqual([
      'gbrain sources add slack-acme --kind slack --account acme', 'gbrain sync --source slack-acme',
      'gbrain sources add slack --kind slack --account default', 'gbrain sync --source slack',
      'gbrain sources add slack --kind slack --account olive@acme.example', 'gbrain sync --source slack',
      'gbrain sources add slack --kind slack --channels <channel-id,…> --account acme', 'gbrain sync --source slack']);
  }));

  test('a flag that can\'t be read adds nothing, and one that is given later changes that one alone', async () => here(async () => {
    for (const bad of [{ account: '' }, { account: 'not a name' }, { timezone: 'Mars/Base' }, { start: 'yesterday' }, { start: '2026-02-31' }, { start: '2026-06' }, { start: '2026-06-01T09:00' }, { start: '' }, { start: '2999-01-01' }, { conversations: 'none' }, { conversations: 'dm,canvas' },
      { 'leave-out': '#general' }, { 'leave-out': '' }, { 'leave-out': 'none,DALICE0001' }, { skip: 'everything' }] as Array<Record<string, string>>) {
      expect(() => slackPersonFlags({ account: 'acme', ...bad }), JSON.stringify(bad)).toThrow();
    }
    expect([slackPersonFlags({ account: 'acme', start: 'now' }, NOW).start, slackPersonFlags({ account: 'acme', start: 'all' }).start]).toEqual([NOW, null]);
    await signIn('acme');
    const store = new MemoryCollectorStore(() => NOW), fake = workspace();
    await add(store, fake, { start: at(NOW - 3 * DAY), 'leave-out': 'DALICE0001', conversations: 'dm,channel' });
    const { source, said } = await add(store, fake, { 'leave-out': 'CGENERAL01,CGONE00001' });
    expect(source.settings).toEqual({ sign_in: 'acme', start: NOW - 3 * DAY, leave_out: ['CGENERAL01', 'CGONE00001'], kinds: ['dm', 'channel'] });
    expect(said[1]).toContain('CGONE00001');
    expect(said[1]).not.toContain('CGENERAL01');
    await sync(store, source, fake);
    expect(items(store, source)).toEqual(['DALICE0001/2026-06-14']);
    expect(Object.keys(slackCollector)).toContain('setup');
  }));
});
