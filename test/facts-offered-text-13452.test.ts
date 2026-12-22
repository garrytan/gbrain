/**
 * A queued fact extraction only sends the text it was offered (#13452).
 *
 * Protects: on a brain without managed persistence, text saved with `gbrain sync --no-extract` (or by `gbrain import`)
 * never reaches the paid model through an earlier offer for the same page, whether that offer's job still waits, was
 * lost or died, until a later save offers the page again. Text that was offered and did not change is still extracted.
 * Fails when: the job or the reconciler reads the page as it is now without comparing it to what was offered.
 * Seams: the chat transport is a stand-in that keeps every request.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync, runSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import { claimDerivedCoverageLeaseSql } from '../src/core/engine-sql/derived-coverage.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetShortLivedCliForTests, markShortLivedCliProcess } from '../src/core/facts/cli-process-mode.ts';
import { __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { markFactsDispatched } from '../src/core/facts/durable-coverage.ts';
import { withdrawFactsOffers } from '../src/core/facts/offered-text.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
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
      performSync(engine, { repoPath: repo, sourceId: 'default', noPull: true, noEmbed: true, concurrency: 1, ...opts, factsDeclined: opts.noExtract }));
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
    const jobs = () => engine.executeRaw<{ status: string; error_text: string | null; skipped: string | null }>(
      "SELECT status, error_text, result->>'skipped' AS skipped FROM minion_jobs WHERE name = 'facts-absorb' ORDER BY id");

    /** One dream or drain pass, then on Postgres the job worker until nothing waits. */
    async function drain(): Promise<void> {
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
      expect(await jobs()).toEqual([{ status: 'cancelled', error_text: 'no_extract: the page was saved again with --no-extract', skipped: null }]);

      await engine.executeRaw('DELETE FROM minion_jobs');
      await save(OFFERED);
      await importPlan(`${OFFERED} ${NOT_OFFERED}`, 'draft');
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
      expect((await jobs()).map(job => job.status)).toEqual(['cancelled']);
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('a sync that leaves extraction to another phase keeps the offer', async () => {
      await offer();
      writePlan(repo, OFFERED, 'final');
      git('add', '-A');
      git('commit', '-qm', 'tag');
      await withEnv({ GBRAIN_HOME: home }, () =>
        performSync(engine, { repoPath: repo, sourceId: 'default', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(OFFERED);
    }, 60_000);

    test('--no-extract also ends a job submitted by hand without a source', async () => {
      await save(OFFERED, { noExtract: true });
      await new MinionQueue(engine).add('facts-absorb', { slug: 'notes/plan' }, { queue: 'default' });
      await save(`${OFFERED} ${NOT_OFFERED}`, { noExtract: true });
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('--no-extract also ends an attempt that was interrupted while it checked what the last one sent', async () => {
      await offer();
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw(`UPDATE page_extraction_state SET outcome = 'uncertain_reconciling', dispatched_at = now() - interval '1 hour',
        last_attempted_revision = (SELECT knowledge_revision FROM pages WHERE id = page_id), last_attempted_at = now() - interval '1 hour',
        in_flight_owner = 'gone', in_flight_attempt_id = gen_random_uuid(), in_flight_lease_expires_at = now() - interval '1 minute'`);
      await save(OFFERED, { noExtract: true, tag: 'final' });
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('--no-extract stops a worker that has the page but has not called the model yet', async () => {
      await offer();
      const page = (await engine.executeRaw<{ id: number; revision: string }>("SELECT id, knowledge_revision::text AS revision FROM pages WHERE slug = 'notes/plan'"))[0]!;
      expect((await new MinionQueue(engine).claim('worker', 60_000, 'default', ['facts-absorb']))!.name).toBe('facts-absorb');
      const claim = await claimDerivedCoverageLeaseSql(engine, { pageId: Number(page.id), readRevision: page.revision, owner: 'worker' });
      expect(claim.claimed).toBe(true);
      await withdrawFactsOffers(engine, 'default', { since: null, slugs: ['notes/plan'] });
      expect(await markFactsDispatched(engine, Number(page.id), claim.claimed ? claim.attemptId : '')).toBe(false);
      expect((await jobs()).map(job => job.status)).toEqual(['cancelled']);
      expect((await claimDerivedCoverageLeaseSql(engine, { pageId: Number(page.id), readRevision: page.revision, owner: 'worker' })).claimed).toBe(false);
    }, 60_000);

    test('--no-extract also ends the offer when the run does not list the pages it saved', async () => {
      await offer();
      const since = (await engine.executeRaw<{ at: string }>('SELECT clock_timestamp()::text AS at'))[0]!.at;
      await importPlan(OFFERED, 'final');
      await withdrawFactsOffers(engine, 'default', { since, slugs: [] });
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('an offer made while the --no-extract run was going stays', async () => {
      const since = (await engine.executeRaw<{ at: string }>('SELECT clock_timestamp()::text AS at'))[0]!.at;
      await offer();
      await withdrawFactsOffers(engine, 'default', { since, slugs: [] });
      await drainTwice();
      expect(sent).toHaveLength(1);
    }, 60_000);

    test('a job queued by an older version, without a page id, revision or waiting mark, does not send changed text', async () => {
      await offer();
      await engine.executeRaw("UPDATE minion_jobs SET data = data - 'page_id' - 'revision'");
      await engine.executeRaw('DELETE FROM page_extraction_state');
      await importPlan(`${OFFERED} ${NOT_OFFERED}`, 'draft');
      await drainTwice();
      expect(sent).toEqual([]);
    }, 60_000);

    test('a tag change that says nothing about extraction keeps the offer', async () => {
      await offer();
      await importPlan(OFFERED, 'final');
      await drainTwice();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain(OFFERED);
    }, 60_000);

    test('the lost job of an unchanged page is still recovered', async () => {
      await offer();
      await engine.executeRaw(loseJob['was lost']);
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
