/**
 * Slack source kind on a managed brain (persistence enabled): the coordinator
 * journals each day page. A repo-less managed source records to the database
 * through the write journal (a receipt per page); a channel that becomes
 * private re-publishes its pages private through the journal; a Git-recorded
 * managed source without a bound checkout refuses instead of writing to the
 * database alone.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { createConnectorFixture, options, settleConnectorWrites, withPausedOwnerBudget } from './helpers/connector-fixture.ts';
import { slackFetch, slackTs, type FakeSlack, slackTestToken } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer, startPersistenceConsumer } from '../src/core/persistence/service.ts';

const { engines, env, setup, teardown, boundSource } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const DAY = 86_400_000;
const NOW = Date.now();
const workspace = (): FakeSlack => ({ teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [
  { id: 'CGENERAL01', name: 'general', messages: [{ ts: slackTs(NOW - DAY), user: 'UALICE0001', text: 'Managed day one.' }, { ts: slackTs(NOW - 2 * DAY), user: 'UALICE0001', text: 'Managed day two.' }] }] });
const api = (fake: FakeSlack) => slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0 });

async function managedSource(engine: BrainEngine, id: string, config: Record<string, unknown>) {
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)', [id, JSON.stringify(config)]);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
}
const livePages = (engine: BrainEngine, id: string) => engine.executeRaw<{ slug: string; visibility: string | null }>(
  `SELECT slug, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug`, [id]);

test('managed repo-less: each day page is written through the journal with a receipt; a channel that becomes private re-publishes private', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', federated: false };
    await managedSource(engine, 'slack-managed', config);
    const cfg = parseSlackSourceConfig(config, '');
    const fake = workspace();
    await runSlackSync(engine, 'slack-managed', cfg, options, { api: api(fake) });
    await settleConnectorWrites(engine, 'slack-managed');
    expect((await livePages(engine, 'slack-managed')).map(r => r.visibility)).toEqual([null, null]);
    const receipts = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM persistence_requests WHERE source_id=$1 AND state='committed'`, ['slack-managed']);
    expect(receipts[0]!.n).toBeGreaterThan(0);

    fake.channels[0]!.isPrivate = true;
    await runSlackSync(engine, 'slack-managed', cfg, options, { api: api(fake) });
    await settleConnectorWrites(engine, 'slack-managed');
    expect((await livePages(engine, 'slack-managed')).map(r => r.visibility)).toEqual(['private', 'private']);
  }
}), 120_000);

test('managed: the days of a channel that becomes private are private, also while an emptied day of it is hidden', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', federated: false };
    await managedSource(engine, 'slack-managed-hidden', config);
    const cfg = parseSlackSourceConfig(config, '');
    const fake = workspace(), channel = fake.channels[0]!;
    channel.messages.push({ ts: slackTs(NOW - 40 * DAY), user: 'UALICE0001', text: 'Before the history window.' });
    const sync = async () => { await runSlackSync(engine, 'slack-managed-hidden', cfg, options, { api: api(fake) }); await settleConnectorWrites(engine, 'slack-managed-hidden'); };
    await sync();
    channel.messages.splice(1, 1);
    await sync();
    expect((await livePages(engine, 'slack-managed-hidden')).map(r => r.visibility)).toEqual([null]);
    expect(await engine.executeRaw('SELECT 1 FROM pages WHERE source_id=$1 AND deleted_at IS NOT NULL', ['slack-managed-hidden'])).toHaveLength(1);
    channel.isPrivate = true;
    await sync();
    expect((await livePages(engine, 'slack-managed-hidden')).map(r => r.visibility)).toEqual(['private']);
  }
}), 120_000);

test('managed: a workspace that deletes its messages by age keeps the pages, those of a part of a day too', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', federated: false };
    await managedSource(engine, 'slack-managed-aged', config);
    const cfg = parseSlackSourceConfig(config, '');
    const fake = workspace(), [dayOne, dayTwo] = fake.channels[0]!.messages;
    const sync = async () => { await runSlackSync(engine, 'slack-managed-aged', cfg, options, { api: api(fake) }); await settleConnectorWrites(engine, 'slack-managed-aged'); };
    const bodies = () => engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', ['slack-managed-aged']);
    dayTwo!.replies = [{ ts: slackTs(NOW - DAY - 3_600_000), user: 'UALICE0001', text: 'A reply.' }];
    await sync();
    const before = await bodies();
    expect(before).toHaveLength(2);
    Object.assign(dayTwo!, { subtype: 'tombstone', text: 'This message was deleted.' });
    await sync();
    expect(await bodies()).toEqual(before);
    fake.channels[0]!.messages = [dayOne!];
    await sync();
    expect(await bodies()).toEqual(before);
    await sync();
    expect(await bodies()).toEqual(before);
  }
}), 120_000);

test('managed: a day page that an agent saved without its header keeps its messages and the agent\'s words when Slack drops them by age', async () => withEnv(env, async () => {
  for (const engine of engines) for (const record of ['database', 'git']) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: record, federated: false };
    const bound = record === 'git' ? await boundSource(engine, config) : null, id = bound?.id ?? 'slack-managed-headerless';
    if (!bound) await managedSource(engine, id, config);
    const cfg = parseSlackSourceConfig({ ...config, ...(bound ? { s_dir: bound.dir } : {}) }, bound?.dir ?? '');
    const fake = workspace();
    fake.channels[0]!.messages.pop();
    const sync = async () => { await runSlackSync(engine, id, cfg, options, { api: api(fake) }); await settleConnectorWrites(engine, id); };
    await sync();
    await registerLocalWriter(engine, 'stdio');
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: id, remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
    const slug = (await livePages(engine, id))[0]!.slug, { revision } = await operationsByName.get_page!.handler(ctx, { slug }) as { revision: string };
    const { compiled_truth: text } = (await engine.getPage(slug, { sourceId: id }))!;
    await operationsByName.put_page!.handler(ctx, { slug, content: `${text}\n\nThe supplier confirmed by phone.`, expected_revision: revision, request_id: crypto.randomUUID() });
    await settleConnectorWrites(engine, id);
    expect((await engine.getPage(slug, { sourceId: id }))!.frontmatter.slack_channel_id).toBeUndefined();
    fake.hiddenBefore = (NOW - DAY / 2) / 1000;
    for (const _ of [1, 2]) {
      await sync();
      const now = (await engine.getPage(slug, { sourceId: id }))?.compiled_truth;
      for (const words of ['Managed day one.', 'The supplier confirmed by phone.']) expect(now?.split(words)).toHaveLength(2);
    }
  }
}), 120_000);

test('managed: what people delete leaves a page that an agent saved without its header, and what somebody takes off a page while a sync waits for Slack stays off', async () => withEnv(env, async () => {
  await Promise.all(engines.map(engine => registerLocalWriter(engine, 'stdio')));
  for (const engine of engines) for (const record of ['database', 'git']) for (const when of ['before', 'meanwhile']) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: record, federated: false };
    const bound = record === 'git' ? await boundSource(engine, config) : null, id = bound?.id ?? `slack-managed-${when}`;
    if (!bound) await managedSource(engine, id, config);
    const cfg = parseSlackSourceConfig({ ...config, ...(bound ? { s_dir: bound.dir } : {}) }, bound?.dir ?? '');
    const fake = workspace(), day = Math.floor(NOW / DAY) * DAY - 2 * DAY, channel = fake.channels[0]!;
    const say = (when: number, text: string, more: object = {}) => ({ ts: slackTs(when), user: 'UALICE0001', text, ...more });
    const thread = say(day - 2 * DAY, 'The thread begins.'), sent = say(day + DAY / 4, 'The door code is 4471.', { subtype: 'thread_broadcast', thread_ts: thread.ts });
    channel.messages = [{ ...thread, replies: [sent] }, say(day + DAY / 8, 'Good morning.'), sent, say(day + DAY / 2, 'Back at noon.')];
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: id, remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
    const slug = async () => (await livePages(engine, id)).at(-1)!.slug, body = async () => (await engine.getPage(await slug(), { sourceId: id }))!.compiled_truth;
    const save = async (text: string) => {
      const { revision } = await operationsByName.get_page!.handler(ctx, { slug: await slug() }) as { revision: string };
      await operationsByName.put_page!.handler(ctx, { slug: await slug(), content: text, expected_revision: revision, request_id: crypto.randomUUID() });
      await settleConnectorWrites(engine, id);
    };
    const serve = slackFetch(fake);
    let waiting = false;
    const sync = async () => {
      await runSlackSync(engine, id, cfg, options, { api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', sleep: async () => {}, minDelayMs: 0, fetchImpl: async (url, init) => {
        if (waiting && /[?&]oldest=0(?:\.0*)?(?:&|$)/.test(url)) { waiting = false; await save((await body()).replace(/^.*4471.*\n/m, '')); }
        return serve(url, init);
      } }) });
      await settleConnectorWrites(engine, id);
    };
    await sync();
    expect(await body()).toContain('4471');
    if (when === 'before') {
      await save(`${await body()}\n\nThe supplier confirmed by phone.`);
      channel.messages = [thread, ...channel.messages.slice(1).filter(m => m !== sent)];
    } else {
      waiting = true;
      fake.hiddenBefore = (day + DAY / 3) / 1000;
    }
    for (const _ of [1, 2]) {
      await sync();
      expect(waiting).toBe(false);
      for (const words of ['Good morning.', 'Back at noon.', ...when === 'before' ? ['The supplier confirmed by phone.'] : []]) expect((await body()).split(words)).toHaveLength(2);
      expect(await body()).not.toContain('4471');
    }
  }
}), 120_000);

test('managed: a page whose write an earlier run left behind is compared too, before a day that lost messages by age replaces it', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'git', federated: false };
    const f = await boundSource(engine, config);
    const cfg = parseSlackSourceConfig({ ...config, s_dir: f.dir }, f.dir);
    const fake = workspace(), noon = Math.floor((NOW - 3 * DAY) / DAY) * DAY + DAY / 2;
    const [morning, later] = ['Written in the morning.', 'Written at noon.'].map((text, i) => ({ ts: slackTs(noon + i * 3_600_000), user: 'UALICE0001', text }));
    fake.channels[0]!.messages = [morning!, later!];
    const state = (value: string) => engine.executeRaw('UPDATE persistence_worktrees SET state=$1 WHERE id=$2::uuid', [value, f.binding.worktree_id]);
    const sync = (client = api(fake)) => runSlackSync(engine, f.id, cfg, options, { api: client });
    await state('draining');
    expect(await withPausedOwnerBudget(() => sync())).toMatchObject({ status: 'partial', reason: 'writer_pending' });
    await disposePersistenceConsumer(engine);
    fake.channels[0]!.messages = [later!];
    const client = api(fake), history = client.history.bind(client);
    client.history = async (...args) => {
      const messages = await history(...args);
      setTimeout(() => void state('active').then(() => startPersistenceConsumer(engine, { engine: engine.kind })), 300);
      return messages;
    };
    await sync(client);
    await settleConnectorWrites(engine, f.id);
    const [page] = await engine.executeRaw<{ body: string }>('SELECT compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [f.id]);
    expect(page!.body).toContain('Written in the morning.');
  }
}), 120_000);

test('managed Git-recorded source without a bound checkout refuses the day; nothing is written database-only', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'git', s_dir: '/nonexistent/slack', canonical: 'git', federated: false };
    await managedSource(engine, 'slack-managed-git', config);
    const cfg = parseSlackSourceConfig(config, '');
    await expect(runSlackSync(engine, 'slack-managed-git', cfg, options, { api: api(workspace()) })).rejects.toMatchObject({ code: 'connector_binding_missing' });
    expect(await livePages(engine, 'slack-managed-git')).toEqual([]);
  }
}), 120_000);

test('managed: a page whose public write lands after its channel became private is private when the sync ends', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const config = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'git', federated: false };
    const f = await boundSource(engine, config);
    const cfg = parseSlackSourceConfig({ ...config, s_dir: f.dir }, f.dir);
    const fake = workspace(), noon = Math.floor((NOW - 3 * DAY) / DAY) * DAY + DAY / 2;
    const [morning, later] = ['Written in the morning.', 'Written at noon.'].map((text, i) => ({ ts: slackTs(noon + i * 3_600_000), user: 'UALICE0001', text }));
    fake.channels[0]!.messages = [morning!, later!];
    const state = (value: string) => engine.executeRaw('UPDATE persistence_worktrees SET state=$1 WHERE id=$2::uuid', [value, f.binding.worktree_id]);
    const sync = (client = api(fake)) => runSlackSync(engine, f.id, cfg, options, { api: client });
    await state('draining');
    expect(await withPausedOwnerBudget(() => sync())).toMatchObject({ status: 'partial', reason: 'writer_pending' });
    await disposePersistenceConsumer(engine);
    fake.channels[0]!.isPrivate = true;
    fake.channels[0]!.messages = [later!];
    const client = api(fake), history = client.history.bind(client);
    client.history = async (...args) => {
      const messages = await history(...args);
      setTimeout(() => void state('active').then(() => startPersistenceConsumer(engine, { engine: engine.kind })), 300);
      return messages;
    };
    await sync(client);
    await settleConnectorWrites(engine, f.id);
    const rows = await engine.executeRaw<{ body: string; visibility: string | null }>(`SELECT compiled_truth AS body, frontmatter->>'visibility' AS visibility FROM pages WHERE source_id=$1 AND deleted_at IS NULL`, [f.id]);
    expect(rows.map(r => r.visibility)).toEqual(['private']);
    expect(rows[0]!.body).toContain('Written in the morning.');
  }
}), 120_000);
