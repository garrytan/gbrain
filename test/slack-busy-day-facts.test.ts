/**
 * #13176, #13133, #13695: a Slack day that grows or changes. The day page printed its message count near the top, so
 * every new message looked like a rewrite: a long day's start was sent to the model again on each sync, what was said
 * later was never read, and every fact of the day was removed, for good when that sync ran without extraction.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { proposeRevision } from '../src/core/access/policy.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { MAX_TURN_TEXT_CHARS } from '../src/core/facts/extract.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { operationsByName } from '../src/core/operations.ts';
import { CONNECTOR_WAIT_BUDGET_MS, connectorWaitBudget, ManagedConnectorSync } from '../src/core/persistence/connector-sync.ts';
import { retireFactsFromPage } from '../src/core/facts/retire.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { renderSlackDayOver } from '../src/core/slack/render.ts';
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
const RAISED = 'Acme Example raised ten million dollars in Series A';
const ROUND = 'We closed it today, ten million!';
const CLAIMS = [EARLY, LATE, LAST, CORRECTED, HIRED, RAISED, ROUND];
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
  const restore: Array<() => Promise<void>> = [];
  afterEach(async () => { for (const back of restore.splice(0).reverse()) await back(); });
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
      for (;;) {
        const [job] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(
          `SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' ORDER BY id LIMIT 1`, [id]);
        if (!job) break;
        await makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never)
          // No facts are read from a day stored in segments on a managed brain; its job ends there.
          .catch((error: { code?: string }) => { if (error.code !== 'page_body_segmented') throw error; });
        await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [job.id]);
      }
    };
    const bodyLength = async () => Number((await engine.executeRaw<{ n: number }>(
      `SELECT length(compiled_truth) AS n FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]))[0]!.n);
    const rows = () => engine.executeRaw<{ fact: string; row_num: number | null }>(
      'SELECT fact,row_num FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [id]);
    const active = async () => (await rows()).map(r => r.fact);
    const context = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: id, logger: { info() {}, warn() {}, error() {} } } as never;
    const recall = async () => JSON.stringify(await operationsByName.recall!.handler(context, { limit: 50 }));
    const remember = (fact: string, more: { entity?: string; visibility?: string } = {}) => operationsByName.remember!.handler(context, { fact, provenance: 'told in chat', ...more });
    const daySlug = async () => (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL ORDER BY slug DESC LIMIT 1`, [id]))[0]!.slug;
    return { id, channel, prompts, model, recall, remember, sync, runJobs, bodyLength, active, daySlug };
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

  for (const [mode, managed, git] of [['managed', true, false], ['unmanaged', false, false], ['unmanaged, in Git', false, true]] as const) {
    const brain = () => slackBrain(managed, { entityPage: true, git });

    for (const long of [false, true]) scenario(`${mode}: a ${long ? 'long' : 'short'} day synced without extraction keeps its facts as it grows, and the next extraction reads what came since`, async () => {
      const { channel, sync, active } = await brain();
      channel.messages.push(say(0, EARLY), ...talk(1, long ? 41 : 4));
      await sync();
      expect(await active()).toEqual([EARLY]);
      channel.messages.push(say(50, LATE));
      expect(await sync({ noExtract: true })).toEqual([]);
      channel.messages.push(say(51, LAST));
      expect(await sync({ noExtract: true })).toEqual([]);
      expect(await active()).toEqual([EARLY]);
      channel.messages.push(say(52, 'Good night.'));
      const sent = await sync();
      expect(sent).toHaveLength(1);
      expect(sent[0]).not.toContain(EARLY);
      expect(await active()).toEqual([EARLY, LATE, LAST].sort());
    });

    scenario(`${mode}: only the fact whose message was edited or deleted ends, and what the person saved stays`, async () => {
      const { channel, sync, active, recall, remember } = await brain();
      channel.messages.push(say(0, EARLY), say(1, LATE), say(2, LAST), ...talk(3, 45));
      await sync();
      await remember(TOLD);
      expect(await active()).toEqual([EARLY, LATE, LAST, TOLD].sort());
      channel.messages.splice(1, 1);
      await sync();
      expect(await active()).toEqual([EARLY, LAST, TOLD].sort());
      channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
      await sync();
      expect(await active()).toEqual([CORRECTED, LAST, TOLD].sort());
      const answer = await recall();
      for (const gone of [EARLY, LATE]) expect(answer).not.toContain(gone);
    });

    scenario(`${mode}: a reply in an earlier thread ends no fact, and the text before it is not read again`, async () => {
      const { channel, sync, active } = await brain();
      channel.messages.push(say(0, EARLY), ...talk(1, 20));
      await sync();
      channel.messages.push(...talk(20, 40), say(40, LATE));
      await sync();
      channel.messages[25] = { ...channel.messages[25]!, replies: [{ ...say(42, HIRED) }] };
      const sent = await sync();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(HIRED);
      expect(sent[0]).not.toContain(note(24));
      expect(await active()).toEqual([EARLY, LATE, HIRED].sort());
    });

    scenario(`${mode}: a day whose messages are all gone, or whose channel became private, leaves no public fact`, async () => {
      const { id, channel, sync, active } = await brain();
      const open = () => engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id]);
      channel.messages.push(say(0, EARLY), ...talk(1, 45));
      await engine.setConfig('facts.default_visibility', 'world');
      restore.push(() => engine.setConfig('facts.default_visibility', 'private'));
      await sync();
      expect(await open()).toHaveLength(1);
      channel.isPrivate = true;
      await sync({ noExtract: true });
      expect(await open()).toEqual([]);
      channel.messages.push(say(50, LATE));
      await sync();
      expect(await open()).toEqual([]);
      channel.messages.length = 0;
      await sync();
      expect(await active()).toEqual([]);
    });

    scenario(`${mode}: a claim the model words differently each time is held once in a day that keeps growing, and a day that comes back with a new message is read again`, async () => {
      const { channel, sync, active, model } = await brain();
      channel.messages.push(say(0, EARLY), ...talk(1, 4));
      await sync();
      for (let i = 1; i < 4; i++) {
        model.wording.set(EARLY, `${EARLY.slice(0, -1)}, in round ${i} of the talks.`);
        channel.messages.push(...talk(3 + i, 4 + i));
        expect(await sync()).toHaveLength(1);
        expect(await active()).toEqual([EARLY]);
      }
      const day = channel.messages.splice(0);
      await sync();
      expect(await active()).toEqual([]);
      model.wording.clear();
      channel.messages.push(...day, say(50, LATE));
      await sync();
      expect(await active()).toEqual([EARLY, LATE]);
    });

    for (const [what, claim, wording, other, edited] of [
      ['an amount written out in words', EARLY, EARLY.replace('two million dollars', '$2 million'), 'We have 2 open tickets in the harbor backlog.', 'We have 4 open tickets in the harbor backlog.'],
      ['a resolved date', EARLY, EARLY.replace('.', ' on December 22, 2026.'), 'Let us meet in room 22 at ten.', 'Let us meet in room 23 at ten.'],
      ['no full stop', RAISED, 'Acme Example raised $10M in Series A.', 'See you at 10', 'See you at 11'],
      ['few words of its message', ROUND, 'Acme Example raised $10M in its Series A round led by Fund One.', 'Good morning! Acme call at 10', 'Good morning! Acme call at 11'],
    ] as const) scenario(`${mode}: a fact with ${what} stays when another message with the same number is edited or deleted`, async () => {
      const { channel, sync, active, model } = await brain();
      model.wording.set(claim, wording);
      channel.messages.push(...talk(5, 8), say(8, claim), say(9, other));
      await sync();
      expect(await active()).toEqual([wording]);
      channel.messages[4] = { ...say(9, edited), edited: { ts: slackTs(NOW) } };
      const sent = await sync();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(edited);
      expect(await active()).toEqual([wording]);
      channel.messages.pop();
      await sync();
      expect(await active()).toEqual([wording]);
    });

    scenario(`${mode}: a message without full stops is read again from its start when one of its lines changes`, async () => {
      const { channel, sync, active, model } = await brain();
      model.wording.set(RAISED, 'Acme Example raised $10M in Series A.');
      channel.messages.push(...talk(5, 8), say(8, `${RAISED}\nsee you at 10`), ...talk(9, 12));
      await sync();
      expect(await active()).toEqual(['Acme Example raised $10M in Series A.']);
      channel.messages[3] = { ...say(8, `${RAISED}\nsee you at 11`), edited: { ts: slackTs(NOW) } };
      const sent = await sync();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(RAISED);
      expect(sent[0]).not.toContain(note(7));
      expect(await active()).toEqual(['Acme Example raised $10M in Series A.']);
    });

    scenario(`${mode}: words added to the last message of a day are read with the whole message`, async () => {
      const { channel, sync, active } = await brain();
      const said = EARLY.replace(' worth two million dollars.', '');
      channel.messages.push(...talk(0, 4), say(5, said));
      await sync();
      channel.messages[4] = { ...say(5, EARLY), edited: { ts: slackTs(NOW) } };
      const sent = await sync();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(EARLY);
      expect(sent[0]).not.toContain(note(3));
      expect(await active()).toEqual([EARLY]);
    });

    scenario(`${mode}: facts an older gbrain ended without reading the page again come back with the next message`, async () => {
      const { id, channel, sync, active, daySlug } = await brain();
      channel.messages.push(say(0, EARLY), ...talk(1, 4));
      await sync();
      channel.messages.push(say(5, LATE));
      await sync({ noExtract: true });
      await retireFactsFromPage(engine, { sourceId: id, slug: await daySlug(), reason: 'the Slack day changed upstream', managed });
      await engine.executeRaw(`UPDATE page_extraction_state SET watermark_updated_at=now() WHERE page_id=(SELECT id FROM pages WHERE source_id=$1 AND type='slack')`, [id]);
      expect(await active()).toEqual([]);
      channel.messages.push(say(6, LAST));
      await sync();
      expect(await active()).toEqual([EARLY, LATE, LAST].sort());
    });

    scenario(`${mode}: an unchanged day written before this release is no edit and is not read again`, async () => {
      const { id, channel, sync, active, daySlug } = await brain();
      channel.messages.push(say(0, EARLY), ...talk(1, 45));
      await sync();
      const slug = await daySlug();
      const page = (await engine.getPage(slug, { sourceId: id }))!;
      const old = page.compiled_truth.replace(/^(\*\*Channel:\*\* .*)$/m, '$1 · **Messages:** 45');
      expect(renderSlackDayOver(old, { channel: { id: 'CGENERAL01', name: 'general', isPrivate: false } as never, day: slug.slice(-10), timezone: 'UTC', account: { teamId: 'TACME00001' } as never,
        messages: channel.messages as never, replies: new Map(), users: { UALICE0001: { name: 'Alice Example', deleted: false, bot: false } }, privateOnly: false, skip: [] })).toContain(old.trim());
      expect(await sync({ full: true })).toEqual([]);
      expect(await active()).toEqual([EARLY]);
    });
  }

  for (const change of ['becomes private', 'gets readers', 'is edited'] as const) scenario(`managed: a day that ${change} ends the same facts when the writer stores it only after the sync went on`, async () => {
    const { id, channel, sync, active } = await slackBrain(true, { entityPage: true });
    const open = () => engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id]);
    await engine.setConfig('facts.default_visibility', 'world');
    restore.push(() => engine.setConfig('facts.default_visibility', 'private'));
    channel.messages.push(say(0, EARLY), say(1, LATE), ...talk(2, 6));
    await sync();
    expect(await open()).toHaveLength(2);
    const { importMarkdown } = ManagedConnectorSync.prototype;
    restore.push(async () => { ManagedConnectorSync.prototype.importMarkdown = importMarkdown; connectorWaitBudget.ms = CONNECTOR_WAIT_BUDGET_MS; });
    let pending = 0;
    ManagedConnectorSync.prototype.importMarkdown = async function (...args) {
      connectorWaitBudget.ms = 0;
      if (change === 'gets readers') args[1] = args[1].replace('---\n', '---\nreadable_by: ["member:alice-example"]\n');
      try { const done = await importMarkdown.apply(this, args); if (done.pending) pending++; return done; } finally { connectorWaitBudget.ms = CONNECTOR_WAIT_BUDGET_MS; }
    };
    if (change === 'becomes private') channel.isPrivate = true;
    else if (change === 'gets readers') channel.messages.push(say(8, 'Good night.'));
    else channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } };
    await sync();
    expect(pending).toBe(1);
    await sync();
    expect(await open()).toHaveLength(change === 'is edited' ? 2 : 0);
    channel.messages.push(say(9, HIRED));
    await sync();
    expect(await active()).toEqual([change === 'is edited' ? CORRECTED : EARLY, LATE, HIRED].sort());
  });

  for (const closing of ['becomes private', 'got a private mark', 'got a folder rule']) scenario(`managed: a day that ${closing} keeps its facts when they are read again before the public ones have ended`, async () => {
    const { id, channel, sync, active, runJobs, prompts, daySlug } = await slackBrain(true, { entityPage: true });
    const open = () => engine.executeRaw(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world'`, [id]);
    await engine.setConfig('facts.default_visibility', 'world');
    restore.push(() => engine.setConfig('facts.default_visibility', 'private'));
    channel.messages.push(say(0, EARLY), ...talk(1, 4));
    await sync();
    expect(await open()).toHaveLength(1);
    channel.messages.push(...talk(4, 5));
    await sync({ noExtract: true });
    if (closing === 'becomes private') channel.isPrivate = true;
    else if (closing === 'got a folder rule') await proposeRevision(engine, id, [{ id: 'days', prefix: await daySlug(), readable_by: ['member:alice-example'] }], { origin: 'cli', store: 'database' });
    else {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND slug=$2`, [id, await daySlug()]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const { importMarkdown } = ManagedConnectorSync.prototype;
    restore.push(async () => { ManagedConnectorSync.prototype.importMarkdown = importMarkdown; });
    ManagedConnectorSync.prototype.importMarkdown = async function (...args) { const done = await importMarkdown.apply(this, args); await runJobs(); return done; };
    channel.messages.push(...talk(5, 6));
    const sent = prompts.length;
    await sync();
    expect(prompts[sent]).toContain(EARLY);
    expect(await active()).toEqual([EARLY]);
    expect(await open()).toHaveLength(0);
  });

  scenario('unmanaged: a day that grows past 1 MiB keeps its facts', async () => {
    const { id, channel, sync, active } = await slackBrain(false);
    channel.messages.push(say(0, EARLY), ...talk(1, 20));
    await sync();
    expect(await active()).toEqual([EARLY]);
    channel.messages.push(...Array.from({ length: 300 }, (_, i) => say(100 + i, `Part ${i} ${'lorem ipsum '.repeat(330)}`)));
    await sync();
    expect(await engine.executeRaw(`SELECT body_storage FROM pages WHERE source_id=$1 AND type='slack'`, [id])).toEqual([{ body_storage: 'segmented' }]);
    expect(await active()).toEqual([EARLY]);
    channel.messages.push(say(500, 'Good night.'));
    await sync();
    expect(await active()).toEqual([EARLY]);
  });
});
