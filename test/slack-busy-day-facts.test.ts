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
import { mkdtempSync, rmSync } from 'node:fs';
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
const CLAIMS = [EARLY, LATE, LAST];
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
  async function slackBrain(managed: boolean, opts: { entityPage?: boolean } = {}) {
    configureGateway({ embedding_disabled: true, env: KEYS } as never);
    const prompts: string[] = [];
    __setChatTransportForTests((async (request: { messages: unknown }) => {
      const seen = JSON.stringify(request.messages);
      prompts.push(seen);
      const facts = CLAIMS.filter(s => seen.includes(s)).map(fact => ({ fact, kind: 'fact', entity: ENTITY, confidence: 0.9, notability: 'high' }));
      return { text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    }) as never);

    const id = `busy-${kind}-${++n}`;
    const config = { kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'database' };
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,NULL,$2::text::jsonb)', [id, JSON.stringify({ ...config, federated: false })]);
    if (opts.entityPage) await engine.putPage(ENTITY, { type: 'company', title: 'Beta Example', compiled_truth: 'Beta Example is a synthetic company.', timeline: '' } as never, { sourceId: id });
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
      await waitFor(async () => (await engine.executeRaw(
        `SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='facts-backstop' AND state IN ('queued','running')`, [id])).length === 0, { timeoutMs: 30_000 });
      for (const job of await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(
        `SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' ORDER BY id`, [id])) {
        await makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never);
        await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [job.id]);
      }
      return prompts.slice(sent);
    };
    const bodyLength = async () => Number((await engine.executeRaw<{ n: number }>(
      `SELECT length(compiled_truth) AS n FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]))[0]!.n);
    const rows = () => engine.executeRaw<{ fact: string; row_num: number | null }>(
      'SELECT fact,row_num FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [id]);
    const active = async () => (await rows()).map(r => r.fact);
    return { id, channel, prompts, sync, bodyLength, rows, active };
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
    for (const claim of CLAIMS) expect(prompts.filter(p => p.includes(claim))).toHaveLength(1);
  });

  scenario('managed: facts kept in a company page\'s facts table stay when the day grows, and are struck when their message is edited', async () => {
    const { channel, sync, rows, active } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    expect((await rows()).map(r => [r.fact, r.row_num !== null])).toEqual([[EARLY, true]]);
    channel.messages.push(...talk(20, 40), say(40, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);

    channel.messages[0] = { ...say(0, EARLY.replace('two million', 'three million')), edited: { ts: slackTs(NOW) } };
    await sync();
    expect(await active()).not.toContain(EARLY);
  });

  for (const [change, apply] of [
    ['corrected', (m: Message[]) => { m[0] = { ...say(0, EARLY.replace('two million', 'three million')), edited: { ts: slackTs(NOW) } }; }],
    ['deleted', (m: Message[]) => { m.shift(); }],
  ] as const) scenario(`unmanaged: a message ${change} in a long day still takes its old fact with it, even when new messages arrive in the same sync`, async () => {
    const { channel, sync, bodyLength, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 41));
    await sync();
    expect(await active()).toEqual([EARLY]);
    apply(channel.messages);
    channel.messages.push(...talk(41, 44));
    await sync();
    expect(await bodyLength()).toBeGreaterThan(MAX_TURN_TEXT_CHARS);
    expect(await active()).toEqual([]);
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

  scenario('unmanaged: a message ending in spaces does not make the next ones look like an edit', async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 19), say(19, 'Hello.  '));
    await sync();
    channel.messages.push(...talk(20, 41), say(41, LATE));
    const sent = await sync();
    expect(sent.join('')).not.toContain(EARLY);
    expect(await active()).toEqual([EARLY, LATE]);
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
