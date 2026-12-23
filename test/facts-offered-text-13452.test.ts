/**
 * A queued fact extraction only sends the text it was offered (#13452).
 *
 * Protects: on a brain without managed persistence, a page saved with `gbrain sync --no-extract` (or by `gbrain import`)
 * never reaches the paid model through an earlier offer for that page, whether the offer's job still waits, was lost,
 * died or failed halfway, until a later save offers the page again. An offered page nobody saved since is still extracted.
 * Fails when: the job or the reconciler takes the page as it is now without comparing its revision with the offered one.
 * Seams: the chat transport is a stand-in that keeps every request.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync, runSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetShortLivedCliForTests, markShortLivedCliProcess } from '../src/core/facts/cli-process-mode.ts';
import { __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { __resetFactsQueueForTests, getFactsQueue } from '../src/core/facts/queue.ts';
import { runMeetingsSync } from '../src/core/meetings/meetings-source.ts';
import { parseMeetingsSourceConfig } from '../src/core/meetings/source-config.ts';
import type { MeetingProvider, MeetingRecord } from '../src/core/meetings/types.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const OFFERED = 'Alice Example leads the plan at Acme Example and sends Bob Example the summary every Friday.';
const NOT_OFFERED = 'The reorganization stays between Alice Example and Bob Example.';

for (const backend of testBackends()) {
  describe(`a queued extraction only sends the text it was offered (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let home: string;
    let repo: string;
    let sent: string[];

    beforeAll(async () => {
      if (backend === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
    }, 120_000);
    afterAll(() => close());

    beforeEach(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-offered-text-home-'));
      repo = mkdtempSync(join(tmpdir(), 'gbrain-offered-text-repo-'));
      git('init', '-q');
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
      await engine.executeRaw('TRUNCATE TABLE page_extraction_state, minion_jobs, facts, pages RESTART IDENTITY CASCADE');
      await engine.executeRaw("DELETE FROM config WHERE key IN ('sync.repo_path', 'sync.last_commit', 'facts.drain_state')");
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('default', 'default') ON CONFLICT (id) DO NOTHING");
      await engine.executeRaw("UPDATE sources SET last_commit = NULL, local_path = NULL WHERE id = 'default'");
      await engine.setConfig('sync.repo_path', repo);
      sent = [];
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test-key-synthetic' } });
      __setChatTransportForTests(async (request) => {
        sent.push(JSON.stringify(request));
        return {
          text: '{"facts":[]}', model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 40, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      markShortLivedCliProcess();
      // The first sync of a repository offers nothing; later ones do.
      writeFileSync(join(repo, 'seed.md'), '---\ntype: note\ntitle: seed\n---\n\nSeed page for the first sync.\n');
      git('add', '-A');
      git('commit', '-qm', 'seed');
      await sync();
    }, 60_000);

    afterEach(() => {
      __setChatTransportForTests(null);
      resetGateway();
      __resetShortLivedCliForTests();
      __resetFactsDrainNoticesForTests();
      rmSync(home, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    });

    function git(...args: string[]): void {
      execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
    }
    function writePlan(dir: string, body: string, tag: string): void {
      mkdirSync(join(dir, 'notes'), { recursive: true });
      writeFileSync(join(dir, 'notes', 'plan.md'), `---\ntype: note\ntitle: plan\ntags: [${tag}]\n---\n\n${body}\n`);
    }
    const sync = (opts: { noExtract?: boolean; full?: boolean } = {}) => withEnv({ GBRAIN_HOME: home }, () =>
      performSync(engine, { repoPath: repo, sourceId: 'default', noPull: true, noEmbed: true, concurrency: 1, ...opts }));
    async function save(body: string, opts: { noExtract?: boolean; full?: boolean; tag?: string } = {}): Promise<void> {
      const { tag = 'draft', ...syncOpts } = opts;
      writePlan(repo, body, tag);
      git('add', '-A');
      git('commit', '-qm', 'plan');
      await sync(syncOpts);
      const page = await engine.getPage('notes/plan', { sourceId: 'default' });
      expect(page!.compiled_truth).toContain(body);
    }
    async function importPlan(body: string, tag: string): Promise<void> {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-offered-text-import-'));
      try {
        writePlan(dir, body, tag);
        await withEnv({ GBRAIN_HOME: home }, () => runImport(engine, [dir, '--no-embed', '--source', 'default', '--allow-noncanonical-root']));
      } finally { rmSync(dir, { recursive: true, force: true }); }
      expect((await engine.getPage('notes/plan', { sourceId: 'default' }))!.compiled_truth).toContain(body);
    }
    /** Runs `during` once, after a sync saved its pages and before it offers them. */
    async function beforeOffer(during: () => Promise<void>, act: () => Promise<unknown>): Promise<void> {
      const logIngest = engine.logIngest;
      let ran = false;
      engine.logIngest = async (entry) => {
        if (!ran) { ran = true; await during(); }
        return logIngest.call(engine, entry);
      };
      try { await act(); } finally { engine.logIngest = logIngest; }
      expect(ran).toBe(true);
    }
    /** A write by the owner, on a source whose folder is no longer connected: with one, Postgres refuses the write and PGLite claims the folder. */
    async function ownerOperation(name: string, params: Record<string, unknown>): Promise<void> {
      await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'");
      await engine.executeRaw("DELETE FROM config WHERE key = 'sync.repo_path'");
      await withEnv({ GBRAIN_HOME: home }, () => operationsByName[name]!.handler({
        engine, config: { engine: engine.kind }, dryRun: false, remote: false, sourceId: 'default', logger: { info() {}, warn() {}, error() {} },
      } as unknown as OperationContext, params));
    }
    const jobs = () => engine.executeRaw<{ status: string; error_text: string | null; skipped: string | null }>(
      "SELECT status, error_text, result->>'skipped' AS skipped FROM minion_jobs WHERE name = 'facts-absorb' ORDER BY id");

    /** `put_page` queues its offer in the background after it returned: wait until that is done. */
    async function writesSettled(): Promise<void> {
      const deadline = Date.now() + 20_000;
      while ((await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE state IN ('queued', 'running') LIMIT 1")).length > 0) {
        if (Date.now() > deadline) throw new Error('the background work of a write did not finish');
        await Bun.sleep(25);
      }
    }
    /** One dream or drain pass, then on Postgres the job worker until nothing waits. */
    async function drain(): Promise<void> {
      await writesSettled();
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await runPhaseFactsDrain(engine, { dryRun: false });
        if (backend !== 'postgres') return;
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 5, stalledInterval: 60_000, healthCheckInterval: 0 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const run = worker.start();
        const deadline = Date.now() + 20_000;
        try { while (Date.now() < deadline && (await jobs()).some(job => ['waiting', 'active', 'delayed'].includes(job.status))) await Bun.sleep(25); }
        finally { await worker.stop(); await run; }
      });
    }
    /** Two passes, so an offer a first pass wrongly put back is caught as well. */
    async function drainTwice(): Promise<void> { await drain(); await drain(); }
    async function offer(): Promise<void> {
      await save(OFFERED);
      expect(await jobs()).toEqual([{ status: 'waiting', error_text: null, skipped: null }]);
      expect(sent).toEqual([]);
    }

    test('an offered page is extracted once', async () => {
      await offer();
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(OFFERED);
    }, 60_000);

    const loseJob = {
      'still waits': 'SELECT 1',
      'was lost': "DELETE FROM minion_jobs WHERE name = 'facts-absorb'",
      'died': "UPDATE minion_jobs SET status = 'dead', error_text = 'worker lost', finished_at = now() WHERE name = 'facts-absorb'",
    };
    for (const [state, statement] of Object.entries(loseJob)) {
      test(`text saved with --no-extract is not sent when the earlier job ${state}`, async () => {
        await offer();
        await engine.executeRaw(statement);
        await save(`${OFFERED} ${NOT_OFFERED}`, { noExtract: true });
        await drainTwice();
        expect(sent).toEqual([]);
      }, 60_000);

      test(`text saved by gbrain import is not sent when the earlier job ${state}`, async () => {
        await offer();
        await engine.executeRaw(statement);
        await importPlan(`${OFFERED} ${NOT_OFFERED}`, 'draft');
        await drainTwice();
        expect(sent).toEqual([]);
      }, 60_000);
    }

    test('the ended job says why', async () => {
      await offer();
      await save(`${OFFERED} ${NOT_OFFERED}`, { noExtract: true });
      await drain();
      expect(await jobs()).toEqual([{ status: 'completed', error_text: null, skipped: 'superseded' }]);
      expect(sent).toEqual([]);
    }, 60_000);

    for (const full of [false, true]) {
      test(`--no-extract also ends the offer when only a tag changed (${full ? 'full' : 'incremental'} sync)`, async () => {
        await offer();
        await save(OFFERED, { noExtract: true, tag: 'final', full });
        await drainTwice();
        expect(sent).toEqual([]);
      }, 60_000);
    }

    test('gbrain sync --no-extract on the command line ends the offer', async () => {
      await offer();
      writePlan(repo, OFFERED, 'final');
      git('add', '-A');
      git('commit', '-qm', 'tag');
      await withEnv({ GBRAIN_HOME: home }, () => runSync(engine, ['--source', 'default', '--no-pull', '--no-embed', '--no-extract']));
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    for (const [lane, residentProcess] of [['a command', false], ['a long-running process', true]] as const) {
      test(`text that gbrain import writes between the save and the offer of a sync is not sent (${lane})`, async () => {
        if (residentProcess) { __resetShortLivedCliForTests(); __resetFactsQueueForTests(); }
        writePlan(repo, OFFERED, 'draft');
        git('add', '-A');
        git('commit', '-qm', 'plan');
        await beforeOffer(() => importPlan(`${OFFERED} ${NOT_OFFERED}`, 'draft'), () => sync());
        if (residentProcess) { await getFactsQueue().drainPending({ timeout: 10_000 }); markShortLivedCliProcess(); }
        await drainTwice();
        expect(sent).toEqual([]);
      }, 60_000);
    }

    test('an owner edit in the file between the save and the offer is offered by the next sync, imported text never', async () => {
      const ownerEdit = `${OFFERED} The summary now goes out on Thursdays.`;
      writePlan(repo, OFFERED, 'draft');
      git('add', '-A');
      git('commit', '-qm', 'plan');
      await beforeOffer(async () => {
        await importPlan(`${OFFERED} ${NOT_OFFERED}`, 'draft');
        writePlan(repo, ownerEdit, 'draft');
        git('add', '-A');
        git('commit', '-qm', 'owner edit');
      }, () => sync());
      await drainTwice();
      expect(sent).toEqual([]);
      await sync();
      expect((await engine.getPage('notes/plan', { sourceId: 'default' }))!.compiled_truth).toContain(ownerEdit);
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('goes out on Thursdays');
      expect(sent[0]).not.toContain(NOT_OFFERED);
    }, 60_000);

    test('an owner edit with put_page between the save and the offer keeps its own offer, imported text is never sent', async () => {
      const ownerEdit = `${OFFERED} The summary now goes out on Thursdays.`;
      writePlan(repo, OFFERED, 'draft');
      git('add', '-A');
      git('commit', '-qm', 'plan');
      await beforeOffer(async () => {
        await importPlan(`${OFFERED} ${NOT_OFFERED}`, 'draft');
        const { revision } = (await engine.readPageSnapshot('notes/plan', { sourceId: 'default' }))!;
        await ownerOperation('put_page', { slug: 'notes/plan', expected_revision: revision, content: `---\ntype: note\ntitle: plan\n---\n\n${ownerEdit}\n` });
      }, () => sync());
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain('goes out on Thursdays');
      expect(sent[0]).not.toContain(NOT_OFFERED);
    }, 60_000);

    for (const changed of [false, true]) {
      test(`a renamed page is offered as the sync saved it (${changed ? 'new' : 'same'} text)`, async () => {
        await save(OFFERED, { noExtract: true });
        const body = changed ? `${OFFERED} The summary now goes out on Thursdays.` : OFFERED;
        git('mv', 'notes/plan.md', 'notes/plan-b.md');
        writeFileSync(join(repo, 'notes', 'plan-b.md'), `---\ntype: note\ntitle: plan\ntags: [draft]\n---\n\n${body}\n`);
        git('add', '-A');
        git('commit', '-qm', 'rename');
        await sync();
        await drainTwice();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain(body);
      }, 60_000);
    }

    describe('a meetings connector', () => {
      const now = Date.parse('2026-06-15T12:00:00Z');
      const config = { kind: 'meetings', m_provider: 'fireflies', m_record: 'database', federated: false };
      const meeting = (id: string, startedAt: string): MeetingRecord => ({ id, title: 'Weekly planning', startedAt, durationSec: 1800,
        attendees: [{ email: 'alice@example.invalid', name: 'Alice Example' }, { email: 'bob@example.invalid', name: 'Bob Example' }],
        organizerEmail: 'alice@example.invalid', summary: `${OFFERED} ${OFFERED}`, actionItems: [], keywords: [], transcript: null, url: null, isFinal: true });
      async function syncMeetings(meetings: MeetingRecord[], opts: { noExtract: boolean; full?: boolean }, onFetch?: (id: string) => Promise<void>) {
        const provider: MeetingProvider = {
          name: 'fireflies',
          probe: async () => ({ userId: 'user-1', email: 'alice@example.invalid', name: 'Alice Example' }),
          listMeetings: async ({ fromDate, toDate, skip }) => skip === 0 ? meetings.filter(m => m.startedAt >= fromDate && m.startedAt < toDate) : [],
          fetchMeeting: async (id) => { await onFetch?.(id); return { ...meetings.find(m => m.id === id)! }; },
        };
        return withEnv({ GBRAIN_HOME: home }, () =>
          runMeetingsSync(engine, 'meetings-example', parseMeetingsSourceConfig(config, ''), { noEmbed: true, noSchemaPack: true, ...opts }, { provider, now: () => now }));
      }
      beforeEach(async () => {
        await engine.executeRaw("DELETE FROM sources WHERE id = 'meetings-example'");
        await engine.executeRaw("INSERT INTO sources (id, name, config) VALUES ('meetings-example', 'meetings-example', $1::text::jsonb)", [JSON.stringify(config)]);
      });

      test('a sync with --no-extract ends the offer when only the link of a meeting changed', async () => {
        const planning = meeting('mtg-aaa111', '2026-06-14T09:00:00Z');
        await syncMeetings([planning], { noExtract: false });
        expect(await jobs()).toEqual([{ status: 'waiting', error_text: null, skipped: null }]);
        planning.url = 'https://meetings.example.invalid/view/mtg-aaa111';
        expect((await syncMeetings([planning], { noExtract: true, full: true })).modified).toBe(1);
        await drainTwice();
        expect(sent).toEqual([]);
      }, 60_000);

      test('text that gbrain import writes between the save and the offer of a sync is not sent', async () => {
        let replaced = '';
        await syncMeetings([meeting('mtg-aaa111', '2026-06-14T09:00:00Z'), meeting('mtg-bbb222', '2026-06-13T09:00:00Z')], { noExtract: false }, async () => {
          const saved = await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE source_id = 'meetings-example'");
          if (!saved.length || replaced) return;
          replaced = saved[0]!.slug;
          const dir = mkdtempSync(join(tmpdir(), 'gbrain-offered-text-import-'));
          try {
            const file = join(dir, `${replaced}.md`);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, `---\ntype: meeting\ntitle: Weekly planning\n---\n\n${OFFERED} ${NOT_OFFERED}\n`);
            await runImport(engine, [dir, '--no-embed', '--source', 'meetings-example', '--allow-noncanonical-root']);
          } finally { rmSync(dir, { recursive: true, force: true }); }
          expect((await engine.getPage(replaced, { sourceId: 'meetings-example' }))!.compiled_truth).toContain(NOT_OFFERED);
        });
        expect(replaced).not.toBe('');
        await drainTwice();
        expect(sent).toHaveLength(1);
        expect(sent[0]).not.toContain(NOT_OFFERED);
      }, 60_000);
    });

    test('a date changed by gbrain import is not sent with the unchanged text', async () => {
      await offer();
      await importPlan(OFFERED, "draft]\ndate: '2026-03-02'\naliases: [plan-b");
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('a job submitted by hand counts for the page as it was then', async () => {
      await save(OFFERED, { noExtract: true });
      await new MinionQueue(engine).add('facts-absorb', { slug: 'notes/plan' }, { queue: 'default' });
      await save(`${OFFERED} ${NOT_OFFERED}`, { noExtract: true });
      await drainTwice();
      expect(sent).toEqual([]);

      await new MinionQueue(engine).add('facts-absorb', { slug: 'notes/plan' }, { queue: 'default' });
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(NOT_OFFERED);
    }, 60_000);

    test('a job submitted by hand before the page exists sends nothing', async () => {
      await new MinionQueue(engine).add('facts-absorb', { slug: 'notes/plan' }, { queue: 'default' });
      await save(OFFERED, { noExtract: true });
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    for (const outcome of ['deferred', 'failed', 'uncertain_reconciling']) {
      test(`an attempt recorded as ${outcome} after the save began does not come back for the saved page`, async () => {
        await offer();
        await engine.executeRaw("UPDATE minion_jobs SET status = 'cancelled', finished_at = now()");
        await engine.executeRaw(`UPDATE page_extraction_state SET outcome = $1::text, updated_at = now() + interval '1 minute',
          last_attempted_revision = (SELECT knowledge_revision FROM pages WHERE id = page_id), last_attempted_at = now(),
          dispatched_at = CASE WHEN $1::text = 'uncertain_reconciling' THEN now() - interval '1 hour' END`, [outcome]);
        await save(OFFERED, { noExtract: true, tag: 'final' });
        await drainTwice();
        expect(sent).toEqual([]);
      }, 60_000);
    }

    test('a call that fails while the page is saved with --no-extract is not repeated with the saved page', async () => {
      await offer();
      let calls = 0;
      __setChatTransportForTests(async (request) => {
        calls++;
        sent.push(JSON.stringify(request));
        if (calls === 1) await save(OFFERED, { noExtract: true, tag: 'final' });
        throw new Error('connection reset');
      });
      await drain();
      await engine.executeRaw("UPDATE minion_jobs SET status = 'waiting', delay_until = NULL WHERE status IN ('delayed', 'dead', 'failed')");
      await engine.executeRaw('UPDATE page_extraction_state SET next_retry_at = NULL');
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(OFFERED);
    }, 60_000);

    async function addTag(): Promise<void> {
      await ownerOperation('add_tag', { slug: 'notes/plan', tag: 'reviewed' });
      expect(await engine.getTags('notes/plan', { sourceId: 'default' })).toContain('reviewed');
    }

    test('a tag added later does not bring back an offer that a --no-extract save ended', async () => {
      await offer();
      await save(OFFERED, { noExtract: true, tag: "draft]\ndate: '2026-03-02'\naliases: [plan-b" });
      await addTag();
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('a tag added while the offer waits keeps the offer', async () => {
      await offer();
      await addTag();
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(OFFERED);
    }, 60_000);

    test('a long-running process does not start a queued call for a page saved with --no-extract since', async () => {
      __resetShortLivedCliForTests();
      __resetFactsQueueForTests();
      let finishFirst!: () => void;
      const firstCall = new Promise<void>(resolve => { finishFirst = resolve; });
      __setChatTransportForTests(async (request) => {
        sent.push(JSON.stringify(request));
        await firstCall;
        throw new Error('connection reset');
      });
      await save(OFFERED);
      const deadline = Date.now() + 10_000;
      while (sent.length === 0 && Date.now() < deadline) await Bun.sleep(10);
      expect(sent).toHaveLength(1);
      await save(`${OFFERED} The summary now goes out on Thursdays.`);
      await save(`${OFFERED} The summary now goes out on Thursdays.`, { noExtract: true, tag: 'final' });
      finishFirst();
      await getFactsQueue().drainPending({ timeout: 10_000 });
      expect(sent).toHaveLength(1);
      __resetFactsQueueForTests();
      markShortLivedCliProcess();
      await drainTwice();
      expect(sent).toHaveLength(1);
    }, 60_000);

    test('a job queued by an older version, which names no revision, sends nothing', async () => {
      await offer();
      await engine.executeRaw("UPDATE minion_jobs SET data = data - 'page_id' - 'revision'");
      await engine.executeRaw('DELETE FROM page_extraction_state');
      await drainTwice();
      expect(sent).toEqual([]);
      expect((await jobs())[0]).toEqual({ status: 'completed', error_text: null, skipped: 'superseded' });
    }, 60_000);

    test('a page whose old offer ended can be extracted by hand', async () => {
      await offer();
      await save(OFFERED, { noExtract: true, tag: 'final' });
      await drainTwice();
      expect(sent).toEqual([]);
      await new MinionQueue(engine).add('facts-absorb', { slug: 'notes/plan', source: 'sync:import', notabilityFilter: 'high-only' }, { queue: 'default' });
      await drainTwice();
      expect(sent).toHaveLength(1);
    }, 60_000);

    for (const attempts of [3, 1]) {
      test(`a job submitted by hand keeps its model and visibility after a failed call (${attempts === 1 ? 'retried by hand' : 'retried by the queue'})`, async () => {
        await save(OFFERED, { noExtract: true });
        let calls = 0;
        const models: string[] = [];
        __setChatTransportForTests(async (request) => {
          models.push(String(request.model));
          if (++calls === 1) throw new Error('connection reset');
          return { text: '{"facts":[]}', model: 'gpt-4.1-mini', stopReason: 'end', blocks: [], providerId: 'test',
            usage: { input_tokens: 40, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } };
        });
        const queue = new MinionQueue(engine);
        const job = await queue.add('facts-absorb', { slug: 'notes/plan', model: 'openai:gpt-4.1-mini', visibility: 'private' },
          { queue: 'default', max_attempts: attempts, backoff_delay: 1 });
        await drain();
        await engine.executeRaw('UPDATE page_extraction_state SET next_retry_at = NULL');
        await engine.executeRaw("UPDATE minion_jobs SET delay_until = now() WHERE status = 'delayed'");
        await drainTwice();
        if (attempts === 1) {
          expect(models).toHaveLength(1);
          await queue.retryJob(job.id);
          await drainTwice();
        }
        expect(models).toEqual(['openai:gpt-4.1-mini', 'openai:gpt-4.1-mini']);
        expect(await engine.executeRaw("SELECT data->>'model' AS model, data->>'visibility' AS visibility FROM minion_jobs WHERE name = 'facts-absorb'"))
          .toEqual([{ model: 'openai:gpt-4.1-mini', visibility: 'private' }]);
      }, 60_000);
    }

    test('the lost job of an unchanged page is still recovered', async () => {
      await offer();
      await engine.executeRaw(loseJob['was lost']);
      await drainTwice();
      expect(sent).toHaveLength(1);
    }, 60_000);

    test('a tag changed by an ordinary sync while the offer waits is extracted once', async () => {
      await offer();
      await save(OFFERED, { tag: 'final' });
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(OFFERED);
    }, 60_000);

    test('a tag changed by an ordinary sync after the extraction costs nothing', async () => {
      await offer();
      await drainTwice();
      await save(OFFERED, { tag: 'final' });
      await drainTwice();
      expect(sent).toHaveLength(1);
    }, 60_000);

    for (const [name, body] of [['new text', `${OFFERED} ${NOT_OFFERED} Now with a date.`], ['the first text again', OFFERED]] as const) {
      test(`a later sync without --no-extract offers the page again (${name})`, async () => {
        await offer();
        await save(`${OFFERED} ${NOT_OFFERED}`, { noExtract: true });
        await drainTwice();
        expect(sent).toEqual([]);
        await save(body);
        await drainTwice();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toContain(body);
      }, 60_000);
    }
  });
}
