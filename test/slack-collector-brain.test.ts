/**
 * Slack read as the person, saved in a brain, on every engine, with and without the write journal: `gbrain sync` on two
 * workspaces side by side, who can read the pages, a start without history, and days that Slack shows only in part.
 * PGLite here; Postgres through test/e2e/slack-collector-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { commitConnectorCredentialAsync } from '../src/core/connectors/credentials.ts';
import { addCollectorSource } from '../src/core/connectors/collector-add.ts';
import { runCollectorSync } from '../src/core/connectors/collector-sync.ts';
import { BrainCollectorStore, COLLECTOR_STATE_OP } from '../src/core/connectors/saving-brain.ts';
import type { CollectorSettings } from '../src/core/connectors/saving.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { connectorWaitBudget } from '../src/core/persistence/connector-sync.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { collectSlackPerson, slackCollector } from '../src/core/slack/collector.ts';
import { slackPersonSpec } from '../src/core/slack/person-add.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options } from './helpers/connector-fixture.ts';
import { cleanMachines, machine, type Machine } from './helpers/custody-home.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTs, type FakeSlack, type FakeSlackMessage } from './helpers/slack-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const say = (when: number, text: string, more: Partial<FakeSlackMessage> = {}): FakeSlackMessage => ({ ts: slackTs(when), user: 'UALICE0001', text, ...more });
let workspaces = 0;
const workspace = (...messages: FakeSlackMessage[]): FakeSlack => ({ teamId: `TEXAMPLE${String(++workspaces).padStart(2, '0')}`, person: 'UOWNER0001', calls: [],
  users: { UOWNER0001: { name: 'Olive Example' }, UALICE0001: { name: 'Alice Example' } },
  channels: [{ id: 'DALICE0001', name: '', with: 'UALICE0001', messages: [say(NOW - DAY, 'The harbour ledger is ready.')] }, { id: 'CGENERAL01', name: 'general', messages }] });

for (const backend of testBackends()) for (const managed of [false, true]) describe(`Slack as the person in a brain: ${backend}, ${managed ? 'with' : 'without'} the write journal`, () => {
  let engine: BrainEngine, home: Machine;
  let close = async () => {};
  const inHome = <T>(work: () => Promise<T>) => withEnv({ ...home.env, GBRAIN_CONNECTOR_SLACK_TOKEN: undefined }, work);
  beforeAll(async () => {
    home = machine();
    if (backend === 'pglite') engine = await connectTemplateBrain(`${home.home}/database`);
    else ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    if (managed) await inHome(async () => { await registerLocalWriter(engine, 'cli'); await activatePersistence(engine, { confirmQuiesced: true }); });
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await engine.disconnect();
    await close();
    cleanMachines();
  });

  const added = async (fake: FakeSlack, flags: Record<string, string> = {}) => {
    const account = `name-${fake.teamId.toLowerCase()}`;
    await commitConnectorCredentialAsync({ provider: 'slack', account, strategy: 'api-token', accessToken: `${account}-key`, accountKind: 'user', savedAt: new Date(NOW).toISOString() });
    const source = await new BrainCollectorStore(engine, options).openSource(await slackPersonSpec({ account, ...flags }, { fetchImpl: slackFetch(fake), log: () => {} }));
    const config = async () => (await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id=$1', [source.id]))[0]!.config;
    return { source, sync: async (after = 0, more: Record<string, unknown> = {}) => runCollectorSync(engine, source.id, await config(), { ...options, sourceId: source.id, ...more }, { slack: { everyMinutes: 15,
      load: async () => ({ service: 'slack', collect: run => collectSlackPerson(run, { fetchImpl: slackFetch(fake), sleep: async () => {}, now: () => NOW + after }) }) } }),
    pages: async () => Object.fromEntries((await engine.executeRaw<{ slug: string; body: string }>('SELECT slug, compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [source.id])).map(p => [p.slug, p.body])) };
  };
  const here = (name: string, work: () => Promise<void>) => test(name, () => inHome(work), 120_000);

  here('two workspaces side by side: each its own source, and nobody but the owner reads a page, from the first one on', async () => {
    const one = workspace(say(NOW - 2 * DAY, 'Morning.')), two = workspace(say(NOW - 2 * DAY, 'The widget is ready.'));
    const first = await added(one), second = await added(two);
    expect(first.source.id).not.toBe(second.source.id);
    expect(await first.sync()).toMatchObject({ status: 'synced', added: 2 });
    expect(await second.sync()).toMatchObject({ status: 'synced', added: 2 });
    expect(JSON.stringify(await first.pages())).not.toContain('widget');
    expect(await first.sync(HOUR)).toMatchObject({ status: 'up_to_date' });
    const slugs = Object.keys(await first.pages());
    expect(slugs).toHaveLength(2);
    const ask = async (name: string, params: Record<string, unknown>, remote: boolean) =>
      (await dispatchToolCall(engine, name, params, { remote, sourceId: first.source.id })).content.map(part => part.text).join('');
    for (const slug of slugs) {
      expect(await ask('get_page', { slug, source_id: first.source.id }, false)).toMatch(/harbour ledger|Morning/);
      expect(await ask('get_page', { slug, source_id: first.source.id, include_deleted: true }, true)).not.toMatch(/harbour ledger|Morning/);
    }
    for (const [name, params] of [['list_pages', { limit: 50 }], ['search', { query: 'harbour ledger' }], ['query', { query: 'harbour ledger', expand: false }]] as const) {
      expect(await ask(name, { ...params }, true)).not.toMatch(/harbour ledger|alice0001|Alice Example/i);
    }
    expect(await ask('search', { query: 'harbour ledger' }, false)).toContain('harbour ledger');
    const [row] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE source_id=ANY($1) AND COALESCE(frontmatter->>'visibility','')<>'private'`, [[first.source.id, second.source.id]]);
    expect(row!.n).toBe(0);
    const stored = JSON.stringify([await engine.executeRaw('SELECT config FROM sources'), await engine.executeRaw('SELECT * FROM op_checkpoints')]);
    expect(stored).not.toMatch(/name-texample\d+-key/);
  });

  here('with a start nothing older is read, and moved back later what lies between comes in', async () => {
    const fake = workspace(say(NOW - 90 * DAY, 'Before everything.'), say(NOW - 20 * DAY, 'In between.'), say(NOW - HOUR, 'New.'));
    const { source, sync, pages } = await added(fake, { start: new Date(NOW - 2 * HOUR).toISOString() });
    await sync();
    expect(Object.keys(await pages())).toEqual(['slack/cgeneral01/2026-06-15']);
    await new BrainCollectorStore(engine, options).configure(source, { ...source.settings, start: NOW - 40 * DAY });
    await sync(HOUR);
    const all = JSON.stringify(await pages());
    for (const text of ['In between.', 'New.', 'harbour ledger']) expect(all).toContain(text);
    expect(all).not.toContain('Before everything.');
  });

  here('a day that the owner\'s agent saved without its header loses nothing when Slack drops it, and stays private', async () => {
    const day = Math.floor((NOW - 3 * DAY) / DAY) * DAY;
    const fake = workspace(say(day + 9 * HOUR, 'First of the day.'), say(day + 15 * HOUR, 'Second of the day.'));
    const { source, sync, pages } = await added(fake);
    await sync();
    const slug = `slack/cgeneral01/${new Date(day).toISOString().slice(0, 10)}`;
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: source.id, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const { revision } = (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
    await submitPageMutation(ctx as never, { operation: 'put_page', params: { slug, expected_revision: revision, content: `${(await pages())[slug]}\n\nThe supplier confirmed by phone.` } } as never);
    for (const [after, hidden] of [[1, day + 12 * HOUR], [2, day + DAY], [3, day + DAY]] as const) {
      fake.hiddenBefore = hidden / 1000;
      await sync(after * HOUR, { full: true });
      for (const words of ['First of the day.', 'Second of the day.', 'The supplier confirmed by phone.']) expect((await pages())[slug]?.split(words)).toHaveLength(2);
      expect((await engine.getPage(slug, { sourceId: source.id }))!.frontmatter.visibility).toBe('private');
    }
  });

  here('once it was read, its start can\'t move later nor its time zone change, so that reading everything again takes nothing away', async () => {
    const fake = workspace(say(NOW - 3 * DAY, 'Which supplier?', { replies: [say(NOW - 2 * DAY, 'The first one.')] }), say(NOW - 3 * HOUR, 'Early.'), say(NOW - HOUR, 'Late.'));
    const { source, sync, pages } = await added(fake);
    const change = (settings: CollectorSettings) => addCollectorSource(engine, { ...source, sourceId: source.id, settings }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
    expect(await change({ start: NOW - 30 * DAY, timezone: 'Asia/Tokyo' })).toMatchObject({ changed: true });
    await sync();
    const before = await pages();
    for (const settings of [{ start: NOW - 2 * HOUR }, { timezone: 'UTC' }, { start: NOW - 2 * HOUR, leave_out: ['DALICE0001'] }] as CollectorSettings[]) await expect(change(settings)).rejects.toMatchObject({ code: 'invalid_params' });
    expect(await change({ start: NOW - 40 * DAY, timezone: 'Asia/Tokyo' })).toMatchObject({ changed: true });
    expect(await change({ start: null })).toMatchObject({ changed: true });
    await expect(change({ start: NOW - 40 * DAY })).rejects.toThrow('everything Slack still shows');
    await sync(HOUR, { full: true });
    expect(await pages()).toEqual(before);
  });

  here('nor can they while its first run goes on, or after that run was killed', async () => {
    const { source, sync } = await added(workspace(say(NOW - 3 * HOUR, 'Early.'), say(NOW - HOUR, 'Late.')));
    const store = new BrainCollectorStore(engine, options);
    const later = () => addCollectorSource(engine, { ...source, sourceId: source.id, settings: { start: NOW - 2 * HOUR } }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
    await store.withAccount(source, async () => { await expect(later()).rejects.toMatchObject({ code: 'invalid_params' }); });
    await sync();
    await engine.executeRaw(`DELETE FROM op_checkpoints WHERE op=$1 AND completed_keys->0->>'source_id'=$2`, [COLLECTOR_STATE_OP, source.id]);
    expect((await store.status(source)).lastRun).toBeNull();
    await expect(later()).rejects.toMatchObject({ code: 'invalid_params' });
  });

  here('before the first page both can, also after a run that found nothing or failed, and the next run goes by them', async () => {
    const fake = workspace(), [dm] = fake.channels, words = dm!.messages;
    dm!.messages = [];
    const { source, sync, pages } = await added(fake, { timezone: 'UTC', start: new Date(NOW - 30 * DAY).toISOString() });
    const change = (settings: CollectorSettings) => addCollectorSource(engine, { ...source, sourceId: source.id, settings }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
    await sync();
    dm!.messages = [...words, say(NOW - 5 * DAY, 'Too early.'), say(Date.parse('2026-06-13T18:00:00Z'), 'Sunday in Tokyo.')];
    fake.refuse = method => method === 'conversations.history' ? 'channel_not_found' : undefined;
    await sync(HOUR);
    expect(await change({ timezone: 'Asia/Tokyo', start: NOW - 3 * DAY })).toMatchObject({ changed: true });
    fake.refuse = undefined;
    await sync(DAY);
    const before = await pages();
    expect(Object.keys(before)).toEqual(['slack/dalice0001/2026-06-14']);
    expect(before['slack/dalice0001/2026-06-14']).toContain('Sunday in Tokyo.');
    await sync(DAY + HOUR, { full: true });
    expect(await pages()).toEqual(before);
    await expect(change({ timezone: 'UTC' })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  if (managed) here('nor can they while its first page is accepted and not yet written', async () => {
    const { source, sync, pages } = await added(workspace(say(NOW - HOUR, 'Late.')));
    const gate = Promise.withResolvers<void>(), before = connectorWaitBudget.ms;
    connectorWaitBudget.ms = 1_500;
    installFaultHook(async point => { if (point === 'consumer:preparing') await gate.promise; });
    try {
      await sync();
      expect(await pages()).toEqual({});
      await expect(addCollectorSource(engine, { ...source, sourceId: source.id, settings: { start: NOW - 2 * HOUR } }, { slack: { everyMinutes: 15, load: async () => slackCollector } })).rejects.toMatchObject({ code: 'invalid_params' });
    } finally { installFaultHook(undefined); gate.resolve(); connectorWaitBudget.ms = before; }
    await sync(HOUR);
    expect(Object.keys(await pages())).toHaveLength(2);
  });

  here('what the owner skips later stays on the pages it is on, with the owner\'s notes, and only what Slack deletes goes', async () => {
    const app = (when: number, text: string, more: Partial<FakeSlackMessage> = {}) => say(when, text, { user: undefined, subtype: 'bot_message', bot_id: 'BDEPLOY001', ...more });
    const day = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10), slug = (daysAgo: number) => `slack/cgeneral01/${day(daysAgo)}`;
    const fake = workspace(say(NOW - 80 * DAY, 'Still there.'), app(NOW - 50 * DAY, 'Old build.'), app(NOW - 2 * DAY, 'Build one.', { replies: [say(NOW - 2 * DAY + HOUR, 'Thanks, build.')] }),
      say(NOW - DAY - HOUR, 'Is it out?', { replies: [app(NOW - DAY - HOUR / 2, 'It is out.')] }), app(NOW - DAY, 'Build two.'));
    const { source, sync, pages } = await added(fake, { skip: 'none' });
    await sync();
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: source.id, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const { revision, page: stored } = (await engine.readPageSnapshot(slug(2), { sourceId: source.id }))!;
    await submitPageMutation(ctx as never, { operation: 'put_page', params: { slug: slug(2), expected_revision: revision, content: `${serializePageToMarkdown(stored, [])}\n\nThis one broke the printer.` } } as never);
    await addCollectorSource(engine, { ...source, sourceId: source.id, settings: { skip: ['channel_join', 'bot_message'] } }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
    fake.channels[1]!.messages.push(app(NOW + HOUR, 'Build three.'), say(NOW - DAY + HOUR, 'And a word more.'));
    for (const [after, full] of [[2, false], [30, false], [31, true]] as const) {
      await sync(after * HOUR, { full });
      const now = await pages();
      expect(now[slug(2)]).toContain('Build one.');
      expect(now[slug(2)]).toContain('Thanks, build.');
      expect(now[slug(2)]).toContain('This one broke the printer.');
      expect(now[slug(50)]).toContain('Old build.');
      for (const words of ['Is it out?', 'It is out.', 'Build two.', 'And a word more.']) expect(now[slug(1)]?.split(words)).toHaveLength(2);
      expect(JSON.stringify(now)).not.toContain('Build three.');
    }
    fake.channels[1]!.messages = fake.channels[1]!.messages.filter(m => m.text !== 'Build two.');
    await sync(32 * HOUR, { full: true });
    expect((await pages())[slug(1)]).not.toContain('Build two.');
  });

  here('what couldn\'t be read isn\'t counted as missing any more once everything was read again', async () => {
    const fake = workspace(say(NOW - 2 * DAY, 'Morning.')), [large] = fake.channels[0]!.messages;
    fake.channels.push({ id: 'CLEFT00001', name: 'left', messages: [] });
    large!.text = 'x'.repeat(2 * 1024 * 1024);
    const { source, sync, pages } = await added(fake);
    fake.refuse = (_method, channel) => channel?.startsWith('C') ? 'channel_not_found' : undefined;
    const state = async () => (await engine.executeRaw<{ state: { aside: Array<{ item: string }> } }>(`SELECT completed_keys->0 AS state FROM op_checkpoints WHERE op=$1 AND completed_keys->0->>'source_id'=$2`, [COLLECTOR_STATE_OP, source.id]))[0]!.state;
    await sync();
    const told = await state();
    expect(told.aside.map(({ item }) => item).sort()).toEqual(['CGENERAL01', 'CLEFT00001', 'DALICE0001/2026-06-14']);
    for (const item of told.aside) Object.assign(item, { tryAgainAt: 0 });
    await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=$3::text::jsonb WHERE op=$1 AND completed_keys->0->>'source_id'=$2`, [COLLECTOR_STATE_OP, source.id, JSON.stringify([told])]);
    fake.refuse = undefined;
    fake.channels.pop();
    fake.channels[0]!.messages = [];
    await sync(HOUR, { full: true });
    expect((await state()).aside).toEqual([]);
    expect(Object.keys(await pages())).toEqual(['slack/cgeneral01/2026-06-13']);
  });

  here('a day of which Slack dropped the older part keeps it, with the notes the owner added; what someone deletes goes', async () => {
    const fake = workspace(say(NOW - 3 * DAY, 'Oldest.'), say(NOW - 3 * DAY + HOUR, 'Second.'), say(NOW - HOUR, 'A slip.'));
    const { source, sync, pages } = await added(fake);
    await sync();
    const slug = 'slack/cgeneral01/2026-06-12', { page, revision } = (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
    const header = Object.entries({ type: page.type, title: page.title, ...page.frontmatter }).map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`).join('');
    await submitPageMutation({ engine, sourceId: source.id, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never,
      { operation: 'put_page', params: { slug, expected_revision: revision, content: `---\n${header}---\n\n${page.compiled_truth}\n\nI called her about it.\n` } } as never);
    fake.hiddenBefore = (NOW - 3 * DAY + 1) / 1000;
    fake.channels[1]!.messages[1]!.text = 'Second, corrected.';
    fake.channels[1]!.messages.pop();
    for (const hours of [1, 2, 30]) await sync(hours * HOUR);
    const now = await pages();
    for (const text of ['Oldest.', 'Second, corrected.', 'I called her about it.']) expect(now[slug]!.split(text)).toHaveLength(2);
    expect(Object.keys(now)).toEqual([slug, 'slack/dalice0001/2026-06-14']);
    fake.hiddenBefore = NOW / 1000;
    for (const hours of [31, 32]) await sync(hours * HOUR);
    expect(await pages()).toEqual(now);
  });
});
