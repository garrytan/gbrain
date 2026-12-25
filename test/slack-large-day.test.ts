/**
 * #13252: a Slack day over 1 MiB, which is stored in segments. A sync writes such a day again from its stored copy, so it
 * must read that copy whole, to carry its facts table over and to rewrite a day it no longer reads from Slack.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { publishConnectorPage } from '../src/core/connectors/api-source.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { getFactsQueue } from '../src/core/facts/queue.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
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
const CLAIMS = [EARLY, LATE, LAST, CORRECTED];
const about = (claim: string) => claim === LATE ? 'people/bob-example' : ENTITY;
type Message = FakeSlack['channels'][number]['messages'][number];
const say = (i: number, text: string): Message => ({ ts: slackTs(MORNING + i * 60_000, i + 1), user: 'UALICE0001', text });

for (const kind of testBackends()) describe(`a Slack day over 1 MiB (${kind})`, () => {
  let home: string;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-slack-large-day-'));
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

  /** One Slack channel and a stubbed model that answers with the claims it was shown. */
  async function slackBrain(managed: boolean, opts: { entityPage?: boolean; git?: boolean } = {}) {
    configureGateway({ embedding_disabled: true, embedding_dimensions: (await readFactsEmbeddingDim(engine)).dims, env: KEYS } as never);
    __setChatTransportForTests((async (request: { messages: unknown }) => {
      const seen = JSON.stringify(request.messages);
      const facts = CLAIMS.filter(claim => seen.includes(claim)).map(fact => ({ fact, kind: 'fact', entity: about(fact), confidence: 0.9, notability: 'high' }));
      return { text: JSON.stringify({ facts }), blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
    }) as never);

    const id = `large-${kind}-${++n}`;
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
    /** One scheduled sync and the fact extraction it queues; returns what the sync reports. */
    const sync = async () => {
      now += 1_800_000;
      const result = await runSlackSync(engine, id, parseSlackSourceConfig(config, ''), { noEmbed: true, noSchemaPack: true } as never,
        { now: () => now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: slackFetch(fake) as never, sleep: async () => {}, minDelayMs: 0, now: () => now }) });
      if (managed) await settleConnectorWrites(engine, id); else await getFactsQueue().drainPending({ timeout: 60_000 });
      await runJobs();
      return result;
    };
    const runJobs = async () => {
      await waitFor(async () => (await engine.executeRaw(
        `SELECT 1 FROM persistence_effects WHERE source_id=$1 AND kind='facts-backstop' AND state IN ('queued','running')`, [id])).length === 0, { timeoutMs: 30_000 });
      for (const job of await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(
        `SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND status='waiting' ORDER BY id`, [id])) {
        await makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never)
          // A managed brain refuses to extract facts from a day stored in segments; its job ends there.
          .catch((error: { code?: string }) => { if (!managed || error.code !== 'page_body_segmented') throw error; });
        await engine.executeRaw(`UPDATE minion_jobs SET status='completed' WHERE id=$1`, [job.id]);
      }
    };
    const pageFile = async () => join(dir!, (await stored()).source_path);
    const context = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: id, logger: { info() {}, warn() {}, error() {} } } as never;
    /** Whether search and get_page give the text to a caller, a remote one by default. */
    const reads = async (text: string, remote = true) => {
      const caller = { ...context as object, remote } as never;
      const [{ slug }] = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]) as [{ slug: string }];
      const answer = async (op: string, params: Record<string, unknown>) => JSON.stringify(await operationsByName[op]!.handler(caller, params).catch((error: Error) => error.message));
      return { search: (await answer('search', { query: text, type: 'slack' })).includes(text), get_page: (await answer('get_page', { slug, body: 'auto' })).includes(text) };
    };
    const facts = async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY fact', [id])).map(r => r.fact);
    const stored = async () => (await engine.executeRaw<{ body_storage: string; source_path: string; frontmatter: Record<string, unknown> }>(`SELECT body_storage,source_path,frontmatter FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]))[0]!;
    const body = async () => (await materializedPage(engine, (await engine.getPage((await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='slack' AND deleted_at IS NULL`, [id]))[0]!.slug, { sourceId: id }))!)).compiled_truth;
    /** Runs a raw change of the stored rows, which a managed brain refuses. */
    const raw = async (change: string) => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(change, [id]);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=$1 WHERE singleton=1', [managed]);
    };
    return { id, dir, channel, reads, facts, stored, body, sync, raw, pageFile };
  }
  const scenario = (name: string, run: () => Promise<void>) => test(name, () => withEnv({ GBRAIN_HOME: home, ...KEYS }, run), 180_000);

  const LONG = 'The usual weekly numbers were read out. '.repeat(500);
  /** The same message twelve days earlier, which no sync reads from Slack again. */
  const longAgo = (message: Message): Message => { const [seconds, rest] = message.ts.split('.'); return { ...message, ts: `${Number(seconds) - 12 * 86_400}.${rest}` }; };
  const long = () => Array.from({ length: 54 }, (_, i) => say(i + 2, `${i}: ${LONG}`));
  for (const [managed, git] of [[false, false], [false, true], [true, false]] as const) {
    const brain = `${managed ? 'managed' : 'unmanaged'}${git ? ', recorded in Git' : ''}`;
    scenario(`${brain}: new, edited and deleted messages reach a day over 1 MiB, and what was said before can no longer be read`, async () => {
      const { channel, sync, reads, facts, raw, stored, body } = await slackBrain(managed, { entityPage: true, git });
      channel.messages.push(say(0, EARLY), say(1, LATE));
      await sync();
      expect(await facts()).toEqual([EARLY, LATE].sort());
      if (!managed && !git) await raw(`UPDATE pages SET compiled_truth = compiled_truth || E'\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | claim | kind | who | weight | since | source |\n|---|---|---|---|---|---|---|\n| 1 | Kept by hand | take | world | 0.5 | 2026-12 | note |\n<!--- gbrain:takes:end -->\n' WHERE source_id=$1 AND type='slack'`);
      channel.messages.push(...long());
      expect(await sync()).toMatchObject({ status: 'synced' });
      expect((await stored()).body_storage).toBe('segmented');
      channel.messages[0] = { ...say(0, CORRECTED), edited: { ts: slackTs(NOW) } } as never;
      channel.messages.push(say(60, LAST));
      expect(await sync()).toMatchObject({ status: 'synced' });
      expect(await reads(CORRECTED)).toEqual({ search: true, get_page: true });
      expect(await reads(EARLY)).toEqual({ search: false, get_page: false });
      expect(await facts()).not.toContain(EARLY);
      if (!managed && !git) expect(await body()).toContain('Kept by hand');
      channel.messages.splice(1, 1);
      expect(await sync()).toMatchObject({ status: 'synced' });
      expect(await reads(LATE)).toEqual({ search: false, get_page: false });
      expect(await facts()).not.toContain(LATE);
    });

    scenario(`${brain}: a day over 1 MiB from before the lookback follows its channel's setting`, async () => {
      const { channel, sync, reads, stored, pageFile } = await slackBrain(managed, { entityPage: true, git });
      channel.messages.push(...[say(0, EARLY), say(1, LATE), ...long()].map(longAgo));
      await sync();
      expect((await stored()).body_storage).toBe('segmented');
      expect(await reads(EARLY)).toEqual({ search: true, get_page: true });
      const file = git ? await pageFile() : null;
      if (file) expect(existsSync(file)).toBe(true);
      channel.isPrivate = true;
      expect(await sync()).toMatchObject({ status: 'synced' });
      expect(await reads(EARLY)).toEqual({ search: false, get_page: false });
      expect(await reads(EARLY, false)).toMatchObject({ get_page: true });
      if (file) expect(existsSync(file)).toBe(false);
    });

    if (git) for (const change of ['a new message', 'the setting of its channel']) scenario(`${brain}: edits in the file of a day over 1 MiB that are in no commit survive ${change}`, async () => {
      const { channel, dir, sync, pageFile } = await slackBrain(managed, { git });
      const when = change === 'a new message' ? (message: Message) => message : longAgo;
      channel.messages.push(...[say(0, EARLY), ...long()].map(when));
      await sync();
      const file = await pageFile();
      appendFileSync(file, '\nA note written by hand.\n');
      if (change === 'a new message') channel.messages.push(say(60, LAST)); else channel.isPrivate = true;
      for (let i = 0; i < 2; i++) expect(await sync()).toMatchObject({ status: 'partial' });
      expect(readFileSync(file, 'utf8')).toEndWith('\nA note written by hand.\n');
      execFileSync('git', ['-C', dir!, 'checkout', '-q', '--', file]);
      expect(await sync()).toMatchObject({ status: 'synced' });
      if (change === 'a new message') expect(readFileSync(file, 'utf8')).toContain(LAST); else expect(existsSync(file)).toBe(false);
    });

    if (git && !managed) for (const large of [false, true]) scenario(`${brain}: a file saved while the sync waits for the commit lock stays (${large ? 'a day over 1 MiB whose file was gone' : 'a short day'})`, async () => {
      const { id, dir } = await slackBrain(managed, { git });
      const relPath = 'slack/CGENERAL01/2026-12-20.md';
      const file = join(dir!, relPath);
      const day = (last: string) => `---\ntype: slack\ntitle: General\ndate: 2026-12-20\nslack_channel_id: CGENERAL01\n---\n\n${EARLY}\n\n${large ? `${LONG}\n\n`.repeat(60) : ''}${last}\n`;
      const publish = (last: string) => publishConnectorPage({ engine, sourceId: id, managed: null, label: 'Slack', tag: 'slack', record: 'git', dir,
        summary: { added: 0, modified: 0, deleted: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], factsRetired: 0 } },
      { relPath, markdown: day(last), commitMessage: `slack(${id}): day`, privateMessage: `slack(${id}): private`, retireReason: 'the Slack day changed upstream' });
      await publish(LATE);
      const saved = large ? day(LAST) : `${readFileSync(file, 'utf8')}\nA note written by hand.\n`;
      writeFileSync(join(home, `${id}.md`), saved);
      if (large) rmSync(file);
      const other = spawn(process.execPath, ['-e', `import { copyFileSync } from 'node:fs'; const { acquireCommitLock, checkoutRoot } = await import(process.env.MODULE);
        const lock = acquireCommitLock(checkoutRoot(process.env.DIR)); console.log('locked');
        await Bun.sleep(3_000); copyFileSync(process.env.SAVED, process.env.FILE); lock.release();`],
      { env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, MODULE: join(import.meta.dir, '../src/core/git/commit-push.ts'), DIR: dir!, FILE: file, SAVED: join(home, `${id}.md`) }, stdio: ['ignore', 'pipe', 'inherit'] });
      const ended = once(other, 'exit');
      await once(other.stdout!, 'data');
      await expect(publish(LAST)).rejects.toMatchObject({ code: 'revision_conflict' });
      expect(await ended).toEqual([0, null]);
      expect(readFileSync(file, 'utf8')).toBe(saved);
    });

    if (git && !managed) for (const label of ['set by hand', "from its channel, which opens again"]) scenario(`${brain}: edits in the file of a short private day that are in no commit survive (${label})`, async () => {
      const { id, channel, dir, sync, stored, raw } = await slackBrain(managed, { git });
      channel.isPrivate = label !== 'set by hand';
      channel.messages.push(say(0, EARLY));
      await sync();
      const file = join(dir!, (await stored()).source_path ?? `slack/CGENERAL01/${new Date(MORNING).toISOString().slice(0, 10)}.md`);
      if (channel.isPrivate) mkdirSync(join(file, '..'), { recursive: true });
      else await raw(`UPDATE pages SET frontmatter=frontmatter || '{"visibility":"private"}'::jsonb WHERE source_id=$1 AND type='slack'`);
      appendFileSync(file, '\nA note written by hand.\n');
      channel.isPrivate = false;
      channel.messages.push(say(1, LAST));
      expect(await sync()).toMatchObject({ status: 'partial' });
      expect(readFileSync(file, 'utf8')).toEndWith('\nA note written by hand.\n');
    });

    // A managed brain wrote such a day before this change, too; what it keeps of `readable_by` is not part of it.
    for (const label of managed ? [{ visibility: 'private' }] : [{ visibility: 'private' }, { readable_by: ['alice-example'] }]) scenario(`${brain}: a day over 1 MiB with ${Object.keys(label)[0]} set by a person keeps it when new messages arrive`, async () => {
      const { channel, sync, raw, stored, body } = await slackBrain(managed, { git });
      channel.messages.push(say(0, EARLY), ...long());
      await sync();
      await raw(`UPDATE pages SET frontmatter=frontmatter || '${JSON.stringify(label)}'::jsonb WHERE source_id=$1 AND type='slack'`);
      channel.messages.push(say(60, LAST));
      expect(await sync()).toMatchObject({ status: 'synced' });
      expect(await stored()).toMatchObject({ body_storage: 'segmented', frontmatter: { ...label, messages: 56 } });
      expect(await body()).toContain(LAST);
    });
  }
});
