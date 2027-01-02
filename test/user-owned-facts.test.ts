/**
 * #13276: a fact a person confirmed, or saved with remember, is theirs. The Slack sync reads facts from a day page and
 * retires them when the page changes, and gbrain extract-conversation-facts replaces what it read before; neither may
 * take away, copy or hide a fact the person owns, wherever it is filed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { setRowTier } from '../src/core/trust/page-handlers.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { connectorWaitBudget, pendingConnectorResult, withConnectorSync } from '../src/core/persistence/connector-sync.ts';
import { publishConnectorPage, type PublishSummary } from '../src/core/connectors/api-source.ts';
import { OWN_TEXT_BEGIN, OWN_TEXT_END, OWN_TEXT_HEADING } from '../src/core/google/own-text-section.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { settleConnectorWrites } from './helpers/connector-fixture.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { LockStolenError } from '../src/core/db-lock.ts';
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
/** Its number without the minus sign has the same fingerprint. */
const SIGNED = 'Beta Example forecasts a change of -5ms';
const LAST = 'Beta Example moves its head office to the harbor district in the spring.';
const CORRECTED = EARLY.replace('two million', 'three million');
const HIRED = 'Carol Example joined Acme Example as head of design this week.';
const TOLD = 'Dana Example prefers calls before ten in the morning.';
const CLAIMS = [EARLY, LATE, LAST, CORRECTED, HIRED, SIGNED];
/** Who each claim is about: a company, a person, and a company that has no page. */
const about = (claim: string) => claim === LATE ? 'people/bob-example' : claim === HIRED ? 'companies/acme-example' : ENTITY;
type Message = FakeSlack['channels'][number]['messages'][number];
const say = (i: number, text: string): Message => ({ ts: slackTs(MORNING + i * 60_000, i + 1), user: 'UALICE0001', text });
const note = (i: number) => `Note ${i}: the harbor office asked for the usual weekly numbers, and the design group will post them in the shared folder once the last review is over and the comments are in, probably before the next standup.`;
const talk = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => say(from + i, note(from + i)));

for (const kind of testBackends()) describe(`facts a person owns (${kind})`, () => {
  let home: string;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;
  const restore: Array<() => void | Promise<void>> = [];
  afterEach(async () => { for (const back of restore.splice(0).reverse()) await back(); });
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-user-owned-facts-'));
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
    configureGateway({ embedding_disabled: true, embedding_dimensions: (await readFactsEmbeddingDim(engine)).dims, env: KEYS } as never);
    const prompts: string[] = [];
    let output = '';
    const model: { entity: Map<string, string>; down: boolean; wording: Map<string, string>; during: (() => Promise<void>) | null } = { entity: new Map<string, string>(), down: false, during: null, wording: new Map<string, string>() };
    __setChatTransportForTests((async (request: { messages: unknown }) => {
      const seen = JSON.stringify(request.messages);
      prompts.push(seen);
      const during = model.during;
      model.during = null;
      await during?.();
      if (model.down) throw new Error('the model is unavailable');
      const facts = CLAIMS.filter(s => seen.includes(s)).map(s => model.wording.get(s) ?? s).map(fact => ({ fact, kind: 'fact', entity: model.entity.get(fact) ?? about(fact), confidence: 0.9, notability: 'high' }));
      return { text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    }) as never);

    const id = `owned-${kind}-${++n}`;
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

    const channel: FakeSlack['channels'][number] = { id: 'CGENERAL01', name: 'general', messages: [], olderAt: NOW - 40 * DAY };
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
    const recall = async (remote = false) => JSON.stringify(await operationsByName.recall!.handler({ ...context as object, remote } as never, { limit: 50 }));
    /** Runs `act` when the engine is asked a statement `match` accepts, `times` times at most; returns the way back. */
    const intercept = (match: (sql: string) => boolean, act: () => Promise<void> | void, times: number, when: 'before' | 'after' = 'before') => {
      const run = engine.executeRaw;
      let left = times;
      engine.executeRaw = (async function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) {
        const hit = this === engine && left > 0 && match(args[0].trim());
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
    const remember = (fact: string, { remote = false, ...more }: { entity?: string; visibility?: string; remote?: boolean } = {}) =>
      operationsByName.remember!.handler({ ...context as object, remote } as never, { fact, provenance: 'told in chat', ...more });
    const copies = (fact: string) => engine.executeRaw<{ id: number; visibility: string; trust_tier: string; source: string }>(
      'SELECT id,visibility,trust_tier,source FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL ORDER BY id', [id, fact]);
    const daySlug = async () => (await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL ORDER BY slug DESC LIMIT 1`, [id]))[0]!.slug;
    const mark = async () => (await engine.executeRaw<{ kind: string | null }>(`SELECT s.input_truncated->>'kind' AS kind FROM page_extraction_state s JOIN pages p ON p.id=s.page_id AND p.source_id=$1 AND p.deleted_at IS NULL WHERE s.pipeline='facts_backstop' ORDER BY p.slug DESC LIMIT 1`, [id]))[0]?.kind ?? null;
    /** What the person does with `gbrain trust confirm`. */
    const confirm = async (fact: string) => {
      const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL', [id, fact]);
      expect(await setRowTier(engine, { table: 'facts', id: Number(row!.id), sourceId: id, tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
    };
    /** Runs a raw change of the stored rows, which a managed brain refuses. */
    const raw = async (...changes: string[]) => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      for (const sql of changes) await engine.executeRaw(sql, [id]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
    };
    const open = async () => (await engine.executeRaw<{ fact: string }>(`SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL AND visibility='world' ORDER BY fact`, [id])).map(r => r.fact);
    return { id, channel, recall, remember, intercept, sync, prompts, runJobs, copies, daySlug, confirm, raw };
  }
  const scenario = (name: string, run: () => Promise<void>) => test(name, () => withEnv({ GBRAIN_HOME: home, ...KEYS }, run), 180_000);


  for (const normalize of ['true', 'false']) scenario(`managed: a company page whose facts table can't be read stops no later sync (fences.normalize ${normalize})`, async () => {
    const { channel, sync, copies, raw } = await slackBrain(true, { entityPage: true });
    channel.messages.push(say(0, EARLY), ...talk(1, 3));
    await sync();
    expect(await copies(EARLY)).toHaveLength(1);
    await engine.setConfig('fences.normalize', normalize);
    restore.push(async () => { await engine.setConfig('fences.normalize', 'true'); });
    await raw(`UPDATE pages SET compiled_truth=replace(compiled_truth,'<!--- gbrain:facts:end -->','| broken | row |' || chr(10) || '<!--- gbrain:facts:end -->') WHERE source_id=$1 AND slug='${ENTITY}'`);
    channel.messages[0] = say(0, 'Never mind.');
    channel.messages.push(say(5, HIRED));
    await sync();
    expect(await copies(HIRED)).toHaveLength(1);
    channel.messages[0] = say(0, 'Never mind that.');
    channel.messages.push(say(6, LATE));
    await sync();
    expect(await copies(LATE)).toHaveLength(1);
  });

  scenario('managed: a connector page whose facts are about the page itself is read again after an edit', async () => {
    const { id, copies, prompts, runJobs } = await slackBrain(true);
    const config = parseSlackSourceConfig({ kind: 'slack', s_channels: ['CGENERAL01'], s_record: 'database' }, '');
    const publish = async (body: string, noExtract = false) => {
      const summary: PublishSummary = { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 };
      await withConnectorSync(engine, id, 'slack', config, { noEmbed: true, noExtract } as never, async managed => {
        await publishConnectorPage({ engine, sourceId: id, managed, summary, label: 'Slack', tag: 'slack', record: 'database', dir: null }, {
          relPath: 'slack/CGENERAL01/2026-12-20.md', commitMessage: 'day', privateMessage: 'day', retireReason: 'the Slack day changed upstream',
          markdown: `---\ntype: slack\ntitle: General\ndate: 2026-12-20\nslack_channel_id: CGENERAL01\nreadable_by:\n  - alice-example\n---\n\nAlice: ${body}\n` });
        return { status: 'synced' } as never;
      }, pendingConnectorResult as never);
      await settleConnectorWrites(engine, id);
      await runJobs();
      return summary.factsRetired;
    };
    await publish(EARLY);
    expect(await engine.executeRaw('SELECT entity_slug AS about,source_markdown_slug AS page FROM facts WHERE source_id=$1 AND expired_at IS NULL', [id])).toEqual([{ about: 'slack/cgeneral01/2026-12-20', page: null }]);
    expect(await publish(CORRECTED)).toBe(1);
    expect(await copies(EARLY)).toEqual([]);
    expect(await copies(CORRECTED)).toHaveLength(1);
    const sent = prompts.length;
    await publish(HIRED, true);
    expect(prompts).toHaveLength(sent);
  });

  const edited = (i: number, text: string): Message => ({ ...say(i, text), edited: { ts: slackTs(NOW, 1) } } as never);
  for (const managed of [true, false]) for (const entityPage of [true, false]) {
    const brain = `${managed ? 'managed' : 'unmanaged'}, ${entityPage ? 'filed on its company page' : 'with no company page'}`;
    /** A managed brain doesn't retire extracted facts that are filed on no page. */
    const retires = !managed || entityPage;
    for (const how of ['confirmed', 'saved with remember', 'saved with remember by a remote agent'] as const) for (const visibility of ['private', 'world'] as const) {
      scenario(`${brain}: a ${visibility} fact ${how} outlives a new message, an edit and the deletion of its message`, async () => {
        const { channel, sync, copies, confirm, recall, remember, raw } = await slackBrain(managed, { entityPage });
        channel.messages.push(say(0, EARLY), say(1, LATE), ...talk(2, 5));
        await sync();
        if (visibility === 'world') await raw(`UPDATE facts SET visibility='world' WHERE source_id=$1`, `UPDATE pages SET compiled_truth=replace(compiled_truth,'| private |','| world |') WHERE source_id=$1 AND type<>'slack'`);
        if (how === 'confirmed') await confirm(EARLY);
        else await remember(EARLY, { entity: ENTITY, visibility, remote: how !== 'saved with remember' });
        const mine = (await copies(EARLY)).at(-1)!;
        expect(mine).toMatchObject({ visibility });
        channel.messages.push(...talk(5, 7));
        await sync();
        expect(await copies(EARLY)).toContainEqual(mine);
        channel.messages[0] = edited(0, 'Never mind.');
        await sync();
        expect(await copies(EARLY)).toContainEqual(mine);
        channel.messages.splice(0, 2);
        await sync();
        expect(await copies(EARLY)).toContainEqual(mine);
        if (retires) expect([...await copies(EARLY), ...await copies(LATE)]).toEqual([mine]);
        expect(await recall()).toContain(EARLY);
        channel.messages.length = 0;
        await sync();
        expect(await copies(EARLY)).toContainEqual(mine);
        expect(await recall()).toContain(EARLY);
      });
    }

    for (const how of ['edited', 'deleted'] as const) for (const order of ['first', 'second'] as const) scenario(`${brain}: a fact that two days state outlives the ${order} day's ${how} message and ends when no day states it`, async () => {
      const { id, channel, sync, copies } = await slackBrain(managed, { entityPage });
      const days = [MORNING - DAY, MORNING], text = `${EARLY} ${note(0)}`;
      for (const [i, at] of days.entries()) {
        channel.messages.push({ ...say(i, text), ts: slackTs(at, i + 1) });
        await sync();
      }
      const [fact, ...more] = await copies(EARLY);
      expect(more).toEqual([]);
      const readFrom = async () => (await engine.executeRaw<{ slug: string; kind: string }>(`SELECT p.slug, d.input_table AS kind FROM derivation_inputs d JOIN pages p ON p.id::text=d.input_id
        WHERE d.derived_table='facts' AND d.derived_id=$1 AND d.input_table IN ('pages','restating_pages') ORDER BY d.input_table`, [String(fact!.id)]));
      const [first, second] = await readFrom();
      expect([first!.kind, second!.kind]).toEqual(['pages', 'restating_pages']);
      const change = async (slug: string) => {
        const at = channel.messages.findIndex(m => slug.includes(new Date(Number(m.ts) * 1000).toISOString().slice(0, 10)));
        if (how === 'deleted') channel.messages.splice(at, 1);
        else channel.messages[at] = { ...channel.messages[at]!, text: `Never mind. ${note(0)}`, edited: { ts: slackTs(NOW, 1) } } as never;
        await sync();
      };
      const [gone, left] = order === 'first' ? [first!, second!] : [second!, first!];
      await change(gone.slug);
      expect((await copies(EARLY)).map(c => c.id)).toEqual([fact!.id]);
      expect(await readFrom()).toEqual([{ slug: left.slug, kind: 'pages' }]);
      await sync();
      expect(await copies(EARLY)).toHaveLength(1);
      await change(left.slug);
      if (retires) expect(await copies(EARLY)).toEqual([]);
    });

    scenario(`${brain}: a new gbrain extract-conversation-facts run keeps a confirmed fact, holds it once, and replaces the others`, async () => {
      const { id, channel, sync, copies, confirm, raw, daySlug, recall } = await slackBrain(managed, { entityPage });
      channel.messages.push(say(0, EARLY), say(1, LATE), ...talk(2, 5));
      await sync({ noExtract: true });
      const read = async () => runExtractConversationFactsCore(engine, { sourceId: id, slug: await daySlug(), sleepMs: 0, maxCostUsd: 5 } as never);
      await read();
      await confirm(EARLY);
      const [mine] = await copies(EARLY);
      channel.messages.push(say(5, HIRED));
      await sync({ noExtract: true });
      await read();
      expect(await copies(EARLY)).toEqual([mine!]);
      channel.messages[0] = edited(0, 'Never mind.');
      channel.messages.splice(1, 1);
      await sync({ noExtract: true });
      await read();
      expect(await copies(EARLY)).toEqual([mine!]);
      expect(await copies(LATE)).toEqual([]);
      expect(await copies(HIRED)).toHaveLength(1);
      await raw(`UPDATE facts SET visibility='world' WHERE source_id=$1`);
      channel.isPrivate = true;
      channel.messages.push(say(6, note(6)));
      await sync({ noExtract: true });
      await read();
      expect(await copies(EARLY)).toEqual([{ ...mine!, visibility: 'world' }]);
      expect(await recall()).toContain(EARLY);
      expect(await recall(true)).not.toContain(EARLY);
    });

    if (entityPage) scenario(`${brain}: remember takes over a fact read from the day and keeps its typed claim`, async () => {
      const { id, channel, sync, copies, remember, raw } = await slackBrain(managed, { entityPage });
      channel.messages.push(say(0, EARLY), ...talk(1, 5));
      await sync();
      await raw(`UPDATE facts SET claim_metric='renewal', claim_value=2000000, claim_unit='USD' WHERE source_id=$1 AND fact LIKE 'Acme%'`);
      const [read] = await copies(EARLY);
      expect(await remember(EARLY, { entity: ENTITY, visibility: 'private' })).toMatchObject({ status: 'superseded', superseded_fact_id: String(read!.id) });
      expect(await remember(EARLY, { entity: ENTITY, visibility: 'private' })).toMatchObject({ status: 'duplicate' });
      channel.messages[0] = edited(0, 'Never mind.');
      await sync();
      expect(await engine.executeRaw(`SELECT source,claim_metric,claim_value::float8 AS claim_value,claim_unit FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL`, [id, EARLY]))
        .toEqual([{ source: 'told in chat', claim_metric: 'renewal', claim_value: 2_000_000, claim_unit: 'USD' }]);
    });

    if (entityPage) scenario(`${brain}: remember leaves a fact read from the day whose number has another sign`, async () => {
      const { channel, sync, copies, remember } = await slackBrain(managed, { entityPage });
      channel.messages.push(say(0, SIGNED), ...talk(1, 5));
      await sync();
      expect(await copies(SIGNED)).toHaveLength(1);
      await remember(SIGNED.replace('-5', '5'), { entity: ENTITY, visibility: 'private' });
      expect(await copies(SIGNED)).toHaveLength(1);
    });

    if (retires) scenario(`${brain}: when the channel becomes private a public confirmed fact ends with the day, and a private one and a remembered one stay as the person chose`, async () => {
      const { id, channel, sync, copies, confirm, remember, raw } = await slackBrain(managed, { entityPage });
      channel.messages.push(say(0, EARLY), say(1, LATE), say(2, HIRED), ...talk(3, 6));
      await sync();
      await raw(`UPDATE facts SET visibility='world' WHERE source_id=$1 AND fact<>'${HIRED}'`, `UPDATE pages SET compiled_truth=(SELECT string_agg(CASE WHEN strpos(l,'${HIRED}')>0 THEN l ELSE replace(l,'| private |','| world |') END,chr(10) ORDER BY n) FROM string_to_table(compiled_truth,chr(10)) WITH ORDINALITY AS t(l,n)) WHERE source_id=$1 AND type<>'slack'`);
      await confirm(EARLY);
      await confirm(HIRED);
      await remember(LATE, { entity: about(LATE), visibility: 'world' });
      channel.isPrivate = true;
      await sync();
      expect(await copies(EARLY)).toEqual([]);
      expect(await copies(HIRED)).toEqual([expect.objectContaining({ visibility: 'private', trust_tier: 'user_confirmed' })]);
      expect((await copies(LATE)).filter(row => row.visibility === 'world')).toHaveLength(1);
    });

    for (const how of ['confirmed', 'saved with remember'] as const) scenario(`${brain}: a forget from another connection leaves the private copy ${how} and doesn't show that there is one`, async () => {
      const answers: string[] = [];
      for (const withPrivate of [true, false]) {
        const { remember, copies } = await slackBrain(managed, { entityPage });
        await remember(TOLD, { entity: ENTITY, visibility: 'world', remote: true });
        const [open] = await copies(TOLD);
        if (withPrivate) await remember(TOLD, { entity: ENTITY, visibility: 'private' });
        const mine = (await copies(TOLD)).find(row => row.visibility === 'private');
        if (mine && how === 'confirmed') expect(await setRowTier(engine, { table: 'facts', id: Number(mine.id), sourceId: `owned-${kind}-${n}`, tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
        const ctx = { engine, config: { engine: engine.kind }, remote: true, dryRun: false, sourceId: `owned-${kind}-${n}`, logger: { info() {}, warn() {}, error() {} } } as never;
        const run = (id: string) => operationsByName.forget!.handler(ctx, { id }).catch((e: Error & { code?: string }) => ({ code: e.code, message: e.message }));
        const answer = [await run(String(open!.id)), await run(String(mine?.id ?? 987_654))];
        answers.push(JSON.stringify(answer).replaceAll(/\\?"\d+\\?"|#\d+|[0-9a-f]{8}-[0-9a-f-]{27}|\d{4}-\d\d-\d\dT[\d:.]+Z/g, '#'));
        expect(answer[0]).toMatchObject({ expired: true });
        expect((await copies(TOLD)).map(row => row.id)).toEqual(mine ? [mine.id] : []);
      }
      expect(answers[0]).toBe(answers[1]!);
    });

    scenario(`${brain}: a correction by an agent keeps the copy a person confirmed`, async () => {
      const { id, remember, raw, copies } = await slackBrain(managed, { entityPage });
      await remember(EARLY, { entity: ENTITY, visibility: 'world', remote: true });
      const [target] = await copies(EARLY);
      await raw(`INSERT INTO facts(source_id,fact,kind,visibility,entity_slug,source) VALUES($1,'${EARLY}','fact','world','${ENTITY}','sync:import')`);
      const confirmed = (await copies(EARLY)).at(-1)!;
      expect(await setRowTier(engine, { table: 'facts', id: Number(confirmed.id), sourceId: id, tier: 'user_confirmed', ceiling: 'user_confirmed' })).toBe(true);
      await remember(CORRECTED, { entity: ENTITY, visibility: 'world', remote: true, replaces: String(target!.id) } as never);
      expect(await copies(EARLY)).toEqual([{ ...confirmed, trust_tier: 'user_confirmed' }]);
      expect(await engine.executeRaw(`SELECT 1 FROM facts WHERE source_id=$1 AND fact=$2 AND expired_at IS NULL`, [id, CORRECTED])).toHaveLength(1);
    });

    scenario(`${brain}: a page that gets only a new header keeps its facts`, async () => {
      const { channel, sync, copies, raw, prompts } = await slackBrain(managed, { entityPage });
      const daysAgo = (i: number, text: string) => ({ ...say(i, text), ts: slackTs(MORNING - 2 * DAY + i * 60_000, i + 1) });
      channel.messages.push(daysAgo(0, EARLY), daysAgo(1, note(1)), daysAgo(4, LATE));
      await sync();
      const facts = [...await copies(EARLY), ...await copies(LATE)], sent = prompts.length;
      expect(facts).toHaveLength(2);
      await raw(`UPDATE pages SET frontmatter=frontmatter-'slack_ids', content_hash='from before' WHERE source_id=$1 AND type='slack'`);
      await sync({ full: true });
      expect([...await copies(EARLY), ...await copies(LATE)]).toEqual(facts);
      await raw(`UPDATE pages SET frontmatter=frontmatter-'slack_ids', content_hash='from before' WHERE source_id=$1 AND type='slack'`);
      channel.messages.shift();
      channel.olderAt = undefined;
      await sync({ full: true });
      expect([...await copies(EARLY), ...await copies(LATE)]).toEqual(facts);
      expect(prompts).toHaveLength(sent);
    });

    if (!managed) scenario(`${brain}: so does one whose last save was stopped before its old facts were withdrawn`, async () => {
      const { channel, sync, copies, raw, intercept } = await slackBrain(managed, { entityPage });
      channel.messages.push(say(0, EARLY), ...talk(1, 3), say(4, LATE));
      await sync();
      channel.messages.push(say(5, LAST));
      let stopped = 0;
      intercept(sql => sql.includes('source_session=$2 AND source='), () => { stopped++; throw new LockStolenError('gbrain-sync'); }, 1);
      await sync().catch(() => {});
      expect(stopped).toBe(1);
      await raw(`UPDATE pages SET frontmatter=frontmatter-'slack_ids', content_hash='from before' WHERE source_id=$1 AND type='slack'`, `UPDATE pages SET write_origin='{"channel":"connector:slack"}' WHERE source_id=$1 AND type='slack'`);
      for (const full of [true, false, true]) {
        await sync({ full });
        for (const fact of [EARLY, LATE, LAST]) expect(await copies(fact)).toHaveLength(1);
      }
    });

    for (const pending of managed ? [false, true] : [false]) scenario(`${brain}: so does one with the owner's notes, a table and a private mark${pending ? ', when the save is still on its way' : ''}`, async () => {
      const { id, channel, sync, copies, raw } = await slackBrain(managed, { entityPage });
      channel.messages.push({ ...say(0, `${EARLY}\n\`\`\`\nnpm test`), ts: slackTs(MORNING - 2 * DAY, 1) });
      await sync();
      const facts = await copies(EARLY);
      expect(facts).toHaveLength(1);
      const added = `\n\n${OWN_TEXT_HEADING}\n\n${OWN_TEXT_BEGIN}\nI called her about it.\n${OWN_TEXT_END}\n\n## Takes\n\n${TAKES_FENCE_BEGIN}\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | She will sign. | bet | alice-example | 0.6 | 2026-06 | chat |\n${TAKES_FENCE_END}`;
      const table = `## Facts\n\n${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|\n${FACTS_FENCE_END}\n\n`;
      await raw(`UPDATE pages SET frontmatter=(frontmatter-'slack_ids')||'{"visibility":"private"}', compiled_truth=replace(compiled_truth,$$\n\`\`\`$$,$$\n${table}\`\`\`$$)||$$${added}$$, content_hash='from before' WHERE source_id=$1 AND type='slack'`);
      const wait = connectorWaitBudget.ms;
      if (pending) connectorWaitBudget.ms = 0;
      try { await sync({ full: true }); } finally { connectorWaitBudget.ms = wait; }
      const [page] = await engine.executeRaw<{ body: string; ids: string | null }>(`SELECT compiled_truth AS body, frontmatter->>'slack_ids' AS ids FROM pages WHERE source_id=$1 AND type='slack'`, [id]);
      expect(page!.ids).toBeTruthy();
      for (const text of ['I called her about it.', 'She will sign.']) expect(page!.body).toContain(text);
      expect(await copies(EARLY)).toEqual(facts);
    });

    scenario(`${brain}: a confirmation that arrives while the fact is being retired is kept`, async () => {
      const { channel, sync, copies, confirm, intercept } = await slackBrain(managed, { entityPage });
      channel.messages.push(say(0, EARLY), ...talk(1, 5));
      await sync();
      channel.messages[0] = edited(0, 'Never mind.');
      intercept(sql => sql.startsWith('SELECT id,row_num,source_markdown_slug') && sql.includes('context LIKE'), () => confirm(EARLY), 1, 'after');
      await sync().catch(() => {});
      await sync().catch(() => {});
      expect(await copies(EARLY)).toEqual([expect.objectContaining({ trust_tier: 'user_confirmed' })]);
    });
  }
});
