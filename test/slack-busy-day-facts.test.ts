/**
 * #13176: a Slack day that grows past the 8,000 characters one fact extraction reads.
 *
 * What is said later in the day must become facts, and what was already read must not be sent to the model again.
 * extraction-watermark.ts reads only the appended text of a long page while the page still begins as it did; the day
 * page printed its message count near the top, so every new message looked like a rewrite. The facts of the text that is
 * not read again must also survive the update: the connector retires a changed page's facts, and only a second read
 * would bring them back.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { MAX_TURN_TEXT_CHARS } from '../src/core/facts/extract.ts';
import { FULL_READ_WINDOW_LIMIT } from '../src/core/facts/backstop-segments.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { connectorFactsSession } from '../src/core/facts/retire.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { operationsByName } from '../src/core/operations.ts';
import { ManagedConnectorSync } from '../src/core/persistence/connector-sync.ts';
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
const TOLD = 'Dana Example prefers calls before ten in the morning.';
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
  const restore: Array<() => void> = [];
  afterEach(() => { for (const back of restore.splice(0).reverse()) back(); });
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
    let output = '';
    const model: { entity: Map<string, string>; down: boolean; wording: Map<string, string>; during: (() => Promise<void>) | null } = { entity: new Map<string, string>(), down: false, during: null, wording: new Map<string, string>() };
    __setChatTransportForTests((async (request: { messages: unknown }) => {
      const seen = JSON.stringify(request.messages);
      prompts.push(seen);
      const wording = new Map(model.wording);
      const during = model.during;
      model.during = null;
      await during?.();
      if (model.down) throw new Error('the model is unavailable');
      const facts = CLAIMS.filter(s => seen.includes(s)).map(s => wording.get(s) ?? s).map(fact => ({ fact, kind: 'fact', entity: model.entity.get(fact) ?? about(fact), confidence: 0.9, notability: 'high' }));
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
    const sync = async ({ hold, ...options }: { noExtract?: boolean; hold?: boolean; full?: boolean } = {}) => {
      const sent = prompts.length;
      now += 1_800_000;
      const write = process.stderr.write;
      process.stderr.write = ((chunk: string, ...rest: never[]) => { output += chunk; return write.call(process.stderr, chunk, ...rest); }) as typeof process.stderr.write;
      try { await runSlackSync(engine, id, parseSlackSourceConfig(config, ''), { noEmbed: true, noSchemaPack: true, ...options } as never,
        { now: () => now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, minDelayMs: 0, now: () => now }) }); } finally { process.stderr.write = write; }
      if (managed) await settleConnectorWrites(engine, id); else if (!hold) await getFactsQueue().drainPending({ timeout: 60_000 });
      if (!hold) await runJobs();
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
    const context = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: id, logger: { info() {}, warn() {}, error() {} } } as never;
    const recall = async () => JSON.stringify(await operationsByName.recall!.handler(context, { limit: 50 }));
    /** Runs `act` when the engine is asked a statement `match` accepts, `times` times at most; returns the way back. */
    const intercept = (match: (sql: string) => boolean, act: () => Promise<void> | void, times: number, when: 'before' | 'after' = 'before', where: 'engine' | 'transaction' = 'engine') => {
      const run = engine.executeRaw;
      let left = times;
      engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        const hit = (this === engine) === (where === 'engine') && left > 0 && match(args[0].trim());
        if (hit) left--;
        if (hit && when === 'before') await act();
        const rows = await run.apply(this, args);
        if (hit && when === 'after') await act();
        return rows;
      }) as BrainEngine['executeRaw'];
      const back = () => { engine.executeRaw = run; };
      restore.push(back);
      return back;
    };
    const remember = (fact: string, more: { entity?: string; visibility?: string } = {}) => operationsByName.remember!.handler(context, { fact, provenance: 'told in chat', ...more });
    const daySlug = async () => (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL ORDER BY slug DESC LIMIT 1`, [id]))[0]!.slug;
    return { id, channel, prompts, model, recall, remember, intercept, said: () => output, sync, bodyLength, rows, active, git, pageFile, runJobs, daySlug };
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
    expect(await active()).toEqual([CORRECTED, LATE].sort());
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
    channel.messages[25] = { ...channel.messages[25]!, replies: [{ ...say(42, 'Thanks, noted.\nI will tell the others.') }] };
    const sent = await sync();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('I will tell the others.');
    expect(sent[0]).not.toContain(EARLY);
    channel.messages.push(...talk(43, 90));
    await sync();
    channel.messages[5] = { ...channel.messages[5]!, replies: [{ ...say(91, HIRED) }] };
    channel.messages.push(say(92, LAST));
    expect(await sync()).toHaveLength(2);
    expect(await active()).toEqual([EARLY, LATE, HIRED, LAST].sort());
    channel.messages[6] = { ...channel.messages[6]!, replies: [{ ...say(93, 'Noted.') }] };
    await sync();
    expect(await active()).toEqual([EARLY, LATE, HIRED, LAST].sort());
  });

  scenario('unmanaged: a second edit that inserts a line inside a late message has the whole day read again, and no fact still said is lost', async () => {
    const { channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    const late = (text: string, at: number): Message => ({ ...say(40, text), edited: { ts: slackTs(at) } });
    channel.messages.push(...talk(20, 40), late(`${LATE}\nThat is final.`, NOW));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);
    channel.messages[40] = late(`${LATE}\nThis was a mistake.\nThat is final.`, NOW + 60_000);
    const sent = (await sync()).join('');
    expect(sent).toContain(EARLY);
    expect(sent).toContain('This was a mistake.');
    expect(await active()).toEqual([EARLY, LATE]);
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

  for (const managed of [true, false]) {
    const brain = managed ? 'managed' : 'unmanaged';

    scenario(`${brain}: an edited message leaves only what it says now, in recall too, and never touches what the person saved`, async () => {
      const { channel, sync, active, recall, remember } = await slackBrain(managed, { entityPage: true });
      channel.messages.push(say(0, EARLY), say(1, LATE), ...talk(2, 6));
      await sync();
      await remember(TOLD);
      expect(await active()).toEqual([EARLY, LATE, TOLD].sort());
      channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
      await sync();
      expect(await active()).toEqual([CORRECTED, LATE, TOLD].sort());
      const answer = await recall();
      for (const said of [CORRECTED, LATE, TOLD]) expect(answer).toContain(said);
      expect(answer).not.toContain(EARLY);
      const [old] = await engine.executeRaw<{ ended: boolean }>('SELECT valid_until IS NOT NULL AS ended FROM facts WHERE fact=$1 AND expired_at IS NOT NULL ORDER BY id DESC LIMIT 1', [EARLY]);
      expect(old!.ended).toBe(true);
      channel.messages.splice(1, 1);
      await sync();
      expect(await active()).toEqual([CORRECTED, TOLD].sort());
    });

    scenario(`${brain}: a long day that keeps growing reads each message once, so a claim the model would word differently each time is held once`, async () => {
      const { channel, sync, active, model } = await slackBrain(managed);
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      const words = ['Acme Example renewed with Beta Example for three years.', 'Beta Example keeps Acme Example for three more years.', 'The renewal with Beta Example runs for three years.'];
      for (const [i, wording] of words.entries()) {
        model.wording.set(EARLY, wording);
        channel.messages.push(say(i + 41, note(i + 41)));
        await sync();
      }
      expect(await active()).toEqual([words[0]!]);
    });

    scenario(`${brain}: past 8,000 characters an edited or deleted message takes its fact with it wherever it stands, and every other fact stays`, async () => {
      const { channel, sync, active } = await slackBrain(managed, { entityPage: true });
      channel.messages.push(say(0, EARLY), ...talk(1, 20));
      await sync();
      channel.messages.push(...talk(20, 60), say(60, LATE));
      await sync();
      channel.messages.push(say(61, HIRED));
      await sync();
      expect(await active()).toEqual([EARLY, LATE, HIRED].sort());
      channel.messages[60] = { ...say(60, LAST), edited: { ts: slackTs(NOW) } };
      const sent = await sync();
      expect(sent).toHaveLength(2);
      expect(await active()).toEqual([EARLY, LAST, HIRED].sort());
      channel.messages.splice(60, 1);
      await sync();
      expect(await active()).toEqual([EARLY, HIRED].sort());
      channel.messages.push(say(62, LATE));
      expect(await sync()).toHaveLength(1);
      expect(await active()).toEqual([EARLY, HIRED, LATE].sort());
    });

    scenario(`${brain}: an edit in a run that reads nothing still removes the old facts, and the next read brings back what is still said`, async () => {
      const { channel, sync, active } = await slackBrain(managed, { entityPage: true });
      channel.messages.push(say(0, EARLY), say(1, LAST), ...talk(2, 41));
      await sync();
      channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
      expect(await sync({ noExtract: true })).toEqual([]);
      expect(await active()).toEqual([]);
      channel.messages.push(say(41, LATE));
      await sync();
      expect(await active()).toEqual([CORRECTED, LAST, LATE].sort());
    });

    scenario(`${brain}: several edits of one day in one sync cause one read, and a long day that shrinks under 8,000 characters keeps only what is left`, async () => {
      const { channel, sync, active, bodyLength } = await slackBrain(managed, { entityPage: true });
      channel.messages.push(say(0, EARLY), ...talk(1, 20));
      await sync();
      channel.messages.push(...talk(20, 41), say(41, LATE), say(42, HIRED));
      await sync();
      expect(await active()).toEqual([EARLY, LATE, HIRED].sort());
      channel.messages.splice(5, 30);
      channel.messages.splice(-2, 1);
      channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
      channel.messages[2] = { ...say(2, 'Never mind.'), edited: { ts: slackTs(NOW) } };
      expect(await sync()).toHaveLength(1);
      expect(await bodyLength()).toBeLessThan(MAX_TURN_TEXT_CHARS);
      expect(await active()).toEqual([CORRECTED, HIRED].sort());
    });

    scenario(`${brain}: a read that began before an edit is thrown away`, async () => {
      const { channel, sync, active, model, runJobs } = await slackBrain(managed, { entityPage: true });
      channel.messages.push(say(0, EARLY), ...talk(1, 5));
      model.during = async () => {
        channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
        await sync({ hold: true });
      };
      await sync().catch(error => { if (!managed) throw error; });
      expect(await active()).not.toContain(EARLY);
      await runJobs();
      expect(await active()).toEqual([CORRECTED]);
    });

    scenario(`${brain}: a deleted day takes all of its facts with it`, async () => {
      const { channel, sync, active } = await slackBrain(managed, { entityPage: true });
      channel.messages.push(say(0, EARLY), ...talk(1, 5));
      await sync();
      expect(await active()).toEqual([EARLY]);
      channel.messages.length = 0;
      await sync();
      expect(await active()).toEqual([]);
    });
  }

  scenario('managed: while the model is down an edited message cannot be found, and the retry brings back what is still said', async () => {
    const { id, channel, sync, active, model, recall, runJobs } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), say(1, LAST), ...talk(2, 41));
    await sync();
    channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
    model.down = true;
    await expect(sync()).rejects.toThrow();
    expect(await active()).toEqual([]);
    expect(await recall()).not.toContain(EARLY);

    const [job] = await engine.executeRaw<{ id: number }>(`UPDATE minion_jobs SET status='dead', finished_at=now(), error_text='the model is unavailable' WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' RETURNING id`, [id]);
    const [health] = await factsExtractionEntry.run({ engine, progress: { heartbeat() {} } } as never) as Array<{ message: string }>;
    expect(health!.message).toContain(`job ${job!.id} for slack/cgeneral01/`);
    expect(health!.message).toContain(`gbrain jobs retry ${job!.id}`);
    await new MinionQueue(engine).retryJob(job!.id);
    model.down = false;
    await runJobs();
    expect(await active()).toEqual([CORRECTED, LAST].sort());
  });

  scenario('managed: an extraction that runs from start to end while the old facts are being retired loses no fact for longer than the next message', async () => {
    const { channel, sync, active, intercept, runJobs } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), say(1, HIRED), ...talk(2, 20));
    await sync();
    channel.messages[19] = { ...say(19, `${note(19)} Correction to follow.`), edited: { ts: slackTs(NOW) } };
    channel.messages.push(...talk(20, 41));
    let ran = 0;
    intercept(sql => sql.includes('SELECT id,row_num,source_markdown_slug,entity_slug FROM facts'), async () => { await runJobs(); ran++; }, 1, 'after');
    await sync();
    expect(ran).toBe(1);
    channel.messages.push(say(41, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, HIRED, LATE].sort());
  });

  scenario('managed: a read of the old text that ends just before its channel becomes private leaves no filed fact open', async () => {
    const { id, channel, sync, runJobs } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 5));
    await sync({ hold: true });
    channel.isPrivate = true;
    let ran = 0;
    const importMarkdown = ManagedConnectorSync.prototype.importMarkdown;
    restore.push(() => { ManagedConnectorSync.prototype.importMarkdown = importMarkdown; });
    ManagedConnectorSync.prototype.importMarkdown = async function (...args) {
      ManagedConnectorSync.prototype.importMarkdown = importMarkdown;
      await runJobs();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE facts SET visibility='world' WHERE source_id=$1`, [id]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      ran = (await engine.executeRaw('SELECT id FROM facts WHERE source_id=$1 AND expired_at IS NULL', [id])).length;
      return importMarkdown.apply(this, args);
    };
    await sync({ noExtract: true });
    expect(ran).toBe(1);
    expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: public facts of a long day do not outlive a change of the default to private`, async () => {
    const { id, channel, sync, active } = await slackBrain(managed, { entityPage: true });
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      expect(await engine.executeRaw(`SELECT visibility FROM facts WHERE source_id=$1 AND expired_at IS NULL`, [id])).toEqual([{ visibility: 'world' }]);
      await engine.setConfig('facts.default_visibility', 'private');
      channel.messages.push(say(41, LATE));
      await sync();
      expect(await active()).toEqual([EARLY, LATE]);
      expect(await engine.executeRaw(`SELECT DISTINCT visibility FROM facts WHERE source_id=$1 AND expired_at IS NULL`, [id])).toEqual([{ visibility: 'private' }]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  scenario('managed: public facts of a long day do not outlive a page the owner made private', async () => {
    const { id, channel, sync } = await slackBrain(true, { entityPage: true });
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter || '{"visibility":"private"}' WHERE source_id=$1 AND type='slack'`, [id]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      channel.messages.push(say(41, LATE));
      await sync();
      expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  scenario('unmanaged: public facts of a long day do not outlive a change to private that stopped before it retired them', async () => {
    const { id, channel, sync, intercept } = await slackBrain(false);
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      channel.isPrivate = true;
      const stop = intercept(sql => sql.includes('SELECT id,row_num,source_markdown_slug,entity_slug FROM facts'), () => { throw new Error('stopped'); }, Infinity);
      await sync({ noExtract: true }).catch(() => {});
      stop();
      expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toHaveLength(1);
      channel.messages.push(say(41, LATE));
      await sync();
      expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  for (const change of ['the first message is edited', 'the last message is extended', 'new facts become private by default'] as const) scenario(`unmanaged: when the start of the next read cannot be stored once and ${change}, no old fact stays and none is lost`, async () => {
    const { id, channel, sync, active, intercept } = await slackBrain(false);
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      if (change === 'the first message is edited') channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
      else if (change === 'the last message is extended') channel.messages[40] = { ...say(40, `${note(40)} The rest follows.`), edited: { ts: slackTs(NOW) } };
      else await engine.setConfig('facts.default_visibility', 'private');
      channel.messages.push(say(41, LATE));
      let failed = 0;
      const stop = intercept(sql => sql.startsWith('INSERT INTO page_extraction_state') && sql.includes('clock_timestamp()'), () => { failed++; throw new Error('synthetic storage failure'); }, 1, 'before', 'transaction');
      await sync().catch(() => {});
      stop();
      expect(failed).toBe(1);
      await sync();
      expect(await active()).toEqual([change === 'the first message is edited' ? CORRECTED : EARLY, LATE].sort());
      if (change === 'new facts become private by default') expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: public facts of a long day do not outlive a change of the default to private made while the day is stored`, async () => {
    const { id, channel, sync, active } = await slackBrain(managed, { entityPage: true });
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      channel.messages.push(say(41, LATE));
      // The owner changes the default right after the sync first asked for it.
      const { getConfig } = engine;
      let asked = 0;
      engine.getConfig = (async function (this: BrainEngine, key: string) {
        const value = await getConfig.call(this, key);
        if (key === 'facts.default_visibility' && !asked++) await engine.setConfig(key, 'private');
        return value;
      }) as BrainEngine['getConfig'];
      try { await sync(); } finally { engine.getConfig = getConfig; }
      expect(asked).toBeGreaterThan(1);
      expect(await active()).toEqual([EARLY, LATE]);
      expect(await engine.executeRaw(`SELECT DISTINCT visibility FROM facts WHERE source_id=$1 AND expired_at IS NULL`, [id])).toEqual([{ visibility: 'private' }]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  scenario('unmanaged: public facts of a long day do not outlive a change of the default to private made while the next day is stored', async () => {
    const { id, channel, sync, active } = await slackBrain(false, { entityPage: true });
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      channel.messages.push(say(41, LATE), { ts: slackTs(NOW), user: 'UALICE0001', text: note(42) });
      const { getPage } = engine;
      let changed = 0;
      engine.getPage = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['getPage']>) {
        if (args[0].includes(new Date(NOW).toISOString().slice(0, 10)) && !changed++) await engine.setConfig('facts.default_visibility', 'private');
        return getPage.apply(this, args);
      }) as BrainEngine['getPage'];
      try { await sync(); } finally { engine.getPage = getPage; }
      expect(changed).toBeGreaterThan(0);
      expect(await active()).toEqual([EARLY, LATE]);
      expect(await engine.executeRaw(`SELECT DISTINCT visibility FROM facts WHERE source_id=$1 AND expired_at IS NULL`, [id])).toEqual([{ visibility: 'private' }]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  for (const how of ['cannot be checked again', 'is still kept when the sync fails'] as const) scenario(`unmanaged: public facts do not outlive a change of the default to private when their day ${how}`, async () => {
    const { id, channel, sync, active } = await slackBrain(false, { entityPage: true });
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      channel.messages.push(say(41, LATE), { ts: slackTs(NOW), user: 'UALICE0001', text: note(42) });
      const { getPage } = engine;
      const today = new Date(NOW).toISOString().slice(0, 10);
      let changed = 0, failed = 0;
      engine.getPage = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['getPage']>) {
        if (args[0].includes(today)) {
          if (!changed++) await engine.setConfig('facts.default_visibility', 'private');
          if (how === 'is still kept when the sync fails' && !failed++) throw Object.assign(new Error('synthetic outage'), { name: 'TimeoutError' });
        } else if (changed && how === 'cannot be checked again' && !failed++) throw new Error('synthetic read failure');
        return getPage.apply(this, args);
      }) as BrainEngine['getPage'];
      let stopped = false;
      try { await sync().catch(() => { stopped = true; }); } finally { engine.getPage = getPage; }
      expect(stopped).toBe(how === 'is still kept when the sync fails');
      expect(failed).toBeGreaterThan(0);
      expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
      if (how === 'cannot be checked again') expect(await active()).toEqual([EARLY, LATE]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: an early fact is read again when the default becomes private while the day is stored and the start of the next read cannot be stored once`, async () => {
    const { id, channel, sync, active, intercept } = await slackBrain(managed, { entityPage: true });
    await engine.setConfig('facts.default_visibility', 'world');
    try {
      channel.messages.push(say(0, EARLY), ...talk(1, 41));
      await sync();
      channel.messages.push(say(41, LATE));
      const { getConfig } = engine;
      let asked = 0, failed = 0;
      engine.getConfig = (async function (this: BrainEngine, key: string) {
        const value = await getConfig.call(this, key);
        if (key === 'facts.default_visibility' && !asked++) await engine.setConfig(key, 'private');
        return value;
      }) as BrainEngine['getConfig'];
      const stop = intercept(sql => sql.startsWith('INSERT INTO page_extraction_state') && sql.includes('clock_timestamp()'), () => { failed++; throw new Error('synthetic storage failure'); }, 1, 'before');
      try { await sync().catch(() => {}); } finally { engine.getConfig = getConfig; stop(); }
      expect(failed).toBe(1);
      await sync();
      channel.messages.push(say(42, note(42)));
      await sync();
      expect(await active()).toEqual([EARLY, LATE]);
      expect(await engine.executeRaw(`SELECT DISTINCT visibility FROM facts WHERE source_id=$1 AND expired_at IS NULL`, [id])).toEqual([{ visibility: 'private' }]);
    } finally {
      await engine.setConfig('facts.default_visibility', 'private');
    }
  });

  scenario('managed: a read that starts while the old facts are being retired stores what it finds', async () => {
    const { id, channel, sync, active, intercept, model, runJobs } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 5));
    await sync();
    channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
    let release = () => {};
    const retired = new Promise<void>(done => { release = done; });
    let reading: Promise<void> | undefined;
    intercept(sql => sql.includes('SELECT id,row_num,source_markdown_slug,entity_slug FROM facts'), async () => {
      await new Promise<void>(asked => { model.during = async () => { asked(); await retired; }; reading = runJobs(); });
    }, 1, 'after');
    await sync({ hold: true });
    release();
    expect(reading).toBeDefined();
    await reading!;
    expect(await active()).toEqual([CORRECTED]);
    expect(await engine.executeRaw(`SELECT s.outcome, s.watermark_bytes::int AS bytes FROM page_extraction_state s JOIN pages p ON p.id=s.page_id AND p.type='slack' WHERE p.source_id=$1 AND s.pipeline='facts_backstop'`, [id]))
      .toEqual([{ outcome: 'covered_populated', bytes: 0 }]);
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: long messages after a short start are all read`, async () => {
    const { channel, sync, active } = await slackBrain(managed);
    const long = (i: number) => say(i, `Item ${i}. ${'The usual weekly numbers were read out. '.repeat(108)}`);
    channel.messages.push(say(0, note(0)));
    await sync();
    channel.messages.push(long(1), say(2, EARLY), long(3), long(4));
    await sync();
    expect(await active()).toEqual([EARLY]);
  });

  for (const managed of [true, false]) scenario(`${managed ? 'managed' : 'unmanaged'}: a long edited day made of long messages is read whole`, async () => {
    const { channel, sync, active } = await slackBrain(managed);
    const long = (i: number) => say(i, `Item ${i}. ${'The usual weekly numbers were read out. '.repeat(108)}`);
    channel.messages.push(long(0), say(1, EARLY), ...Array.from({ length: 16 }, (_, i) => long(i + 2)), say(18, LATE));
    await sync();
    channel.messages[3] = { ...long(3), text: 'Never mind.', edited: { ts: slackTs(NOW) } };
    expect((await sync()).length).toBeLessThanOrEqual(FULL_READ_WINDOW_LIMIT);
    expect(await active()).toEqual([EARLY, LATE].sort());
  });

  scenario('unmanaged: an edited day over 128,000 characters is read at both ends, its middle keeps no facts', async () => {
    const { channel, sync, active, bodyLength } = await slackBrain(false);
    const long = (i: number) => say(i, `${i}: ${'the harbor office asked again for the numbers. '.repeat(75)}`);
    channel.messages.push(say(0, EARLY), long(1), long(2));
    await sync();
    channel.messages.push(long(3), say(4, HIRED));
    await sync();
    channel.messages.push(...Array.from({ length: 40 }, (_, i) => long(i + 5)), say(50, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, HIRED, LATE].sort());
    expect(await bodyLength()).toBeGreaterThan(MAX_TURN_TEXT_CHARS * FULL_READ_WINDOW_LIMIT);
    channel.messages[40] = { ...say(40, LAST), edited: { ts: slackTs(NOW) } };
    expect(await sync()).toHaveLength(FULL_READ_WINDOW_LIMIT);
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
    channel.messages.splice(5, 34);
    await sync();
    expect(await active()).toEqual([EARLY, HIRED, LATE, LAST].sort());
  });

  scenario('managed: a channel that becomes private leaves no filed fact open, and its days are read again with the next message', async () => {
    const { id, channel, sync, active } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), say(1, LATE), ...talk(2, 5));
    await sync();
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`UPDATE facts SET visibility='world' WHERE source_id=$1`, [id]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    channel.isPrivate = true;
    await sync();
    expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
    channel.messages.push(say(5, note(5)));
    await sync();
    expect(await active()).toEqual([EARLY, LATE].sort());
    expect(await engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id])).toEqual([]);
  });

  scenario('unmanaged, recorded in Git: messages refused with a local note are read once the day is long', async () => {
    const { channel, sync, git, pageFile, active } = await slackBrain(false, { git: true });
    channel.messages.push(...talk(0, 20));
    await sync();
    appendFileSync(await pageFile(), 'local note');
    channel.messages.push(say(20, note(20)));
    expect(await sync()).toEqual([]);
    git('commit', '-qam', 'note');
    channel.messages.push(...talk(21, 41), say(41, LATE));
    await sync();
    expect(await active()).toEqual([LATE]);
  });

  scenario('managed: two updates before the worker runs, the second past 8,000 characters, lose no message', async () => {
    const { channel, sync, active } = await slackBrain(true);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    channel.messages.push(say(20, note(20)));
    await sync({ hold: true });
    channel.messages.push(...talk(21, 41), say(41, LATE));
    await sync();
    expect(await active()).toEqual([EARLY, LATE]);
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

  const edited = (i: number, text: string, at = NOW): Message => ({ ...say(i, text), edited: { ts: slackTs(at) } });

  for (const managed of [true, false]) {
    const brain = managed ? 'managed' : 'unmanaged';

    scenario(`${brain}: a long edited day whose first part files a fact on the day page itself reads its other parts too`, async () => {
      const { channel, sync, active, model, daySlug } = await slackBrain(managed, managed ? { entityPage: true } : { git: true });
      channel.messages.push(say(0, EARLY), ...talk(1, 20));
      await sync();
      model.entity.set(CORRECTED, await daySlug());
      channel.messages[0] = edited(0, CORRECTED);
      channel.messages.push(...talk(20, 41), say(41, LATE));
      await sync();
      expect(await active()).toEqual([CORRECTED, LATE].sort());
    });
  }

  for (const read of [false, true]) scenario(`unmanaged: a last message extended while it is read keeps nothing of its first wording${read ? ', even when the longer one is read first' : ''}`, async () => {
    const { id, channel, sync, active, model, daySlug } = await slackBrain(false);
    channel.messages.push(...talk(0, 5), say(5, EARLY));
    const at: string[] = [];
    model.during = async () => {
      channel.messages[5] = edited(5, `${EARLY} That was a joke.`);
      model.wording.set(EARLY, 'Acme Example joked about a renewal.');
      await sync({ hold: true });
      if (!read) return;
      const page = (await engine.getPage(await daySlug(), { sourceId: id }))!;
      await runFactsBackstop({ slug: page.slug, type: page.type, compiled_truth: page.compiled_truth, frontmatter: page.frontmatter },
        { engine, sourceId: id, sessionId: connectorFactsSession(id, page.slug), source: 'sync:import', mode: 'inline', notabilityFilter: 'high-only' });
      at.push(...await active());
    };
    await sync();
    if (read) expect(at).toEqual(['Acme Example joked about a renewal.']);
    expect(await active()).toEqual(['Acme Example joked about a renewal.']);
  });

  scenario('managed: a day over 1 MiB still takes new and edited messages, and is read whole once it is short again', async () => {
    const { id, channel, sync, active, model, runJobs } = await slackBrain(true, { entityPage: true });
    const long = 'The usual weekly numbers were read out. '.repeat(500);
    const stored = async () => (await engine.executeRaw<{ storage: string; body_bytes: string | null }>(`SELECT body_storage AS storage,body_bytes FROM pages WHERE source_id=$1 AND type='slack'`, [id]))[0]!;
    channel.messages.push(say(0, EARLY), ...talk(1, 41));
    await sync();
    // The day crosses 1 MiB while it is read.
    channel.messages.push(say(41, LAST));
    model.during = async () => { channel.messages.push(...Array.from({ length: 54 }, (_, i) => say(i + 42, `${i}: ${long}`)), say(96, LATE)); await sync({ hold: true }); };
    await sync();
    await runJobs();
    const before = await stored();
    expect(before.storage).toBe('segmented');
    expect(await active()).toEqual([EARLY, LATE, LAST].sort());
    channel.messages.push(say(97, HIRED));
    channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
    await sync();
    expect(Number((await stored()).body_bytes)).toBeGreaterThan(Number(before.body_bytes));
    expect(await active()).toEqual(expect.arrayContaining([CORRECTED, HIRED]));
    expect(await active()).not.toContain(EARLY);
    channel.messages.splice(42, 54);
    await sync();
    expect((await stored()).storage).toBe('inline');
    expect(await active()).toEqual(expect.arrayContaining([CORRECTED, LATE, LAST, HIRED]));
  });

  for (const kept of [54, 34]) scenario(`managed: a new message on a day stored in segments, of ${kept === 54 ? 'more' : 'less'} than 1 MiB, does not lose what was said first`, async () => {
    const { id, channel, sync, active } = await slackBrain(true, { entityPage: true });
    const long = 'The usual weekly numbers were read out. '.repeat(500);
    channel.messages.push(say(0, EARLY), ...talk(1, 41), ...Array.from({ length: 54 }, (_, i) => say(i + 41, `${i}: ${long}`)), say(95, LATE));
    await sync();
    if (kept < 54) {
      channel.messages.splice(41, 54 - kept);
      await sync();
    }
    const [page] = await engine.executeRaw<{ storage: string; bytes: string }>(`SELECT body_storage AS storage,body_bytes AS bytes FROM pages WHERE source_id=$1 AND type='slack'`, [id]);
    expect(page!.storage).toBe('segmented');
    expect(Number(page!.bytes) > 1024 ** 2).toBe(kept === 54);
    expect(await active()).toContain(EARLY);
    channel.messages.push(say(96, HIRED));
    await sync();
    expect(await active()).toEqual(expect.arrayContaining([EARLY, HIRED]));
  });

  for (const was of ['left the segments', 'was written before this release']) scenario(`managed: an unchanged day that ${was} keeps its facts through a full sync`, async () => {
    const { id, channel, sync, active } = await slackBrain(true, { entityPage: true });
    const stored = async () => (await engine.executeRaw<{ storage: string; text: string }>(`SELECT body_storage AS storage,compiled_truth AS text FROM pages WHERE source_id=$1 AND type='slack'`, [id]))[0]!;
    channel.messages.push(say(0, EARLY), ...talk(1, 41));
    if (was === 'left the segments') {
      const long = 'The usual weekly numbers were read out. '.repeat(500);
      channel.messages.push(...Array.from({ length: 54 }, (_, i) => say(i + 41, `${i}: ${long}`)), say(95, LATE));
      await sync();
      channel.messages.splice(41, 28);
      await sync();
      // A page leaves the segments at 512 KiB of body, its frontmatter not counted.
      const [page0] = await engine.executeRaw<{ storage: string; bytes: string }>(`SELECT body_storage AS storage,body_bytes AS bytes FROM pages WHERE source_id=$1 AND type='slack'`, [id]);
      expect(page0!.storage).toBe('segmented');
      channel.messages[41]!.text = channel.messages[41]!.text!.slice(0, 512 * 1024 - 100 - Number(page0!.bytes));
      await sync();
      const page = await stored();
      expect(page.storage).toBe('inline');
      expect(Buffer.byteLength(page.text)).toBeGreaterThan(512 * 1024 - 300);
    } else {
      await sync();
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE pages SET compiled_truth = replace(compiled_truth, '(UTC)', '(UTC) · **Messages:** 41') WHERE source_id=$1 AND type='slack'`, [id]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const before = await stored(), facts = await active();
    expect(facts).toContain(EARLY);
    expect(await sync({ full: true, noExtract: true })).toEqual([]);
    expect(await stored()).toEqual(before);
    expect(await active()).toEqual(facts);
  });

  scenario('managed: a deleted day that comes back unchanged gets its facts back', async () => {
    const { channel, sync, active } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 5));
    await sync();
    const messages = channel.messages.splice(0);
    await sync();
    expect(await active()).toEqual([]);
    channel.messages.push(...messages);
    await sync();
    expect(await active()).toEqual([EARLY]);
  });

  scenario('unmanaged: a sync stopped right after it stored an edit leaves the old facts to the next one, which also reads the day', async () => {
    const { channel, sync, active, intercept } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), say(1, HIRED), ...talk(2, 41));
    await sync();
    channel.messages[0] = edited(0, CORRECTED);
    let stopped = 0;
    const stop = intercept(sql => sql.includes('SELECT id,row_num,source_markdown_slug,entity_slug FROM facts'), () => { stopped++; throw new Error('stopped'); }, Infinity);
    await sync({ noExtract: true }).catch(() => {});
    stop();
    expect(stopped).toBeGreaterThan(0);
    expect(await active()).toEqual([EARLY, HIRED].sort());
    channel.messages.push(say(41, LATE));
    await sync();
    expect(await active()).toEqual([CORRECTED, HIRED, LATE].sort());
  });
});
