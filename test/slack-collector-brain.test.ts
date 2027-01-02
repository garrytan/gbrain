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
import { listOwedFactsSql } from '../src/core/engine-sql/facts-owed.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { connectorWaitBudget } from '../src/core/persistence/connector-sync.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';
import { isChronicleEligible } from '../src/core/chronicle/eligibility.ts';
import { ALLOWED_TYPES, conversationFactsEligibleSql, pageTypesForAllowed } from '../src/core/facts/conversation-types.ts';
import { isFactsBackstopEligible } from '../src/core/facts/eligibility.ts';
import { upsertFactRow } from '../src/core/facts-fence.ts';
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

  here('no model is paid to read a page: not when it is saved or changes, not in the nightly reading, not for atoms', async () => {
    const long = 'The pilot with Acme starts on February 3, and Widget Co wants forty seats to begin with. '.repeat(8);
    const fake = workspace(say(NOW - 2 * DAY, long), say(NOW - HOUR, long));
    const { source, sync, pages } = await added(fake);
    const facts = { noExtract: false, noEmbed: true };
    const queued = async () => (await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM minion_jobs WHERE data->>'sourceId'=$1`, [source.id]))[0]!.n;
    await sync(0, facts);
    fake.channels[1]!.messages.push(say(NOW, 'One more for today.'));
    await sync(HOUR, facts);
    expect(JSON.stringify(await pages())).toContain('One more for today.');
    expect(await queued()).toBe(0);
    expect(await listOwedFactsSql(engine, source.id, 50)).toEqual([]);

    const readers = async () => {
      const stored = await Promise.all(Object.keys(await pages()).filter(slug => slug.includes('general')).map(async slug => (await engine.getPage(slug, { sourceId: source.id }))!));
      expect(stored).toHaveLength(2);
      return { saved: stored.filter(page => isFactsBackstopEligible(page.slug, page).ok).length, chronicle: stored.filter(page => isChronicleEligible({ ...page, body: page.compiled_truth }).ok).length,
        atoms: (await discoverExtractablePages(engine, source.id)).length,
        nightly: (await engine.executeRaw(`SELECT slug FROM pages p WHERE p.source_id=$2 AND p.slug LIKE '%general%' AND ${conversationFactsEligibleSql('p', '$1', false)}`, [pageTypesForAllowed(ALLOWED_TYPES), source.id])).length };
    };
    expect(await readers()).toEqual({ saved: 0, chronicle: 0, atoms: 0, nightly: 0 });
    if (managed) return;
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'facts_backstop' - 'extract_atoms' - 'conversation_parseable' WHERE source_id=$1`, [source.id]);
    expect(await readers()).toEqual({ saved: 2, chronicle: 0, atoms: 2, nightly: 2 });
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

  const rewrite = async (source: { id: string }, slug: string, to: (body: string) => string) => {
    const { page, revision } = (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
    await submitPageMutation({ engine, sourceId: source.id, config: { engine: engine.kind }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never,
      { operation: 'put_page', params: { slug, expected_revision: revision, content: serializePageToMarkdown({ ...page, compiled_truth: to(page.compiled_truth) }, []) } } as never);
  };

  here('a day whose messages were all deleted leaves the brain, also when everything is read again; what the owner wrote on its page stays', async () => {
    for (const full of [false, true]) {
      const fake = workspace(say(NOW - 9 * DAY, 'Something older.'), say(NOW - 3 * DAY, 'The door code is 4471.'), say(NOW - 2 * DAY, 'Sent to the wrong channel.'), say(NOW - HOUR, 'Today.'));
      const { source, sync, pages } = await added(fake), noted = 'slack/cgeneral01/2026-06-12', bare = 'slack/cgeneral01/2026-06-13';
      await sync();
      await rewrite(source, noted, body => `${body}\n\nAsk Bob about the door.`);
      fake.channels[1]!.messages.splice(1, 2);
      for (const hours of [1, 2, 30]) {
        await sync(hours * HOUR, { full });
        const now = await pages();
        expect(now[bare]).toBeUndefined();
        expect(now[noted]?.split('Ask Bob about the door.')).toHaveLength(2);
        expect(now[noted]).not.toContain('4471');
        expect(now[noted]).not.toContain('Alice');
        expect((await engine.getPage(noted, { sourceId: source.id }))!.frontmatter.visibility).toBe('private');
        for (const text of ['Something older.', 'Today.', 'harbour ledger']) expect(JSON.stringify(now)).toContain(text);
      }
      expect(await sync(31 * HOUR)).toMatchObject({ status: 'up_to_date' });
      fake.channels[1]!.messages.push(say(NOW - 3 * DAY + HOUR, 'Here after all.'));
      await sync(32 * HOUR, { full: true });
      const back = (await pages())[noted]!;
      for (const text of ['Here after all.', 'Ask Bob about the door.']) expect(back.split(text)).toHaveLength(2);
      expect(back).not.toContain('This was deleted');
    }
  });

  here('a day whose page a killed sync saved follows Slack too: a deleted message goes, and what the owner wrote there stays', async () => {
    const fake = workspace(say(NOW - 2 * DAY, 'Something older.')), { messages } = fake.channels[1]!;
    const { source, sync, pages } = await added(fake), [bare, noted, kept] = ['2026-06-16', '2026-06-17', '2026-06-18'].map(day => `slack/cgeneral01/${day}`) as [string, string, string];
    await sync();
    const positions = () => engine.executeRaw<{ op: string; fingerprint: string; keys: string }>(`SELECT op, fingerprint, completed_keys::text AS keys FROM op_checkpoints WHERE completed_keys::text LIKE '%CGENERAL01%'`);
    const before = await positions();
    expect(before.length).toBeGreaterThan(0);
    messages.push(say(NOW + DAY, 'Sent to the wrong channel.'), say(NOW + 2 * DAY, 'The door code is 4471.'), say(NOW + 3 * DAY - HOUR, 'This one stays.'));
    await sync(3 * DAY);
    for (const [slug, text] of [[bare, 'wrong channel'], [noted, '4471'], [kept, 'This one stays.']] as const) expect((await pages())[slug]).toContain(text);
    await rewrite(source, noted, body => `${body}\n\nAsk Bob about the door.`);
    // A killed sync leaves its pages, and the position from before them.
    for (const { op, fingerprint, keys } of before) await engine.executeRaw('UPDATE op_checkpoints SET completed_keys=$3::text::jsonb WHERE op=$1 AND fingerprint=$2', [op, fingerprint, keys]);
    messages.splice(1, 2);
    for (const hours of [1, 30]) {
      await sync(3 * DAY + hours * HOUR);
      const now = await pages();
      expect(now[bare]).toBeUndefined();
      expect(now[noted]?.split('Ask Bob about the door.')).toHaveLength(2);
      expect(now[noted]).not.toContain('4471');
      for (const text of ['Something older.', 'This one stays.', 'harbour ledger']) expect(JSON.stringify(now)).toContain(text);
    }
    expect(await sync(3 * DAY + 31 * HOUR)).toMatchObject({ status: 'up_to_date' });
  });

  here('a page that an editor laid out anew loses nothing when Slack drops its messages', async () => {
    const start = NOW - 3 * DAY, slug = 'slack/cgeneral01/2026-06-12', said = ['Agenda for Friday:', '- budget', '- hiring', 'Fine by me.'];
    for (const laidOut of [(body: string) => body.replace('\n- budget', '\n\n- budget'), (body: string) => body.replaceAll('\n', '\r\n'), (body: string) => body.replace(/^(?=\*\*Alice)/gm, '  ')]) {
      const fake = workspace(say(start, said.slice(0, 3).join('\n')), say(start + HOUR, said[3]!), say(start + 2 * DAY, 'Later.'));
      const { source, sync, pages } = await added(fake);
      await sync();
      await rewrite(source, slug, laidOut);
      for (const [hours, hidden] of [[1, start + HOUR / 2], [2, start + DAY], [30, start + DAY]] as const) {
        fake.hiddenBefore = hidden / 1000;
        await sync(hours * HOUR, { full: hours === 2 });
        for (const text of said) expect((await pages())[slug]!.split(text)).toHaveLength(2);
      }
    }
  });

  here('a take, a tag, a fact or a title that somebody gave a day keeps its page when its messages are all deleted', async () => {
    for (const what of ['take', 'tag', 'fact', 'title'] as const) {
      const fake = workspace(say(NOW - 9 * DAY, 'Something older.'), say(NOW - 3 * DAY, 'The door code is 4471.'), say(NOW - HOUR, 'Today.'));
      const { source, sync, pages } = await added(fake), slug = 'slack/cgeneral01/2026-06-12';
      const ctx = { engine, sourceId: source.id, config: { engine: engine.kind, embedding_disabled: true }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
      await sync();
      if (what === 'tag') await submitPageMutation(ctx, { operation: 'add_tag', params: { slug, tag: 'locks' } } as never);
      else if (what === 'take') await submitPageMutation(ctx, { operation: 'takes_add', params: { slug, claim: 'The lock should be changed', kind: 'take', holder: 'brain', weight: 0.7 } } as never);
      else if (what === 'title') {
        const { page, revision } = (await engine.readPageSnapshot(slug, { sourceId: source.id }))!;
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug, expected_revision: revision, content: serializePageToMarkdown({ ...page, title: 'The lock should be changed' }, []) } } as never);
      } else await rewrite(source, slug, body => upsertFactRow(body, { claim: 'The lock should be changed', kind: 'fact', confidence: 1, visibility: 'private', notability: 'medium', source: 'Olive' } as never).body);
      fake.channels[1]!.messages.splice(1, 1);
      for (const hours of [1, 2, 30]) {
        await sync(hours * HOUR, { full: hours === 2 });
        const page = (await pages())[slug];
        expect(page).toContain('This was deleted');
        expect(page).not.toContain('4471');
        if (what === 'tag') expect(await engine.getTags(slug, { sourceId: source.id })).toEqual(['locks']);
        else expect(page!.split('The lock should be changed')).toHaveLength(2);
        if (what === 'take') expect(await engine.executeRaw('SELECT t.claim, t.active FROM takes t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1 AND p.slug = $2', [source.id, slug])).toEqual([{ claim: 'The lock should be changed', active: true }]);
      }
    }
  });

  here('messages that are skipped later still follow Slack: an answer below one is corrected and deleted, and so is the message', async () => {
    const app = (when: number, text: string, more: Partial<FakeSlackMessage> = {}) => say(when, text, { user: undefined, subtype: 'bot_message', bot_id: 'BDEPLOY001', ...more });
    const fake = workspace(say(NOW - 30 * DAY, 'Long ago.'), app(NOW - 2 * DAY, 'Build one.', { replies: [say(NOW - 2 * DAY + HOUR, 'Works for me.'), say(NOW - 2 * DAY + 2 * HOUR, 'The key is under the mat.')] }), say(NOW - 2 * DAY + 3 * HOUR, 'Lunch?'));
    const { source, sync, pages } = await added(fake, { skip: 'none' }), slug = 'slack/cgeneral01/2026-06-13', build = fake.channels[1]!.messages[1]!;
    await sync();
    await addCollectorSource(engine, { ...source, sourceId: source.id, settings: { skip: ['channel_join', 'bot_message'] } }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
    await sync(HOUR);
    for (const text of ['Build one.', 'Works for me.', 'under the mat', 'Lunch?']) expect((await pages())[slug]).toContain(text);
    build.replies!.pop();
    await sync(2 * HOUR);
    expect((await pages())[slug]).not.toContain('under the mat');
    for (const text of ['Build one.', 'Works for me.', 'Lunch?']) expect((await pages())[slug]).toContain(text);
    build.replies![0]!.text = 'Broken for me.';
    await sync(30 * HOUR);
    expect((await pages())[slug]).toContain('Broken for me.');
    expect((await pages())[slug]).not.toContain('Works for me.');
    fake.channels[1]!.messages.splice(1, 1);
    await sync(31 * HOUR);
    expect((await pages())[slug]).not.toMatch(/Build one|Broken for me/);
    expect((await pages())[slug]).toContain('Lunch?');
  });

  for (const why of ['Slack dropped it', 'the owner skips it since'] as const) here(`what the owner takes off a page or corrects there stays so when the day is made again, while ${why}`, async () => {
    for (const edit of ['line', 'correction', 'all'] as const) {
      const start = NOW - 3 * DAY, slug = 'slack/cgeneral01/2026-06-12', isSkipped = why !== 'Slack dropped it';
      const old = isSkipped ? { user: undefined, subtype: 'bot_message', bot_id: 'BDEPLOY001' } : {};
      const fake = workspace(say(start, 'Good morning.', old), say(start + HOUR, 'The door code is 4471.\nIt changes in July.', old), say(start + 2 * HOUR, 'See you on Friday.'));
      const { source, sync, pages } = await added(fake, { skip: 'none' });
      const without = (words: RegExp) => (body: string) => body.split('\n').filter(line => !words.test(line)).join('\n');
      await sync();
      if (isSkipped) await addCollectorSource(engine, { ...source, sourceId: source.id, settings: { skip: ['channel_join', 'bot_message'] } }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
      else fake.hiddenBefore = (start + HOUR + 1) / 1000;
      await sync(HOUR);
      expect((await pages())[slug]).toContain('4471');
      await rewrite(source, slug, body => `${edit === 'correction' ? body.replace('4471', '9900') : without(edit === 'line' ? /4471|July/ : /4471|July|Good morning|Friday/)(body)}\n\nAsk Bob about the door.`);
      fake.channels[1]!.messages.push(say(start + 3 * HOUR, 'One more thing.'));
      for (const [hours, full] of [[2, false], [30, false], [31, true]] as const) {
        await sync(hours * HOUR, { full });
        const now = (await pages())[slug]!;
        expect(now).not.toContain('4471');
        expect(now.split('The door code is 9900.')).toHaveLength(edit === 'correction' ? 2 : 1);
        expect(now.includes('It changes in July.')).toBe(edit === 'correction');
        expect(now.includes('Good morning.')).toBe(edit !== 'all');
        for (const text of ['See you on Friday.', 'One more thing.', 'Ask Bob about the door.']) expect(now.split(text)).toHaveLength(2);
      }
      if (isSkipped) continue;
      if (edit === 'all') await rewrite(source, slug, without(/Friday|One more thing/));
      const before = (await pages())[slug];
      fake.hiddenBefore = NOW / 1000;
      for (const hours of [32, 33]) await sync(hours * HOUR);
      expect((await pages())[slug]).toBe(before);
    }
  });

  here('a page that the owner changed still follows Slack, message by message, also within a minute and below a message that was taken off', async () => {
    const app = (when: number, text: string, more: Partial<FakeSlackMessage> = {}) => say(when, text, { user: undefined, subtype: 'bot_message', bot_id: 'BDEPLOY001', ...more });
    const start = NOW - 3 * DAY, slug = 'slack/cgeneral01/2026-06-12', without = (words: RegExp) => (body: string) => body.split('\n').filter(line => !words.test(line)).join('\n');
    const ready = async (...messages: FakeSlackMessage[]) => {
      const fake = workspace(say(NOW - 30 * DAY, 'Long ago.'), ...messages), one = await added(fake, { skip: 'none' });
      await one.sync();
      await addCollectorSource(engine, { ...one.source, sourceId: one.source.id, settings: { skip: ['channel_join', 'bot_message'] } }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
      await one.sync(HOUR);
      const day = fake.channels[1]!.messages, edit = (to: (body: string) => string) => rewrite(one.source, slug, to), body = async () => (await one.pages())[slug];
      return { ...one, day, edit, body };
    };
    const gone = await ready(app(start, 'Build one.'), say(start + HOUR, 'The door code is 4471.'));
    await gone.edit(without(/Build one/));
    gone.day.pop();
    await gone.sync(2 * HOUR);
    expect(await gone.body()).toBeUndefined();

    for (const isAppFirst of [true, false]) {
      const [first, second] = [start, start + 20_000], lunch = say(isAppFirst ? second : first, 'Lunch at noon today?'), build = app(isAppFirst ? first : second, 'Build one is out now.');
      const both = await ready(...isAppFirst ? [build, lunch] : [lunch, build]);
      await both.edit(body => isAppFirst ? without(/Build one/)(body).replace('noon', 'one') : without(/Lunch/)(body).replace('out now', 'broken'));
      both.day.push(say(start + 2 * HOUR, 'One more thing.'));
      for (const hours of [2, 3, 30]) {
        await both.sync(hours * HOUR, { full: hours === 3 });
        const messages = (await both.body())!.split('## Notes')[0]!;
        expect(messages.split('Lunch at noon today?')).toHaveLength(2);
        expect((await both.body())!.split('Build one is broken.')).toHaveLength(isAppFirst ? 1 : 2);
        expect(messages).not.toMatch(/Build one|BDEPLOY001/);
      }
    }

    const thread = await ready(app(start, 'Build one.', { replies: [say(start + HOUR, 'Works for me.'), say(start + 2 * HOUR, 'For me too.')] }), say(start + 3 * HOUR, 'Lunch?'));
    await thread.edit(without(/Build one/));
    for (const hours of [2, 3, 30, 31]) {
      thread.day.push(say(start + hours * 60_000, `Word ${hours}.`));
      await thread.sync(hours * HOUR, { full: hours === 31 });
      for (const text of ['Works for me.', 'For me too.', 'Lunch?', '(message deleted)']) expect((await thread.body())!.split(text)).toHaveLength(2);
      expect(await thread.body()).not.toContain('Build one.');
    }
    thread.day[1]!.replies!.length = 0;
    await thread.sync(32 * HOUR, { full: true });
    expect(await thread.body()).not.toMatch(/Works for me|For me too|message deleted/);

    const lines = await ready(app(start, 'Build one.\nThanks!'), say(start + HOUR, 'Lunch?\nThanks!'), app(start + 2 * HOUR, 'The key is 4471.\nBring a torch.'));
    await lines.edit(body => without(/Build one|4471/)(body).replace('Thanks!\n', ''));
    lines.day.push(say(start + 3 * HOUR, 'One more thing.'));
    for (const hours of [2, 3]) {
      await lines.sync(hours * HOUR, { full: hours === 3 });
      for (const text of ['Thanks!', 'Bring a torch.', 'BDEPLOY001']) expect((await lines.body())!.split(text)).toHaveLength(2);
      expect(await lines.body()).not.toMatch(/Build one|4471/);
    }
  });

  here('a start given as a day begins at midnight in the source\'s time zone, also when the zone was given before', async () => {
    const fake = workspace(say(Date.parse('2026-06-09T14:30:00Z'), 'Still the ninth in Tokyo.'), say(Date.parse('2026-06-09T15:30:00Z'), 'Early on the tenth in Tokyo.'));
    const { source, sync, pages } = await added(fake, { timezone: 'Asia/Tokyo', start: 'now' });
    const { settings } = await slackPersonSpec({ account: String(source.settings.sign_in), start: '2026-06-10' }, { fetchImpl: slackFetch(fake), log: () => {} });
    await addCollectorSource(engine, { ...source, sourceId: source.id, settings: settings! }, { slack: { everyMinutes: 15, load: async () => slackCollector } });
    await sync();
    const all = JSON.stringify(await pages());
    expect(all).toContain('Early on the tenth in Tokyo.');
    expect(all).not.toContain('Still the ninth in Tokyo.');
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
