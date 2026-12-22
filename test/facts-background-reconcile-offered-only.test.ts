/**
 * Background facts recovery never pays for a page that no write offered for extraction (#13320).
 *
 * Protects: on an upgraded brain without managed persistence, `gbrain import`, `gbrain sync --no-extract` and a sync past
 * the 50-page extraction limit stay free after the write: neither the job worker's reconcile timer nor the resident
 * consumer's upkeep queues them. A page a write did offer is still recovered once its queued job is lost.
 * Fails when: a background reconciler discovers pages by revision or by a missing coverage row instead of by the
 * pending mark the write left.
 * Seams: the chat transport is a stand-in that counts calls; the reconcile cadence is shortened.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { performSync } from '../src/commands/sync.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetShortLivedCliForTests, markShortLivedCliProcess } from '../src/core/facts/cli-process-mode.ts';
import { FACTS_DURABLE_SINCE_KEY } from '../src/core/facts/durable-coverage.ts';
import { __setFactsReconcileIntervalForTests } from '../src/core/minions/facts-reconcile-timer.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { v358 } from '../src/core/schema-migrations/v358-derived-coverage-state.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const UPKEEP_PASSES = 11;
const PAST_SYNC_LIMIT = 51;

for (const backend of testBackends()) {
  for (const resident of ['job worker', 'serve consumer'] as const) {
    describe(`background facts recovery pays only for offered pages (${backend}, ${resident})`, () => {
      let engine: BrainEngine;
      let close: () => Promise<void>;
      let home: string;
      let repo: string;
      let paidCalls: number;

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
        home = mkdtempSync(join(tmpdir(), 'gbrain-offered-home-'));
        repo = mkdtempSync(join(tmpdir(), 'gbrain-offered-repo-'));
        git('init', '-q');
        await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await engine.executeRaw('TRUNCATE TABLE page_extraction_state, minion_jobs, facts, pages RESTART IDENTITY CASCADE');
        await engine.executeRaw('DELETE FROM config WHERE key IN ($1, $2, $3)', [FACTS_DURABLE_SINCE_KEY, 'sync.repo_path', 'sync.last_commit']);
        await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('default', 'default') ON CONFLICT (id) DO NOTHING");
        await engine.executeRaw("UPDATE sources SET last_commit = NULL, local_path = NULL WHERE id = 'default'");
        await engine.setConfig('sync.repo_path', repo);

        paidCalls = 0;
        configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test-key-synthetic' } });
        __setChatTransportForTests(async () => {
          paidCalls++;
          return {
            text: '{"facts":[]}', model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
            usage: { input_tokens: 40, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
          };
        });
        markShortLivedCliProcess();

        // An upgraded brain: it held a page when the coverage migration recorded its cutoff.
        await commitNotes(['before-upgrade']);
        await sync({ noExtract: true });
        await engine.executeRaw("UPDATE pages SET updated_at = now() - interval '1 day'");
        await v358.handler!(engine);
        expect(await engine.getConfig(FACTS_DURABLE_SINCE_KEY)).toBeTruthy();
      }, 60_000);

      afterEach(() => {
        __setFactsReconcileIntervalForTests(null);
        __setChatTransportForTests(null);
        resetGateway();
        __resetShortLivedCliForTests();
        rmSync(home, { recursive: true, force: true });
        rmSync(repo, { recursive: true, force: true });
      });

      function git(...args: string[]): void {
        execFileSync('git', ['-C', repo, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
      }
      function writeNotes(dir: string, names: string[], extra = ''): void {
        mkdirSync(join(dir, 'notes'), { recursive: true });
        for (const name of names) {
          writeFileSync(join(dir, 'notes', `${name}.md`),
            `---\ntype: note\ntitle: ${name}\n---\n\nAlice Example leads ${name} at Acme Example and sends Bob Example the plan every Friday.${extra}\n`);
        }
      }
      function commitNotes(names: string[], extra = ''): void {
        writeNotes(repo, names, extra);
        git('add', '-A');
        git('commit', '-qm', 'notes');
      }
      const named = (count: number) => Array.from({ length: count }, (_, i) => `project-${i}`);
      const sync = (opts: { noExtract?: boolean } = {}) =>
        performSync(engine, { repoPath: repo, sourceId: 'default', noPull: true, noEmbed: true, concurrency: 1, ...opts });
      const count = async (sql: string) => Number((await engine.executeRaw<{ n: number }>(sql))[0]!.n);
      const livePages = () => count("SELECT count(*)::int AS n FROM pages WHERE deleted_at IS NULL");
      const openJobs = () => count("SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'facts-absorb' AND status NOT IN ('completed', 'failed', 'dead', 'cancelled')");

      async function workJobs(until: () => Promise<boolean>): Promise<void> {
        const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 5, stalledInterval: 60_000, healthCheckInterval: 0 });
        worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
        const run = worker.start();
        const deadline = Date.now() + 20_000;
        try { while (Date.now() < deadline && !(await until())) await Bun.sleep(25); }
        finally { await worker.stop(); await run; }
      }

      /** The brain's resident process runs its recovery passes, then every job they queued runs. */
      async function leaveToResident(): Promise<void> {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          if (resident === 'job worker') {
            let passes = 0;
            const counted = new Proxy(engine, {
              get(target, prop) {
                const value = Reflect.get(target, prop, target);
                if (typeof value !== 'function') return value;
                return (...args: unknown[]) => {
                  if (prop === 'executeRaw' && String(args[0]).includes('page_extraction_state s') && String(args[0]).includes('LIMIT')) passes++;
                  return value.apply(target, args);
                };
              },
            }) as BrainEngine;
            __setFactsReconcileIntervalForTests(5);
            const worker = new MinionWorker(counted, { queue: 'default', pollInterval: 5, stalledInterval: 60_000, healthCheckInterval: 0 });
            worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
            const run = worker.start();
            const deadline = Date.now() + 20_000;
            try { while (Date.now() < deadline && (passes < UPKEEP_PASSES || await openJobs() > 0)) await Bun.sleep(25); }
            finally { await worker.stop(); await run; }
            expect(passes).toBeGreaterThanOrEqual(UPKEEP_PASSES);
            return;
          }
          const consumer = new PersistenceConsumer(engine, { engine: backend }, async () => { throw new Error('no write is prepared here'); },
            { hostId: randomUUID(), pollMs: 25, idleMaxMs: 50, factsReconcileMs: 1, onError: () => {} });
          const upkeep = consumer as unknown as { nextMaintenance: number; maintenanceWorker?: Promise<unknown> };
          const deadline = Date.now() + 20_000;
          for (let passes = 0; passes < UPKEEP_PASSES;) {
            expect(Date.now()).toBeLessThan(deadline);
            upkeep.nextMaintenance = 0;
            await consumer.tick();
            if (upkeep.maintenanceWorker) { await upkeep.maintenanceWorker; passes++; }
            await Bun.sleep(2);
          }
          await consumer.stop();
          __setFactsReconcileIntervalForTests(0);
          await workJobs(async () => await openJobs() === 0);
        });
      }

      test('gbrain import is never followed by a paid call', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'gbrain-offered-import-'));
        try {
          writeNotes(dir, named(8));
          await runImport(engine, [dir, '--no-embed', '--source', 'default', '--allow-noncanonical-root']);
        } finally { rmSync(dir, { recursive: true, force: true }); }
        expect(await livePages()).toBe(9);
        await leaveToResident();
        expect(paidCalls).toBe(0);
      }, 60_000);

      test('gbrain sync --no-extract is never followed by a paid call', async () => {
        commitNotes(named(8));
        await sync({ noExtract: true });
        expect(await livePages()).toBe(9);
        await leaveToResident();
        expect(paidCalls).toBe(0);
      }, 60_000);

      test('a sync past the extraction limit is never followed by a paid call', async () => {
        commitNotes(named(PAST_SYNC_LIMIT));
        await sync();
        expect(await livePages()).toBe(PAST_SYNC_LIMIT + 1);
        await leaveToResident();
        expect(paidCalls).toBe(0);
      }, 60_000);

      test('an extracted page changed by gbrain sync --no-extract is not paid for again', async () => {
        commitNotes(named(4));
        await sync();
        await leaveToResident();
        expect(paidCalls).toBe(4);
        commitNotes(named(4), ' The plan now covers two teams.');
        await sync({ noExtract: true });
        await leaveToResident();
        expect(paidCalls).toBe(4);
      }, 60_000);

      test('text written by gbrain sync --no-extract over a page whose queued job was lost is not paid for', async () => {
        commitNotes(named(4));
        await sync();
        expect(await openJobs()).toBe(4);
        await engine.executeRaw('DELETE FROM minion_jobs');
        commitNotes(named(3), ' The plan now covers two teams.');
        await sync({ noExtract: true });
        await leaveToResident();
        expect(paidCalls).toBe(1);
        commitNotes(named(3), ' The plan now covers three teams.');
        await sync();
        await leaveToResident();
        expect(paidCalls).toBe(4);
      }, 60_000);

      test('control: a synced page whose queued job was lost is recovered once, beside pages nobody offered', async () => {
        commitNotes(named(3));
        await sync();
        expect(await openJobs()).toBe(3);
        await engine.executeRaw('DELETE FROM minion_jobs');
        commitNotes(['left-out-a', 'left-out-b']);
        await sync({ noExtract: true });
        await leaveToResident();
        expect(paidCalls).toBe(3);
        expect(await count("SELECT count(*)::int AS n FROM page_extraction_state WHERE outcome = 'covered_empty'")).toBe(3);
      }, 60_000);
    });
  }
}
