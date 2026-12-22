/**
 * #13176: a Slack day that grows past the 8,000 characters one fact extraction reads.
 *
 * What is said later in the day must become facts, and what was already read must not be sent to the model again.
 * extraction-watermark.ts reads only the appended text of a long page while the page still begins as it did; the day
 * page printed its message count near the top, so every new message looked like a rewrite. The facts of the text that is
 * not read again must also survive the update: the connector retires a changed page's facts, and only a second read
 * would bring them back.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { MAX_TURN_TEXT_CHARS } from '../src/core/facts/extract.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = 86_400_000;
const NOW = Date.now();
const MORNING = Date.parse(`${new Date(NOW - DAY).toISOString().slice(0, 10)}T08:00:00Z`);
const KEYS = { ANTHROPIC_API_KEY: 'synthetic', OPENAI_API_KEY: 'synthetic' };
const MODEL = 'anthropic:claude-sonnet-4-6';
const ENTITY = 'companies/beta-example';
const EARLY = 'Acme Example signed a three-year renewal with Beta Example worth two million dollars.';
const LATE = 'Bob Example resigned from Beta Example and leaves at the end of the month.';
const LAST = 'Beta Example moves its head office to the harbor district in the spring.';
const CORRECTED = EARLY.replace('two million', 'three million');
const HIRED = 'Carol Example joined Acme Example as head of design this week.';
const CLAIMS = [EARLY, LATE, LAST, CORRECTED, HIRED];
/** Who each claim is about: a company, a person, and a company that has no page. */
const about = (claim: string) => claim === LATE ? 'people/bob-example' : claim === HIRED ? 'companies/acme-example' : ENTITY;
type Message = FakeSlack['channels'][number]['messages'][number];
const say = (i: number, text: string): Message => ({ ts: slackTs(MORNING + i * 60_000, i + 1), user: 'UALICE0001', text });
const note = (i: number) => `Note ${i}: the harbor office asked for the usual weekly numbers, and the design group will post them in the shared folder once the last review is over and the comments are in, probably before the next standup.`;
const talk = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => say(from + i, note(from + i)));

for (const kind of testBackends()) describe(`a busy Slack day (${kind})`, () => {
  let home: string;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-slack-busy-day-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
    await engine.setConfig('facts.extraction_model', MODEL);
    await engine.setConfig('embedding_disabled', 'true');
  }, 180_000);
  afterAll(async () => {
    __setChatTransportForTests(null);
    resetGateway();
    await disposePersistenceConsumer(engine);
    await close();
    rmSync(home, { recursive: true, force: true });
  });

  /** One Slack channel and a stubbed model that answers with the claims it was shown, and records what it was shown. */
  async function slackBrain(managed: boolean, opts: { entityPage?: boolean; git?: boolean } = {}) {
    configureGateway({ embedding_disabled: true, env: KEYS } as never);
    const prompts: string[] = [];
    __setChatTransportForTests((async (request: { messages: unknown }) => {
      const seen = JSON.stringify(request.messages);
      prompts.push(seen);
      const facts = CLAIMS.filter(s => seen.includes(s)).map(fact => ({ fact, kind: 'fact', entity: about(fact), confidence: 0.9, notability: 'high' }));
      return { text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    }) as never);

    const id = `busy-${kind}-${++n}`;
    const dir = opts.git ? join(home, id) : null;
    const git = (...args: string[]) => execFileSync('git', ['-C', dir!, ...args], { encoding: 'utf8' });
    if (dir) {
      mkdirSync(dir);
      git('init', '-q', '-b', 'main');
      git('config', 'user.name', 'Test Example');
      git('config', 'user.email', 'test@example.invalid');
      git('commit', '-q', '--allow-empty', '-m', 'init');
    }
    const config = { kind: 'slack', s_channels: ['CGENERAL01'], s_record: dir ? 'git' : 'database', ...(dir ? { s_dir: dir } : {}) };
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, dir, JSON.stringify({ ...config, federated: false })]);
    if (opts.entityPage) {
      await engine.putPage(ENTITY, { type: 'company', title: 'Beta Example', compiled_truth: 'Beta Example is a synthetic company.', timeline: '' } as never, { sourceId: id });
      await engine.putPage(about(LATE), { type: 'person', title: 'Bob Example', compiled_truth: 'Bob Example is a synthetic person.', timeline: '' } as never, { sourceId: id });
    }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);

    const channel: FakeSlack['channels'][number] = { id: 'CGENERAL01', name: 'general', messages: [] };
    const fake: FakeSlack = { teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [channel] };
    let now = NOW;
    /** One scheduled sync and the fact extraction it queues; returns the prompts that extraction sent. */
    const sync = async () => {
      const sent = prompts.length;
      now += 1_800_000;
      await runSlackSync(engine, id, parseSlackSourceConfig(config, ''), { noEmbed: true, noSchemaPack: true } as never,
        { now: () => now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, minDelayMs: 0, now: () => now }) });
      if (managed) await settleConnectorWrites(engine, id); else await getFactsQueue().drainPending({ timeout: 60_000 });
      await runJobs();
      return prompts.slice(sent);
    };
    const runJobs = async () => {
      await waitFor(async () => (await engine.executeRaw(
        `SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='facts-backstop' AND state IN ('queued','running')`, [id])).length === 0, { timeoutMs: 30_000 });
      for (const job of await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(
        `SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' ORDER BY id`, [id])) {
        await makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never);
        await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [job.id]);
      }
    };
    const bodyLength = async () => Number((await engine.executeRaw<{ n: number }>(
      `SELECT length(compiled_truth) AS n FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]))[0]!.n);
    const rows = () => engine.executeRaw<{ fact: string; row_num: number | null }>(
      'SELECT fact,row_num FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [id]);
    const pageFile = async () => join(dir!, (await engine.executeRaw<{ p: string }>(`SELECT source_path AS p FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]))[0]!.p);
    const active = async () => (await rows()).map(r => r.fact);
    return { id, channel, prompts, sync, bodyLength, rows, active, git, pageFile, runJobs };
  }
  const scenario = (name: string, run: () => Promise<void>) => test(name, () => withEnv({ GBRAIN_HOME: home, ...KEYS }, run), 180_000);

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: later messages become facts, the text already read is sent once, and its facts stay`, async () => {
    const { channel, prompts, sync, bodyLength, active } = await slackBrain(managed);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    expect(await bodyLength()).toBeLessThan(MAX_TURN_TEXT_CHARS);
    expect(await active()).toEqual([EARLY]);

    channel.messages.push(...talk(20, 40), say(40, LATE));
    const afternoon = await sync();
    expect(await bodyLength()).toBeGreaterThan(MAX_TURN_TEXT_CHARS);
    expect(afternoon).toHaveLength(1);
    expect(afternoon[0]).toContain(LATE);
    expect(afternoon[0]).toContain(note(20));
    expect(afternoon[0]).not.toContain(note(19));
    expect(await active()).toEqual([EARLY, LATE]);

    channel.messages.push(say(41, LAST));
    const evening = await sync();
    expect(evening).toHaveLength(1);
    expect(evening[0]).toContain(LAST);
    expect(evening[0]).not.toContain(note(39));
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
    for (const claim of [EARLY, LATE, LAST]) expect(prompts.filter(p => p.includes(claim))).toHaveLength(1);
  });

  scenario('managed: facts kept in a company page\'s facts table stay when the day grows, and are struck when their message is edited', async () => {
    const { channel, sync, rows, active } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    expect((await rows()).map(r => [r.fact, r.row_num !== null])).toEqual([[EARLY, true]]);
    channel.messages.push(...talk(20, 40), say(40, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);

    channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
    await sync();
    expect(await active()).toEqual([CORRECTED]);
  });

  for (const [change, left, apply] of [
    ['corrected', [CORRECTED], (m: Message[]) => { m[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } }; }],
    ['deleted', [], (m: Message[]) => { m.shift(); }],
  ] as const) scenario(`unmanaged: a message ${change} in a long day still takes its old fact with it, even when new messages arrive in the same sync`, async () => {
    const { channel, sync, bodyLength, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 41));
    await sync();
    expect(await active()).toEqual([EARLY]);
    apply(channel.messages);
    channel.messages.push(...talk(41, 44));
    await sync();
    expect(await bodyLength()).toBeGreaterThan(MAX_TURN_TEXT_CHARS);
    expect(await active()).toEqual([...left]);
  });

  scenario('unmanaged: a reply in an earlier thread of a long day loses no fact of the text around it', async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    channel.messages.push(...talk(20, 40), say(40, LATE));
    await sync();
    channel.messages[5] = { ...channel.messages[5]!, replies: [{ ...say(42, 'Thanks, noted.\nI will tell the others.') }] };
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);
  });

  scenario('unmanaged: a second edit that inserts a line inside a late message takes its old fact with it', async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    const late = (text: string, at: number): Message => ({ ...say(40, text), edited: { ts: slackTs(at) } });
    channel.messages.push(...talk(20, 40), late(`${LATE}\nThat is final.`, NOW));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);
    channel.messages[40] = late(`${LATE}\nThis was a mistake.\nThat is final.`, NOW + 60_000);
    await sync();
    expect(await active()).toEqual([EARLY]);
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: the last message is extended in the same sync that adds new ones, and the facts of the morning are read again`, async () => {
    const { channel, sync, active } = await slackBrain(managed, { entityPage: managed });
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    channel.messages[19] = { ...say(19, `${note(19)} Correction to follow.`), edited: { ts: slackTs(NOW) } };
    channel.messages.push(...talk(20, 41));
    const sent = await sync();
    expect(sent.join('')).toContain(EARLY);
    expect(await active()).toEqual([EARLY]);
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: a last message completed in the same sync that adds new ones is read whole, even when the day had no fact yet`, async () => {
    const { channel, sync, active } = await slackBrain(managed);
    channel.messages.push(...talk(0, 19), say(19, 'Acme Example'));
    await sync();
    channel.messages[19] = { ...say(19, EARLY), edited: { ts: slackTs(NOW) } };
    channel.messages.push(...talk(20, 41));
    expect((await sync()).join('')).toContain(EARLY);
    expect(await active()).toEqual([EARLY]);
  });

  scenario('managed: an extraction that starts while the facts of an edited day are still being retired reads the day from its start', async () => {
    const { id, channel, sync, prompts, runJobs } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    channel.messages[19] = { ...say(19, `${note(19)} Correction to follow.`), edited: { ts: slackTs(NOW) } };
    channel.messages.push(...talk(20, 41));
    const sent = prompts.length;
    const read = engine.readPageSnapshot;
    let during: string[] | null = null;
    engine.readPageSnapshot = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['readPageSnapshot']>) {
      if (this === engine && args[0] === ENTITY && args[1]?.sourceId === id && during === null) { during = []; await runJobs(); during = prompts.slice(sent); }
      return read.apply(this, args);
    }) as BrainEngine['readPageSnapshot'];
    try { await sync(); } finally { engine.readPageSnapshot = read; }
    expect(during).toHaveLength(1);
    expect(during![0]).toContain(EARLY);
  });

  scenario('managed: facts of a day stored in segments stay when it grows and when a message of it is deleted', async () => {
    const { id, channel, sync, active } = await slackBrain(true, { entityPage: true });
    const long = 'The usual weekly numbers were read out. '.repeat(95);
    channel.messages.push(say(0, EARLY), ...Array.from({ length: 300 }, (_, i) => say(i + 1, `${i}: ${long}`)), say(301, LATE));
    await sync();
    expect((await engine.executeRaw<{ s: string }>(`SELECT body_storage AS s FROM pages WHERE source_id=$1 AND type='slack'`, [id]))[0]!.s).toBe('segmented');
    expect(await active()).toEqual([EARLY, LATE]);
    channel.messages.push(say(302, LAST));
    const sent = await sync();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(LAST);
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
    channel.messages.splice(150, 1);
    await sync();
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
  });

  scenario('unmanaged: a message ending in spaces does not make the next ones look like an edit', async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 19), say(19, 'Hello.  '));
    await sync();
    channel.messages.push(...talk(20, 41), say(41, LATE));
    const sent = await sync();
    expect(sent.join('')).not.toContain(EARLY);
    expect(await active()).toEqual([EARLY, LATE]);
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: eight syncs of one day make one model call per change, and past 8,000 characters nothing is sent or stored twice`, async () => {
    const { id, channel, prompts, sync, bodyLength, rows } = await slackBrain(managed, { entityPage: true });
    const stored = async () => (await engine.executeRaw<{ fact: string; active: boolean }>('SELECT fact,expired_at IS NULL AS active FROM facts WHERE source_id=$1 ORDER BY id', [id]));
    const calls: number[] = [];
    const grow = async (...messages: Message[]) => { channel.messages.push(...messages); calls.push((await sync()).length); };
    await grow(say(0, EARLY), ...talk(1, 10));
    await grow(...talk(10, 20));
    await grow(...talk(20, 30));
    await grow();
    expect(await bodyLength()).toBeLessThan(MAX_TURN_TEXT_CHARS);
    const morning = await stored();
    const sent = prompts.length;
    await grow(...talk(30, 40), say(40, LATE));
    expect(await bodyLength()).toBeGreaterThan(MAX_TURN_TEXT_CHARS);
    await grow(say(41, HIRED));
    await grow(say(42, LAST));
    await grow();
    expect(calls).toEqual([1, 1, 1, 0, 1, 1, 1, 0]);
    const later = prompts.slice(sent);
    for (const old of [EARLY, note(1), note(29)]) expect(later.filter(p => p.includes(old))).toHaveLength(0);
    for (const fresh of [note(30), note(39), LATE, HIRED, LAST]) expect(later.filter(p => p.includes(fresh))).toHaveLength(1);
    expect(await stored()).toEqual([...morning, ...[LATE, HIRED, LAST].map(fact => ({ fact, active: true }))]);
    expect((await rows()).map(r => [r.fact, r.row_num !== null])).toEqual([EARLY, LAST, LATE, HIRED].sort().map(fact => [fact, managed && fact !== HIRED]));
  });

  for (const added of ['at the end', 'after it'] as const) scenario(`unmanaged: a message without text ${added === 'at the end' ? 'added to a long day' : 'that ends a long day before the next one'} does not look like an edit`, async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    channel.messages.push(...talk(20, 40), say(40, LATE), ...(added === 'after it' ? [say(41, '')] : []));
    await sync();
    channel.messages.push(added === 'after it' ? say(42, LAST) : say(41, ''));
    await sync();
    expect(await active()).toEqual((added === 'after it' ? [EARLY, LATE, LAST] : [EARLY, LATE]).sort());
  });

  scenario('managed: a day the owner made private keeps its facts and reads the new messages', async () => {
    const { id, channel, sync, active } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND type='slack'`, [id]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    channel.messages.push(...talk(20, 40), say(40, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);
    channel.messages.push(say(41, LAST));
    const sent = await sync();
    expect(sent.join('')).not.toContain(EARLY);
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
  });

  scenario('unmanaged, recorded in Git: a local note not yet committed keeps its file and the facts of the day, and once committed only the new messages are read', async () => {
    const { channel, sync, active, git, pageFile } = await slackBrain(false, { git: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    channel.messages.push(...talk(20, 40), say(40, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);

    const file = await pageFile();
    appendFileSync(file, '\nMy own note about this day.\n');
    const edited = readFileSync(file, 'utf8');
    channel.messages.push(say(41, LAST));
    expect(await sync()).toEqual([]);
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(await active()).toEqual([EARLY, LATE]);

    git('commit', '-qam', 'my note');
    const sent = await sync();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(LAST);
    expect(sent[0]).not.toContain(note(39));
    expect(readFileSync(file, 'utf8')).toContain(LAST);
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
  });

  scenario('unmanaged: a channel that becomes private during a long day has the day read again from the start', async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 41));
    await sync();
    channel.isPrivate = true;
    channel.messages.push(...talk(41, 43));
    const sent = await sync();
    expect(sent.join('')).toContain(EARLY);
    expect(await active()).toEqual([EARLY]);
  });

  scenario('unmanaged: a day page written before this release reads on from where it stopped after its first update', async () => {
    const { id, channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 41));
    await sync();
    await engine.executeRaw(`UPDATE pages SET compiled_truth = replace(compiled_truth, '(UTC)', '(UTC) · **Messages:** 41') WHERE source_id=$1 AND type='slack'`, [id]);
    await engine.executeRaw(`UPDATE page_extraction_state s SET watermark_bytes=octet_length(p.compiled_truth), watermark_sha256=encode(sha256(convert_to(p.compiled_truth,'UTF8')),'hex')
      FROM pages p WHERE p.id=s.page_id AND p.source_id=$1 AND s.pipeline='facts_backstop'`, [id]);
    channel.messages.push(...talk(41, 42));
    await sync();
    expect(await active()).toEqual([EARLY]);
    channel.messages.push(say(42, LATE));
    const sent = await sync();
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain(EARLY);
    expect(await active()).toEqual([EARLY, LATE]);
  });
});
