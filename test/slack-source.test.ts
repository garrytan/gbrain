/**
 * Slack channel source kind: repo-less and Git-recorded unmanaged brains.
 *
 * Synthetic Slack Web API fixtures only (test/helpers/slack-fixture.ts); no
 * network. Covers the repo-less default (record: database, no directory, no
 * file and no git command, the cursor in op_checkpoints), day pages rebuilt
 * whole with thread replies, the unchanged-day fingerprint, an edit or a
 * deletion upstream retiring the facts extracted from the page, private
 * channels, the account pin, the first-sync refusal for a channel the app
 * cannot read, a channel held later without stopping the others, the per-run
 * request cap, the rate limit recorded for the scheduler, a Git-recorded
 * brain (commit before the database row; private channels never committed; a
 * channel that became private leaving the checkout at HEAD), and a missing
 * checkout holding the day instead of writing it database-only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { options } from './helpers/connector-fixture.ts';
import { slackFetch, slackTs, type FakeSlack, slackTestToken } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { operations } from '../src/core/operations.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { runApiSourceAdd } from '../src/commands/sources-add-api.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { CONNECTOR_DB_CURSOR_OP } from '../src/core/connectors/db-cursor.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.parse('2026-06-15T12:00:00Z');
const at = (daysAgo: number, hour: number) => Date.parse(new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10) + `T${String(hour).padStart(2, '0')}:00:00Z`);
const dayOf = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString().slice(0, 10);
const USERS = { UALICE0001: { name: 'Alice Example' }, UBOB000001: { name: 'Bob Example' }, UCAROL0001: { name: 'Carol Example', deleted: true } };

const api = (fake: FakeSlack, extra: { maxRequests?: number; now?: () => number } = {}) => slackApi({ token: slackTestToken(), userAgent: 'gbrain-test',
  fetchImpl: slackFetch(fake), sleep: async () => {}, minDelayMs: 0, now: extra.now ?? (() => NOW), ...(extra.maxRequests !== undefined ? { maxRequests: extra.maxRequests } : {}) });

function workspace(teamId = 'TACME00001'): FakeSlack {
  return { teamId, users: { ...USERS }, calls: [], channels: [
    { id: 'CGENERAL01', name: 'general', messages: [
      { ts: slackTs(at(2, 9)), user: 'UALICE0001', text: 'Morning, <@UBOB000001>. The launch review is at noon.',
        replies: [{ ts: slackTs(at(2, 10)), user: 'UBOB000001', text: 'Thanks, I will bring the numbers.' }, { ts: slackTs(at(1, 8)), user: 'UCAROL0001', text: 'Late reply from the next day.' }] },
      { ts: slackTs(at(2, 15)), user: 'UBOB000001', text: 'Pricing stays monthly for now.' },
      { ts: slackTs(at(1, 11)), user: 'UALICE0001', text: 'Day two update.' },
      { ts: slackTs(at(30, 11)), user: 'UALICE0001', text: 'Too old for the history window.' },
    ] },
    { id: 'CPRIVATE01', name: 'leadership', isPrivate: true, messages: [{ ts: slackTs(at(1, 13)), user: 'UALICE0001', text: 'Private planning note.' }] },
  ] };
}

let home: string;
let engine: BrainEngine;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-slack-'));
  engine = await connectTemplateBrain(join(home, 'database'));
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

let n = 0;
async function slackSource(fake: FakeSlack, extra: Record<string, unknown> = {}, dir: string | null = null) {
  const id = `slack-${++n}`;
  const config = { kind: 'slack', s_channels: fake.channels.map(c => c.id).join(','), s_record: dir ? 'git' : 'database', ...(dir ? { s_dir: dir } : {}), federated: false, ...extra };
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify(config)]);
  return { id, cfg: parseSlackSourceConfig(config, '') };
}
const pages = (sourceId: string) => engine.executeRaw<{ slug: string; visibility: string | null; title: string; body: string; type: string }>(
  `SELECT slug, frontmatter->>'visibility' AS visibility, title, type, compiled_truth AS body FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug`, [sourceId]);
const daySlug = (channel: string, daysAgo: number) => slugifyPath(slackPagePath(channel, dayOf(daysAgo)));
async function addFact(sourceId: string, slug: string, fact: string) {
  await engine.executeRaw(`INSERT INTO facts (fact, source, source_id, source_session) VALUES ($1, 'sync:import', $2, $3)`, [fact, sourceId, connectorFactsSession(sourceId, slug)]);
}
const activeFacts = async (sourceId: string) => (await engine.executeRaw<{ fact: string }>(
  'SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [sourceId])).map(r => r.fact);
const run = (id: string, cfg: ReturnType<typeof parseSlackSourceConfig>, fake: FakeSlack, extra: { now?: number; maxRequests?: number; full?: boolean } = {}) =>
  runSlackSync(engine, id, cfg, { ...options, ...(extra.full ? { full: true } : {}) },
    { api: api(fake, { now: () => extra.now ?? NOW, ...(extra.maxRequests !== undefined ? { maxRequests: extra.maxRequests } : {}) }), now: () => extra.now ?? NOW });

const backends = testBackends();
for (const kind of backends) describe(`repo-less brain (record: database, ${kind})`, () => {
  let pglite: BrainEngine | undefined;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    if (kind !== 'postgres') return;
    pglite = engine;
    ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  afterAll(async () => { if (pglite) { await close!(); engine = pglite; } });

  test('imports one page per channel day with thread replies, no directory, file or git; the cursor lives in the database', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    expect(cfg.record).toBe('database');
    const before = readdirSync(home).sort();
    const result = await run(id, cfg, fake);
    expect(result.added).toBe(3);
    expect(readdirSync(home).sort()).toEqual(before);
    const rows = await pages(id);
    expect(rows.map(r => r.slug)).toEqual([daySlug('CGENERAL01', 2), daySlug('CGENERAL01', 1), daySlug('CPRIVATE01', 1)].sort());
    const general = rows.find(r => r.slug === daySlug('CGENERAL01', 2))!;
    expect(general.type).toBe('slack');
    expect(general.visibility).toBeNull();
    expect(general.body).toContain(`**Alice Example** (${dayOf(2)} 9:00 AM): Morning, @Bob Example. The launch review is at noon.`);
    expect(general.body).toContain(`**Bob Example** (${dayOf(2)} 10:00 AM): ↳ Thanks, I will bring the numbers.`);
    expect(general.body).toContain(`**Carol Example (deactivated)** (${dayOf(1)} 8:00 AM): ↳ Late reply from the next day.`);
    expect(general.body).not.toContain('Too old');
    expect(rows.find(r => r.slug === daySlug('CPRIVATE01', 1))!.visibility).toBe('private');
    const [cursor] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM op_checkpoints WHERE op=$1', [CONNECTOR_DB_CURSOR_OP]);
    expect(cursor!.n).toBeGreaterThan(0);

    fake.calls.length = 0;
    const again = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect(again.added + again.modified + again.deleted).toBe(0);
    expect(fake.calls.filter(c => c.startsWith('conversations.replies'))).toEqual([]);
  });

  test('a day stored before forwards were read gains the forwarded words once; other days are not read again (#13085)', async () => {
    const fake = workspace();
    const general = fake.channels[0]!;
    general.messages.push({ ts: slackTs(at(1, 12)), user: 'UBOB000001', text: '' });
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    const slug = daySlug('CGENERAL01', 1);
    const body = async () => (await pages(id)).find(r => r.slug === slug)!.body;
    fake.users.UDORA00001 = { name: 'Dora Example' };
    const forward = (text: string) => { general.messages.at(-1)!.attachments = [{ is_share: true, author_id: 'UDORA00001', author_name: 'dora', text, ts: slackTs(at(4, 9)) }]; };
    forward('Contract signed by Acme Example.');
    fake.calls.length = 0;
    const first = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect([first.added, first.modified, first.deleted]).toEqual([0, 1, 0]);
    expect(await body()).toContain(`**Dora Example** (${dayOf(1)} 12:00 PM): ↪ (forwarded by Bob Example, written ${dayOf(4)} 9:00 AM) Contract signed by Acme Example.`);
    expect(fake.calls.filter(c => c.startsWith('conversations.replies'))).toEqual([]);
    const again = await run(id, cfg, fake, { now: NOW + 120_000 });
    expect(again.added + again.modified + again.deleted).toBe(0);
    await addFact(id, slug, 'The contract is signed');
    forward('Contract declined by Acme Example.');
    expect((await run(id, cfg, fake, { now: NOW + 180_000 })).modified).toBe(1);
    expect(await body()).toContain('Contract declined by Acme Example.');
    expect(await activeFacts(id)).toEqual([]);
  });

  test('an edit upstream rebuilds the day and retires its facts; a day emptied upstream is deleted and its facts retired', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    const edited = daySlug('CGENERAL01', 2);
    const emptied = daySlug('CGENERAL01', 1);
    await addFact(id, edited, 'Pricing stays monthly');
    await addFact(id, emptied, 'Day two had an update');
    const general = fake.channels[0]!;
    general.messages[1] = { ...general.messages[1]!, text: 'Pricing moves to annual plans.', edited: { ts: slackTs(NOW) } };
    general.messages.splice(2, 1);
    general.messages[0]!.replies!.splice(1, 1);
    const result = await run(id, cfg, fake, { now: NOW + 3_600_000 });
    expect(result.modified).toBe(1);
    expect(result.deleted).toBe(1);
    expect(await activeFacts(id)).toEqual([]);
    const rows = await pages(id);
    expect(rows.map(r => r.slug)).not.toContain(emptied);
    expect(rows.find(r => r.slug === edited)!.body).toContain('Pricing moves to annual plans. _(edited)_');
  });

  test('a token for another workspace is refused before anything is imported', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    const count = (await pages(id)).length;
    const other = workspace('TOTHER0001');
    other.channels[0]!.messages.push({ ts: slackTs(at(0, 9)), user: 'UALICE0001', text: 'From the other workspace.' });
    await expect(run(id, cfg, other, { now: NOW + 60_000 })).rejects.toMatchObject({ code: 'connector_account_changed' });
    expect(await pages(id)).toHaveLength(count);
  });

  test('the first sync refuses a channel the app was not invited to, with the fix; nothing is imported', async () => {
    const fake = workspace();
    fake.channels.push({ id: 'CNOTJOIN01', name: 'random', member: false, messages: [] });
    const { id, cfg } = await slackSource(fake);
    const error = await run(id, cfg, fake).catch(e => e);
    expect(error).toMatchObject({ code: 'connector_access_denied' });
    expect(String(error.suggestion)).toContain('/invite');
    expect(await pages(id)).toEqual([]);
  });

  test('a channel the app later loses is held while the other channels keep syncing', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    fake.channels[1]!.member = false;
    fake.channels[0]!.messages.push({ ts: slackTs(NOW - 3_600_000), user: 'UBOB000001', text: 'Fresh message after the kick.' });
    const result = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect(result.status).toBe('partial');
    expect(result.added).toBe(1);
    expect((await pages(id)).map(r => r.slug)).toContain(daySlug('CGENERAL01', 0));
  });

  test('the per-run request cap stops the run partial; the next run finishes the same window', async () => {
    const fake = workspace();
    fake.pageSize = 1;
    const { id, cfg } = await slackSource(fake);
    const first = await run(id, cfg, fake, { maxRequests: 6 });
    expect(first.status).toBe('partial');
    const second = await run(id, cfg, fake, { now: NOW + 60_000 });
    expect(second.status).not.toBe('partial');
    expect((await pages(id)).length).toBe(3);
  });

  test('a rate limit stops the run with rate_limited and records when Slack resets', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    fake.rateLimited = true;
    await expect(run(id, cfg, fake)).rejects.toMatchObject({ code: 'rate_limited' });
    const [row] = await engine.executeRaw<{ keys: Array<{ retry_at: string }> }>(`SELECT completed_keys AS keys FROM op_checkpoints WHERE op='connector-rate-limit' AND fingerprint=$1`, [id]);
    expect(Date.parse(row!.keys[0]!.retry_at)).toBe(NOW + 600_000);
  });

  test('a channel that becomes private re-stamps its older pages private, even days Slack no longer returns', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    await run(id, cfg, fake, { now: NOW + 10 * DAY });
    const general = fake.channels[0]!;
    general.isPrivate = true;
    general.messages = [];
    const result = await run(id, cfg, fake, { now: NOW + 11 * DAY });
    expect(result.deleted).toBe(0);
    const rows = await pages(id);
    expect(rows.map(r => r.slug)).toEqual([daySlug('CGENERAL01', 2), daySlug('CGENERAL01', 1), daySlug('CPRIVATE01', 1)].sort());
    expect(rows.map(r => r.visibility)).toEqual(['private', 'private', 'private']);
    expect(rows.find(r => r.slug === daySlug('CGENERAL01', 2))!.body).toContain('Pricing stays monthly for now.');
  });

  test('a page that an agent saved without its header becomes private with its channel, and keeps its text', async () => {
    await registerLocalWriter(engine, 'stdio');
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const call = (name: string, id: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({ ...ctx, sourceId: id } as never, { ...params, source_id: id }) as Promise<{ revision: string }>;
    const slug = daySlug('CGENERAL01', 2);
    for (const isAgedOut of [true, false]) {
      const fake = workspace(), { id, cfg } = await slackSource(fake), later = NOW + (isAgedOut ? 60_000 : 10 * DAY);
      await run(id, cfg, fake);
      if (isAgedOut) fake.hiddenBefore = at(1, 0) / 1000;
      await run(id, cfg, fake, { now: later });
      const { revision } = await call('get_page', id, { slug }), text = (await engine.getPage(slug, { sourceId: id }))!.compiled_truth;
      await call('put_page', id, { slug, content: `${text}\n\nThe supplier confirmed by phone.`, expected_revision: revision, request_id: crypto.randomUUID() });
      expect((await engine.getPage(slug, { sourceId: id }))!.frontmatter.slack_channel_id).toBeUndefined();
      fake.channels[0]!.isPrivate = true;
      await run(id, cfg, fake, { now: later + 60_000 });
      const page = (await pages(id)).find(r => r.slug === slug)!;
      expect({ isAgedOut, visibility: page.visibility }).toEqual({ isAgedOut, visibility: 'private' });
      for (const words of ['Pricing stays monthly for now.', 'The supplier confirmed by phone.']) expect(page.body).toContain(words);
    }
  });

  test('a day hidden before its channel became private is private too, also for an agent that asks for deleted pages', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    const general = fake.channels[0]!, slug = daySlug('CGENERAL01', 2);
    general.messages = general.messages.filter(m => !m.ts.startsWith(String(at(2, 9) / 1000)) && !m.ts.startsWith(String(at(2, 15) / 1000)));
    await run(id, cfg, fake, { now: NOW + 60_000 });
    const hidden = () => engine.executeRaw('SELECT frontmatter->>$3 AS visibility, deleted_at IS NOT NULL AS hidden FROM pages WHERE source_id=$1 AND slug=$2', [id, slug, 'visibility']);
    expect(await hidden()).toEqual([{ visibility: null, hidden: true }]);
    general.isPrivate = true;
    await run(id, cfg, fake, { now: NOW + 120_000 });
    expect(await hidden()).toEqual([{ visibility: 'private', hidden: true }]);
    const get = operations.find(o => o.name === 'get_page')!;
    const asked = await Promise.resolve(get.handler({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: id, remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} },
      auth: { clientId: 'agent-example', scopes: ['read'], sourceId: id } } as never, { slug, source_id: id, include_deleted: true })).catch(error => (error as { code?: string }).code);
    expect(asked).toBe('page_not_found');
  });

  test('switching the source to private re-stamps pages older than the history window', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    await run(id, cfg, fake, { now: NOW + 10 * DAY });
    await run(id, { ...cfg, privateOnly: true }, fake, { now: NOW + 20 * DAY });
    expect((await pages(id)).map(r => r.visibility)).toEqual(['private', 'private', 'private']);
  });

  /** A channel with one message a day, in a workspace that shows only the last `keepDays` days. Syncs every six hours for three weeks. */
  async function threeWeeks(keepDays: number) {
    const fake = workspace();
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages: [] }];
    const { id, cfg } = await slackSource(fake);
    const steps = Array.from({ length: 21 * 4 }, (_, i) => NOW + i * 6 * HOUR);
    for (const now of steps) {
      if ((now - NOW) % DAY === 0) fake.channels[0]!.messages.push({ ts: slackTs(now - HOUR), user: 'UALICE0001', text: `Note of day ${(now - NOW) / DAY}.` });
      fake.hiddenBefore = (now - keepDays * DAY) / 1000;
      await run(id, cfg, fake, { now });
      if (now === NOW) await addFact(id, daySlug('CGENERAL01', 0), 'The first note was read');
    }
    return { id, cfg, fake, now: steps.at(-1)! };
  }

  for (const keepDays of [2, 7, 8, 30]) test(`a workspace that deletes its messages after ${keepDays} days keeps every page and its facts`, async () => {
    const { id } = await threeWeeks(keepDays);
    const rows = await pages(id);
    expect(rows.map(r => /Note of day \d+/.exec(r.body)?.[0])).toEqual(Array.from({ length: 21 }, (_, i) => `Note of day ${i}`));
    expect(await activeFacts(id)).toEqual(['The first note was read']);
  }, 120_000);

  test('a day that aged out is asked about once, and --full leaves it as it is too', async () => {
    const { id, cfg, fake, now } = await threeWeeks(7);
    const asked = async (extra: { full?: boolean }) => {
      fake.calls.length = 0;
      const result = await run(id, cfg, fake, { now: now + 60_000, ...extra });
      expect([result.added, result.modified, result.deleted]).toEqual([0, 0, 0]);
      return fake.calls.filter(c => c.startsWith('conversations.history')).length;
    };
    expect(await asked({})).toBe(1);
    await asked({ full: true });
    expect(await pages(id)).toHaveLength(21);
  }, 120_000);

  test('a day of which Slack deleted only the older part by age keeps all its messages, read for the first time after an upgrade or with --full', async () => {
    for (const full of [false, true]) {
      const fake = workspace();
      fake.channels = fake.channels.slice(0, 1);
      const general = fake.channels[0]!;
      general.messages.splice(3, 1);
      const { id, cfg } = await slackSource(fake);
      await run(id, cfg, fake);
      const slug = daySlug('CGENERAL01', 2);
      const before = (await pages(id)).find(r => r.slug === slug)!.body;
      general.messages[1]!.edited = { ts: slackTs(NOW) };
      fake.hiddenBefore = at(2, 12) / 1000;
      const result = await run(id, cfg, fake, { now: NOW + HOUR, full });
      expect([result.added, result.deleted]).toEqual([0, 0]);
      expect((await pages(id)).find(r => r.slug === slug)!.body).toBe(before.replace('for now.', 'for now. _(edited)_'));
    }
  });

  test('a thread whose first message aged out and left only its place stays whole, and so does one that lost its older reply', async () => {
    for (const lost of ['first', 'reply'] as const) {
      const fake = workspace();
      fake.channels = fake.channels.slice(0, 1);
      const general = fake.channels[0]!;
      const thread = general.messages[0]!;
      if (lost === 'reply') Object.assign(thread, { subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.' });
      general.messages = [thread];
      const { id, cfg } = await slackSource(fake);
      await run(id, cfg, fake);
      const [before] = await pages(id);
      if (lost === 'first') Object.assign(thread, { subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.' });
      else thread.replies!.shift();
      const late = { ts: slackTs(NOW), user: 'UBOB000001', text: 'A late reply.' };
      thread.replies!.push(late);
      const result = await run(id, cfg, fake, { now: NOW + HOUR });
      expect([result.added, result.deleted]).toEqual([0, 0]);
      expect((await pages(id))[0]!.body).toBe(`${before!.body.replace('**Messages:** 3', '**Messages:** 4')}\n**Bob Example** (${dayOf(0)} 12:00 PM): ↳ A late reply.`);
    }
  });

  test('a day that lost its older messages by age still takes what was written, corrected and answered later, and --full changes nothing', async () => {
    const fake = workspace();
    fake.channels = fake.channels.slice(0, 1);
    const say = (hour: number, text: string, user = 'UALICE0001') => ({ ts: slackTs(at(2, hour)), user, text });
    const question = { ...say(10, 'Who orders the boxes?\n\nBy noon, please.'), replies: [{ ...say(11, 'I can.', 'UBOB000001') }] };
    const noon = say(12, 'The price is 14.');
    fake.channels[0]!.messages = [say(9, 'Good morning.'), question, noon];
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake, { now: at(2, 13) });
    Object.assign(question, { subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.' });
    question.replies.push(say(15, 'Done.', 'UBOB000001'));
    Object.assign(noon, { text: 'The price is 14.50.' });
    fake.channels[0]!.messages = [question, noon, say(16, 'Alice signs on Monday.')];
    const now = at(-5, 9) + HOUR / 2;
    expect((await run(id, cfg, fake, { now })).modified).toBe(1);
    const [page] = await pages(id);
    expect(page!.body.split('\n').slice(4)).toEqual([
      `**Alice Example** (${dayOf(2)} 9:00 AM): Good morning.`,
      `**Alice Example** (${dayOf(2)} 10:00 AM): Who orders the boxes?`, 'By noon, please.',
      `**Bob Example** (${dayOf(2)} 11:00 AM): ↳ I can.`, `**Bob Example** (${dayOf(2)} 3:00 PM): ↳ Done.`,
      `**Alice Example** (${dayOf(2)} 12:00 PM): The price is 14.50.`, `**Alice Example** (${dayOf(2)} 4:00 PM): Alice signs on Monday.`]);
    expect(page!.body).toContain('**Messages:** 6');
    for (const full of [false, true]) expect((await run(id, cfg, fake, { now: now + 60_000, full })).modified).toBe(0);
    fake.channels[0]!.messages = [];
    await run(id, cfg, fake, { now: now + 2 * HOUR });
    expect((await pages(id))[0]!.body).toBe(page!.body);
  });

  test('a message that becomes a day old during the sync, and ages out then, keeps its page', async () => {
    const fake = workspace();
    fake.channels = Array.from({ length: 6 }, (_, i) => ({ id: `CMINUTE00${i}`, name: `minute-${i}`, messages: [{ ts: slackTs(NOW), user: 'UALICE0001', text: `Note ${i}.` }] }));
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake, { now: NOW + HOUR });
    fake.calls.length = 0;
    const now = () => NOW + DAY - 60_000 + fake.calls.length * 10_000;
    const serve = slackFetch(fake);
    await runSlackSync(engine, id, cfg, options, { now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', sleep: async () => {}, minDelayMs: 0, now,
      fetchImpl: (url, init) => { fake.hiddenBefore = (now() - DAY) / 1000; return serve(url, init); } }) });
    expect(now()).toBeGreaterThan(NOW + DAY);
    expect(await pages(id)).toHaveLength(6);
  });

  test('a bot\'s reply that is left out doesn\'t stand in for the message that aged out in the same minute', async () => {
    const fake = workspace();
    fake.channels = fake.channels.slice(0, 1);
    const thread = fake.channels[0]!.messages[0]!;
    fake.channels[0]!.messages = [thread];
    thread.replies = [{ ts: slackTs(at(2, 9) + 10_000), bot_id: 'BHELPER001', subtype: 'bot_message', text: 'Ticket opened.' }];
    const { id, cfg } = await slackSource(fake, { s_skip: 'bot_message' });
    await run(id, cfg, fake);
    const [before] = await pages(id);
    Object.assign(thread, { subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.' });
    await run(id, cfg, fake, { now: NOW + HOUR });
    expect((await pages(id))[0]!.body).toBe(before!.body);
  });

  test('a reply that was also sent to the channel keeps its page when its thread aged out, and leaves it when someone deletes it', async () => {
    for (const [isAged, isAlone] of [[true, true], [true, false], [false, true], [false, false]]) {
      const fake = workspace();
      fake.channels = fake.channels.slice(0, 1);
      const say = (when: number, text: string) => ({ ts: slackTs(when), user: 'UALICE0001', text });
      const thread = say(at(4, 9), 'The thread begins.'), between = say(at(3, 9), 'In between.'), other = say(at(1, 11), 'Something else.');
      const sent = { ...say(at(1, 10), 'For everyone.'), subtype: 'thread_broadcast', thread_ts: thread.ts };
      fake.channels[0]!.messages = [{ ...thread, replies: [sent] }, between, sent, ...(isAlone ? [] : [other])];
      const { id, cfg } = await slackSource(fake);
      await run(id, cfg, fake);
      fake.channels[0]!.messages = [...(isAged ? [] : [thread]), between, ...(isAlone ? [] : [other])];
      for (const hour of [1, 2]) await run(id, cfg, fake, { now: NOW + hour * HOUR });
      const body = (await pages(id)).find(r => r.slug === daySlug('CGENERAL01', 1))?.body;
      expect(body?.includes('For everyone.') ?? false).toBe(isAged);
      expect(body?.includes('Something else.') ?? false).toBe(!isAlone);
    }
  });

  /** One channel whose pages the first sync saved, as this version does or one from before the messages' ids did. */
  async function saved(messages: FakeSlack['channels'][number]['messages'], isOld = false, extra: Record<string, unknown> = {}) {
    const fake = workspace();
    fake.channels = [{ id: 'CGENERAL01', name: 'general', messages }];
    const { id, cfg } = await slackSource(fake, extra);
    await run(id, cfg, fake);
    if (isOld) await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter - 'slack_ids' WHERE source_id=$1`, [id]);
    const body = async (daysAgo: number) => (await pages(id)).find(r => r.slug === daySlug('CGENERAL01', daysAgo))?.body;
    return { channel: fake.channels[0]!, fake, body, sync: (hours: number, full = false) => run(id, cfg, fake, { now: NOW + hours * HOUR, full }), id, cfg };
  }
  const said = (when: number, text: string, user = 'UALICE0001') => ({ ts: slackTs(when), user, text });
  const gone = { subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.' };

  test('two people who write the same in one minute stay two, whichever of them aged out', async () => {
    for (const isOld of [false, true]) {
      const { fake, body, sync } = await saved([said(at(2, 9) + 5_000, 'Approved'), said(at(2, 9) + 40_000, 'Approved', 'UBOB000001'), said(at(2, 15), 'Thanks.')], isOld);
      const before = await body(2);
      fake.hiddenBefore = (at(2, 9) + 20_000) / 1000;
      await sync(1);
      expect(await body(2)).toBe(before!);
    }
  });

  test('a message that aged out doesn\'t take the place of another thread\'s first message of the same minute', async () => {
    const thread = { ...said(at(2, 9) + 40_000, 'Send the wire?', 'UBOB000001'), replies: [said(at(2, 11), 'Yes, do it.', 'UCAROL0001')] };
    const { channel, body, sync } = await saved([said(at(2, 9) + 5_000, 'Cancel the wire?'), thread]);
    const before = await body(2);
    channel.messages = [{ ...thread, ...gone }];
    await sync(1);
    expect(await body(2)).toBe(before!);
  });

  test('a reply also sent to the channel stays when its thread aged out, next to a message of the same minute and on a page from before the upgrade', async () => {
    const thread = said(at(5, 9), 'The thread begins.'), between = said(at(3, 9), 'In between.'), other = said(at(1, 10) + 30_000, 'Something else.');
    const sent = { ...said(at(1, 10) + 5_000, 'For everyone.'), subtype: 'thread_broadcast', thread_ts: thread.ts };
    for (const [isOld, others] of [[false, [other]], [true, [other]], [true, []]] as const) {
      const { channel, body, sync } = await saved([{ ...thread, replies: [sent] }, between, sent, ...others], isOld);
      const before = await body(1);
      channel.messages = [between, ...others];
      for (const hours of [1, 2]) await sync(hours);
      expect(await body(1)).toBe(before!);
    }
  });

  test('a reply also sent to the channel leaves when someone deletes it, although another one\'s thread aged out', async () => {
    const [first, second] = [said(at(5, 9), 'Thread one.'), said(at(3, 9), 'Thread two.')];
    const sent = (thread: { ts: string }, hour: number, text: string) => ({ ...said(at(1, hour), text), subtype: 'thread_broadcast', thread_ts: thread.ts });
    const one = sent(first, 9, 'To one.'), two = sent(second, 10, 'To two.');
    const { channel, body, sync } = await saved([{ ...first, replies: [one] }, said(at(4, 9), 'In between.'), { ...second, replies: [two] }, one, two]);
    channel.messages = channel.messages.slice(1).filter(m => m !== two && m !== one).map(({ replies: _, ...m }) => m);
    await sync(1);
    expect(await body(1)).toContain('To one.');
    expect(await body(1)).not.toContain('To two.');
  });

  test('a card without text lets its day go on, and stays one line while older messages age out', async () => {
    const card = (when: number) => ({ ts: slackTs(when), bot_id: 'BTRACKER01', bot_profile: { name: 'Tracker' }, subtype: 'bot_message', text: '' });
    for (const isOld of [false, true]) {
      const alone = await saved([card(at(2, 8))], isOld);
      alone.channel.messages.push(said(at(2, 11), 'Ticket 12 is mine.'));
      await alone.sync(1);
      expect(await alone.body(2)).toContain('Ticket 12 is mine.');

      const { fake, body, sync } = await saved([said(at(2, 9), 'One.'), said(at(2, 10), 'Two.'), card(at(2, 11))], isOld);
      const before = await body(2);
      for (const [hours, full] of [[9, false], [10, false], [10, true], [10, true]] as const) {
        fake.hiddenBefore = (at(2, hours) + 60_000) / 1000;
        await sync(hours, full);
        expect(await body(2)).toBe(before!);
      }
    }
  });

  test('a day page that an agent saved without its header, or without its channel line too, keeps its messages and the agent\'s words when Slack drops them by age', async () => {
    await registerLocalWriter(engine, 'stdio');
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const call = (name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler({ ...ctx, sourceId: params.source_id } as never, params) as Promise<{ revision: string }>;
    const texts = ['First of the day.', 'Second of the day.', 'Third of the day.', 'The supplier confirmed by phone.'];
    for (const withoutLine of [false, true]) for (const hour of [9, 23]) {
      const { fake, channel, body, sync, id } = await saved([said(at(2, 8), texts[0]!), said(at(2, 10), texts[1]!), said(at(2, 15), texts[2]!)]);
      const slug = daySlug(channel.id, 2);
      const { revision } = await call('get_page', { slug, source_id: id });
      const text = (await body(2))!.replace(withoutLine ? /^.*\*\*Day:\*\*.*$/m : '', '');
      await call('put_page', { slug, source_id: id, content: `${text}\n\n${texts[3]}`, expected_revision: revision, request_id: crypto.randomUUID() });
      expect((await engine.getPage(slug, { sourceId: id }))!.frontmatter.slack_channel_id).toBeUndefined();
      fake.hiddenBefore = at(2, hour) / 1000;
      for (const later of [1, 2]) {
        await sync(later);
        const now = await body(2);
        for (const words of texts) expect(now?.split(words)).toHaveLength(2);
      }
    }
  });

  test('a chat line that an agent copied onto a page stays a note and doesn\'t become one of its messages', async () => {
    for (const isOld of [false, true]) {
      const { channel, body, sync, id } = await saved([said(at(2, 9), 'Good morning.')], isOld);
      const line = '**Bob Example** (2026-03-02 4:00 PM): The supplier asked 700 in March.';
      await engine.executeRaw(`UPDATE pages SET compiled_truth = compiled_truth || $2 WHERE source_id=$1`, [id, `\n\n${line}`]);
      channel.messages.push(said(at(2, 10), 'The new offer is 650.'));
      await sync(1);
      const now = (await body(2))!;
      expect(now).toContain('The new offer is 650.');
      expect(now).toContain('**Messages:** 2');
      expect(now.split(line).length - 1).toBeLessThanOrEqual(1);
      expect(now.split('\n## Notes added to this page')[0]).not.toContain(line);
    }
  });

  test('a day that lost only a part by age still follows what people delete from it', async () => {
    const thread = said(at(5, 9), 'The thread begins.'), between = said(at(3, 9), 'In between.'), other = said(at(0, 10), 'Sent by mistake.');
    const sent = { ...said(at(0, 9), 'For everyone.'), subtype: 'thread_broadcast', thread_ts: thread.ts };
    const { channel, body, sync } = await saved([{ ...thread, replies: [sent] }, between, sent, other]);
    channel.messages = [between, other];
    await sync(1);
    expect(await body(0)).toContain('For everyone.');
    channel.messages = [between];
    await sync(2);
    expect(await body(0)).toContain('For everyone.');
    expect(await body(0)).not.toContain('Sent by mistake.');
  });

  test('a message of a minute\'s last moment, an empty card at the end of a page, and one that quotes what Slack shows for a deleted one age out like any other', async () => {
    const card = (when: number, more: Partial<FakeSlack['channels'][number]['messages'][number]> = {}) => ({ ts: slackTs(when), bot_id: 'BTRACKER01', bot_profile: { name: 'Tracker' }, subtype: 'bot_message', text: '', ...more });
    const last = { ...said(at(2, 9), 'At the last moment.'), ts: `${at(2, 9) / 1000 - 1}.999600` };
    const first = await saved([last, said(at(2, 9) + 20_000, 'Right after.'), said(at(2, 12), 'At noon.')]);
    let before = await first.body(2);
    first.fake.hiddenBefore = at(2, 11) / 1000;
    await first.sync(1);
    expect(await first.body(2)).toBe(before!);

    const thread = said(at(5, 9), 'The thread begins.'), between = said(at(3, 9), 'In between.');
    for (const isOld of [false, true]) {
      const sent = card(at(1, 10), { subtype: 'thread_broadcast', thread_ts: thread.ts });
      const end = await saved([{ ...thread, replies: [sent] }, between, said(at(1, 9), 'Something else.'), sent], isOld);
      before = await end.body(1);
      end.channel.messages = [between, said(at(1, 9), 'Something else.')];
      await end.sync(1);
      expect(await end.body(1)).toBe(before!);
    }

    const quote = { ...said(at(2, 9), 'Why does it say _(message deleted)_'), replies: [said(at(2, 10), 'No idea.', 'UBOB000001')] };
    const quoted = await saved([quote]);
    before = await quoted.body(2);
    quoted.channel.messages = [{ ...quote, ...gone }];
    await quoted.sync(1);
    expect(await quoted.body(2)).toBe(before!);
  });

  test('a line that somebody took out of a page or put into it doesn\'t cost another message of the same minute', async () => {
    const thread = said(at(5, 9), 'The thread begins.'), between = said(at(3, 9), 'In between.'), one = said(at(1, 10) + 5_000, 'One.');
    const sent = { ...said(at(1, 10) + 40_000, 'For everyone.'), subtype: 'thread_broadcast', thread_ts: thread.ts };
    const edit = (id: string, from: string, to: string) => engine.executeRaw(`UPDATE pages SET compiled_truth = replace(compiled_truth, $2, $3) WHERE source_id=$1`, [id, from, to]);
    const line = `**Alice Example** (${dayOf(1)} 10:00 AM): One.`;
    const out = await saved([{ ...thread, replies: [sent] }, between, one, sent]);
    await edit(out.id, `${line}\n`, '');
    out.channel.messages = [between, one];
    await out.sync(1);
    expect(await out.body(1)).toContain('For everyone.');
    expect(await out.body(1)).toContain(line);

    for (const added of [`**Agent Example** (${dayOf(1)} 10:00 AM): A note.`, line]) {
      const put = await saved([one, said(at(1, 11), 'Two.')]);
      await edit(put.id, line, `${added}\n${line}`);
      put.fake.hiddenBefore = (at(1, 10) + 30_000) / 1000;
      await put.sync(23);
      const [messages] = (await put.body(1))!.split('\n## Notes added to this page');
      expect(messages!.split(line).length - 1).toBe(1);
      expect(messages).toContain('Two.');
    }
  });

  /** What an agent does with the channel's page of a day. */
  async function onPage(id: string, daysAgo: number, change: ((text: string) => string) | 'delete') {
    await registerLocalWriter(engine, 'stdio');
    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: id, remote: true, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
    const call = (name: string, params: Record<string, unknown>) => operations.find(o => o.name === name)!.handler(ctx, { slug: daySlug('CGENERAL01', daysAgo), ...params }) as Promise<{ revision: string; content: string }>;
    const { revision, content } = await call('get_page', { include_content: true }), how = { request_id: crypto.randomUUID(), expected_revision: revision };
    await (change === 'delete' ? call('delete_page', how) : call('put_page', { ...how, content: change(content) }));
  }

  /** A day Slack dropped up to 15:00 of, or all of it, and `meanwhile` happens while the next sync waits for Slack's answer about its age. */
  async function agedWhile(messages: FakeSlack['channels'][number]['messages'], meanwhile: (page: Awaited<ReturnType<typeof saved>>) => Promise<void>, hour: number) {
    const page = await saved(messages), serve = slackFetch(page.fake), now = () => NOW + 4 * DAY;
    page.fake.hiddenBefore = at(2, hour) / 1000;
    let asked = 0;
    const fetchImpl = async (url: string, init: RequestInit) => {
      if (/[?&]oldest=0(?:\.0*)?(?:&|$)/.test(url) && asked++ === 0) await meanwhile(page);
      return serve(url, init);
    };
    const sync = (full = false) => runSlackSync(engine, page.id, page.cfg, { ...options, ...(full ? { full: true } : {}) }, { now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl, sleep: async () => {}, minDelayMs: 0, now }) });
    await sync();
    expect(asked).toBeGreaterThan(0);
    return { ...page, sync };
  }

  test('what somebody takes off a page or corrects while a sync waits for Slack stays so', async () => {
    const day = [said(at(2, 9), 'Good morning.'), { ...said(at(2, 10), 'The door code is 4471.\nIt changes in July.'), replies: [said(at(2, 11), 'Thanks.', 'UBOB000001')] }, said(at(2, 16), 'Back at four.')];
    for (const hour of [15, 24]) for (const edit of ['line', 'message', 'correction', 'page'] as const) {
      const { body, sync } = await agedWhile(day, ({ id }) => onPage(id, 2, edit === 'page' ? 'delete'
        : text => edit === 'line' ? text.replace(/^It changes.*\n/m, '') : edit === 'message' ? text.replace(/^.*4471.*\nIt changes.*\n/m, '') : text.replace('4471', '9900')), hour);
      for (const full of [false, true]) {
        const now = await body(2) ?? '';
        const times = (words: string) => now.split(words).length - 1, isLeft = edit !== 'page';
        expect([edit, hour, times('Good morning.'), times('4471'), times('It changes in July.'), times('9900'), times('Thanks.'), times('Back at four.')])
          .toEqual([edit, hour, isLeft ? 1 : 0, edit === 'line' ? 1 : 0, edit === 'correction' ? 1 : 0, edit === 'correction' ? 1 : 0, isLeft ? 1 : 0, isLeft || hour === 15 ? 1 : 0]);
        await sync(full);
      }
    }
  });

  test('a page that somebody rewrote while a sync waits for Slack stays, and what was deleted in Slack leaves it all the same', async () => {
    const code = said(at(2, 9), 'The door code is 4471.'), late = said(at(2, 16), 'Sent by mistake.');
    const alone = await agedWhile([code], ({ id }) => onPage(id, 2, text => text.replace(/^.*4471.*$/m, 'Alice has the new door code.')), 24);
    for (const full of [false, true]) {
      expect(await alone.body(2)).toContain('Alice has the new door code.');
      expect(await alone.body(2)).not.toContain('4471');
      await alone.sync(full);
    }
    const both = await agedWhile([said(at(3, 9), 'The day before.'), code, said(at(2, 12), 'Lunch?'), late], async ({ id, channel }) => {
      channel.messages = channel.messages.filter(m => m !== late);
      await onPage(id, 2, text => text.replace(/^.*4471.*\n/m, ''));
    }, 10);
    expect(await both.body(2)).toContain('Lunch?');
    expect(await both.body(2)).not.toContain('4471');
  });

  test('a new layout while a sync waits for Slack takes nothing off a page', async () => {
    const lines = ['Agenda for Friday:', '- Budget is 4200 euro', '- Keys are with Dora'];
    for (const layout of [(text: string) => text.replace('- Budget', '\n- Budget'), (text: string) => text.replace('- Budget', '\nBob checks this.\n\n- Budget'), (text: string) => text.replace(/^(?=\*\*Alice)/gm, '  '), (text: string) => text.replace(/\n/g, '\r\n')]) {
      const { body } = await agedWhile([said(at(2, 9), lines.join('\n')), said(at(2, 10), 'See you on Friday.'), said(at(2, 16), 'Back at four.')], ({ id }) => onPage(id, 2, layout), 15);
      for (const line of [...lines, 'See you on Friday.', 'Back at four.']) expect((await body(2))!.split(line)).toHaveLength(2);
    }
  });

  test('a note, an empty line or other line ends on a page take nothing off it when Slack drops a part of the day', async () => {
    const lines = ['Agenda for Friday:', '- Budget is 4200 euro', '- Keys are with Dora', 'See you on Friday.', 'Back at four.'];
    for (const isHeaderKept of [true, false]) for (const edit of [(text: string) => text.replace('- Budget', '\nBob checks this.\n\n- Budget'), (text: string) => text.replace('- Budget', '\n- Budget'), (text: string) => text.replace(/\n/g, '\r\n')]) {
      const { fake, id, body, sync } = await saved([said(at(2, 9), lines.slice(0, 3).join('\n')), said(at(2, 10), lines[3]!), said(at(2, 16), lines[4]!)]);
      await onPage(id, 2, text => { const at = isHeaderKept ? 0 : text.indexOf('# #general'); return text.slice(0, at) + edit(text.slice(at)); });
      const hasNote = (await body(2))!.includes('Bob checks this.');
      fake.hiddenBefore = at(2, 15) / 1000;
      for (const full of [false, true]) {
        await sync(4 * 24, full);
        for (const line of [...lines, ...hasNote ? ['Bob checks this.'] : []]) expect((await body(2))!.split(line)).toHaveLength(2);
      }
    }
  });

  test('what somebody took off a page or corrected before Slack drops a part of the day stays so', async () => {
    const day = [said(at(2, 9), 'The door code is 4471.'), said(at(2, 10), 'The gate code is 1234.'), said(at(2, 11), 'Thanks.'), said(at(2, 16), 'Back at four.')];
    const { fake, id, body, sync } = await saved(day);
    await onPage(id, 2, text => text.replace(/^.*4471.*\n/m, '').replace('1234', '9900'));
    fake.hiddenBefore = at(2, 15) / 1000;
    for (const full of [false, true]) {
      await sync(4 * 24, full);
      const now = (await body(2))!;
      expect(['4471', '1234', '9900', 'Thanks.', 'Back at four.'].map(words => now.split(words).length - 1)).toEqual([0, 0, 1, 1, 1]);
    }
  });

  test('an upgrade brings nothing back that somebody took off a page, nor a page they deleted', async () => {
    const thread = said(at(2, 8), 'The thread begins.');
    const sent = { ...said(at(2, 10), 'See you there.', 'UBOB000001'), subtype: 'thread_broadcast', thread_ts: thread.ts };
    for (const edit of ['message', 'page'] as const) {
      const { id, body, sync } = await saved([{ ...thread, replies: [sent] }, said(at(2, 9), 'The door code is 4471.'), sent], true);
      await onPage(id, 2, edit === 'page' ? 'delete' : text => text.replace(/^.*4471.*\n/m, ''));
      for (const hours of [1, 2, 25]) {
        await sync(hours);
        const now = await body(2);
        if (edit === 'page') expect(now).toBeUndefined(); else { expect(now).toContain('See you there.'); expect(now).not.toContain('4471'); }
      }
    }
  });

  for (const how of ['an agent saved without its header', 'is from before the upgrade'] as const) test(`what people delete, edit or write under a new name leaves a page that ${how}`, async () => {
    const isOld = how === 'is from before the upgrade', note = 'The supplier confirmed by phone.';
    const first = said(at(4, 8) + 25_000, 'The gate code is 4471.'), thread = said(at(3, 9), 'The thread begins.'), other = said(NOW - 2 * HOUR, 'Good morning.');
    const sent = { ...said(NOW - HOUR / 2, 'The door code is 4471.', 'UBOB000001'), subtype: 'thread_broadcast', thread_ts: thread.ts };
    const prepared = async () => {
      const page = await saved([first, { ...thread, replies: [sent] }, other, sent], isOld);
      for (const day of isOld ? [] : [0, 4]) {
        await onPage(page.id, day, text => `${text.slice(text.indexOf('# #general'))}\n\n${note}`);
        expect((await engine.getPage(daySlug('CGENERAL01', day), { sourceId: page.id }))!.frontmatter.slack_ids).toBeUndefined();
      }
      return page;
    };
    const check = async (body: (day: number) => Promise<string | undefined>, day: number, code: number) => {
      const now = (await body(day))!;
      expect(now.split('4471')).toHaveLength(code + 1);
      for (const words of [...isOld ? [] : [note], ...day === 0 ? ['Good morning.'] : []]) expect(now.split(words)).toHaveLength(2);
    };
    const without = ({ channel }: Awaited<ReturnType<typeof prepared>>) => { channel.messages = channel.messages.filter(m => m.ts !== sent.ts).map(({ replies: _, ...m }) => m); };
    const edited = ({ channel }: Awaited<ReturnType<typeof prepared>>) => {
      channel.messages = channel.messages.map(m => m.ts === sent.ts ? { ...m, text: 'Ask me for the code.' } : m.replies ? { ...m, replies: [{ ...sent, text: 'Ask me for the code.' }] } : m);
    };
    for (const change of [without, edited]) for (const [before, after] of [[null, 1], [null, 72], [71, 72]] as const) {
      // A reply on an old page whose thread nobody knew may have aged out with it when more than a day is between.
      if (isOld && change === without && before === null && after > 24) continue;
      const page = await prepared();
      if (before) await page.sync(before);
      change(page);
      await page.sync(after);
      await check(page.body, 0, 0);
    }
    const open = await prepared();
    open.channel.messages = open.channel.messages.map(m => m.ts === first.ts ? { ...m, text: 'Ask me for the code.' } : m);
    await open.sync(1);
    await check(open.body, 4, 0);
    const renamed = await prepared();
    renamed.fake.users = { ...renamed.fake.users, UBOB000001: { name: 'Robert Example' } };
    await renamed.sync(1, true);
    await check(renamed.body, 0, 1);
  });

  test('a message quoted in notes on a page isn\'t taken for one that is missing', async () => {
    const fake = workspace();
    fake.channels = fake.channels.slice(0, 1);
    const general = fake.channels[0]!;
    general.messages.splice(3, 1);
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    const slug = daySlug('CGENERAL01', 1);
    await engine.executeRaw(`UPDATE pages SET compiled_truth = compiled_truth || $3 WHERE source_id=$1 AND slug=$2`,
      [id, slug, '\n\n## Notes added to this page\n\n<!--- gbrain:own-text:begin -->\n**Alice Example** (2025-01-10 9:00 AM): Quoted from last year.\n<!--- gbrain:own-text:end -->\n']);
    general.messages.find(m => m.text === 'Day two update.')!.text = 'Day two, corrected.';
    await run(id, cfg, fake, { now: NOW + HOUR });
    general.messages = general.messages.filter(m => m.text !== 'Day two, corrected.');
    general.messages.push({ ts: slackTs(at(1, 12)), user: 'UALICE0001', text: 'Another one.' });
    await run(id, cfg, fake, { now: NOW + 2 * HOUR });
    const { body } = (await pages(id)).find(r => r.slug === slug)!;
    expect(body).not.toContain('Day two');
    expect(body).toContain('Another one.');
  });

  test('what people delete still leaves the brain: on the same day always, later while Slack shows something older', async () => {
    const fake = workspace();
    fake.channels = fake.channels.slice(0, 1);
    const general = fake.channels[0]!;
    general.messages.splice(3, 1);
    general.messages.push({ ts: slackTs(NOW - 2 * HOUR), user: 'UBOB000001', text: 'Sent by mistake.' });
    const { id, cfg } = await slackSource(fake);
    await run(id, cfg, fake);
    expect(await pages(id)).toHaveLength(3);
    general.messages = general.messages.filter(m => m.text !== 'Day two update.');
    expect((await run(id, cfg, fake, { now: NOW + 2 * HOUR })).deleted).toBe(1);
    general.messages = [];
    expect((await run(id, cfg, fake, { now: NOW + 3 * HOUR })).deleted).toBe(1);
    expect((await pages(id)).map(r => r.slug)).toEqual([daySlug('CGENERAL01', 2)]);
  });

  test('sources add --kind slack --dry-run registers nothing and calls nothing', async () => {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_CONNECTOR_SLACK_TOKEN: undefined }, async () => {
      await runApiSourceAdd(engine, ['slack-dry', '--kind', 'slack', '--channels', 'CGENERAL01', '--dry-run']);
    });
    expect(await engine.executeRaw('SELECT id FROM sources WHERE id=$1', ['slack-dry'])).toEqual([]);
  });

  test('sources add --kind slack on a repo-less brain records to the database, keeps no directory and stores no token', async () => {
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await addSource(engine, { id: 'slack-added', slack: { channels: ['CGENERAL01'], record: 'auto', private: false } });
    });
    const [row] = await engine.executeRaw<{ local_path: string | null; config: Record<string, unknown> }>('SELECT local_path, config FROM sources WHERE id=$1', ['slack-added']);
    expect(row!.local_path).toBeNull();
    expect(row!.config).toMatchObject({ kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', federated: false });
    expect(JSON.stringify(row!.config)).not.toMatch(/token|xox/i);
  });
});

if (backends.includes('pglite')) describe('Git-recorded brain (record: git, unmanaged)', () => {
  const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });

  test('days are committed before their rows; a private channel is never committed; a channel that becomes private leaves HEAD', async () => {
    const repo = join(home, 'repo-brain');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, 'config', 'user.email', 'test@example.invalid');
    git(repo, 'config', 'user.name', 'Test Example');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
    const dir = join(repo, 'slack-source');
    await withEnv({ GBRAIN_HOME: home }, async () => {
      await addSource(engine, { id: 'slack-git', slack: { channels: ['CGENERAL01', 'CPRIVATE01'], record: 'auto', private: false, dir } });
    });
    const [src] = await engine.executeRaw<{ config: Record<string, unknown> }>('SELECT config FROM sources WHERE id=$1', ['slack-git']);
    const cfg = parseSlackSourceConfig(src!.config, '');
    expect(cfg.record).toBe('git');
    const fake = workspace();
    const result = await runSlackSync(engine, 'slack-git', cfg, options, { api: api(fake), now: () => NOW });
    expect(result.added).toBe(3);
    const tracked = () => git(repo, 'ls-files').stdout;
    expect(tracked()).toContain(`slack-source/${slackPagePath('CGENERAL01', dayOf(2))}`);
    expect(tracked()).not.toContain('CPRIVATE01');
    expect(existsSync(join(dir, slackPagePath('CPRIVATE01', dayOf(1))))).toBe(false);
    expect(git(repo, 'status', '--porcelain').stdout.trim()).toBe('');

    await addFact('slack-git', daySlug('CGENERAL01', 2), 'Launch review at noon');
    fake.channels[0]!.isPrivate = true;
    const converted = await runSlackSync(engine, 'slack-git', cfg, options, { api: api(fake), now: () => NOW + 60_000 });
    expect(converted.status).not.toBe('partial');
    expect(tracked()).not.toContain('CGENERAL01');
    expect(readdirSync(dir, { recursive: true }).filter(name => String(name).endsWith('.md'))).toEqual([]);
    expect((await pages('slack-git')).map(r => r.visibility)).toEqual(['private', 'private', 'private']);
    expect(await activeFacts('slack-git')).toEqual([]);
    expect(git(repo, 'status', '--porcelain').stdout.trim()).toBe('');
  });

  test('a missing checkout holds the day; nothing is written database-only', async () => {
    const dir = join(home, 'gone-checkout', 'slack');
    const fake = workspace();
    fake.channels.splice(1, 1);
    const { id, cfg } = await slackSource(fake, {}, dir);
    const result = await run(id, cfg, fake);
    expect(result.status).toBe('partial');
    expect(await pages(id)).toEqual([]);
    const [cursor] = await engine.executeRaw<{ keys: Array<{ state: { item_holds: { items: Record<string, { code: string }> } } }> }>(
      'SELECT completed_keys AS keys FROM op_checkpoints WHERE op=$1 AND completed_keys::text LIKE $2', [CONNECTOR_DB_CURSOR_OP, `%"CGENERAL01/${dayOf(2)}"%`]);
    expect(cursor!.keys[0]!.state.item_holds.items[`CGENERAL01/${dayOf(2)}`]!.code).toBe('connector_binding_missing');
  });
});

describe('review fixes (#7970 /ship)', () => {
  test('an unmanaged dry run calls Slack for nothing and writes nothing', async () => {
    const fake = workspace();
    const { id, cfg } = await slackSource(fake);
    const result = await runSlackSync(engine, id, cfg, { ...options, dryRun: true }, { api: api(fake), now: () => NOW });
    expect(result.status).toBe('dry_run');
    expect(fake.calls).toEqual([]);
    expect(await pages(id)).toEqual([]);
  });

  test('the workspace pin survives a content-config change', async () => {
    const fake = workspace();
    fake.channels = fake.channels.slice(0, 1);
    const { id, cfg } = await slackSource(fake);
    await runSlackSync(engine, id, cfg, options, { api: api(fake), now: () => NOW });
    const changed = { kind: 'slack', s_channels: 'CGENERAL01', s_record: 'database', s_history_days: 60, federated: false };
    await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [id, JSON.stringify(changed)]);
    const other = workspace('TOTHER0001');
    await expect(runSlackSync(engine, id, parseSlackSourceConfig(changed, ''), options, { api: api(other), now: () => NOW + 60_000 }))
      .rejects.toMatchObject({ code: 'connector_account_changed' });
  });

  test('--full re-walks the whole history window', async () => {
    const fake = workspace();
    fake.channels = fake.channels.slice(0, 1);
    const { id, cfg } = await slackSource(fake);
    await runSlackSync(engine, id, cfg, options, { api: api(fake), now: () => NOW });
    fake.channels[0]!.messages.push({ ts: slackTs(at(10, 11)), user: 'UALICE0001', text: 'Imported late from the archive.' });
    expect((await runSlackSync(engine, id, cfg, options, { api: api(fake), now: () => NOW + 3_600_000 })).added).toBe(0);
    expect((await runSlackSync(engine, id, cfg, { ...options, full: true }, { api: api(fake), now: () => NOW + 7_200_000 })).added).toBe(1);
  });
});
