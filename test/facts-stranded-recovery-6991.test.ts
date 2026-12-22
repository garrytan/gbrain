/**
 * GST-6991 Outcome 2: Safe, revision-checked, idempotent recovery for already
 * stranded (dead) `facts-absorb` jobs via `recoverStrandedFactsAbsorb` and
 * `gbrain facts retry-dead --dry-run / --apply`.
 *
 * Proves on BOTH PGLite and PostgreSQL 16 (synthetic brains only):
 *   - `--dry-run` read-only preview with zero side effects (before/after DB snapshot identical),
 *   - 100% aggregate reconciliation across all 5 disjoint categories:
 *     (a) sync_collision, (b) stale_superseded (superseded, deleted, revoked),
 *     (c) already_completed, (d) in_flight (including duplicate dead rows for same target),
 *     (e) unknown (provider error, structured refusal, and busy-prose job lacking ingest_log proof),
 *   - Idempotent `--apply` across repeated runs (before drain, after drain) with zero
 *     double-extraction or duplicate publication, and post-recovery withdrawal enforcement,
 *   - Real CLI command dispatch (`runFactsCommand`) and flag validation.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { localHostId, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { claimPersistenceEffect } from '../src/core/persistence/effect-journal.ts';
import { dispatchFactsBackstopEffect } from '../src/core/persistence/effect-facts.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { recoverStrandedFactsAbsorb } from '../src/core/facts/stranded-recovery.ts';
import { runFactsCommand } from '../src/commands/facts.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };

for (const backend of testBackends()) {
  describe(`GST-6991 Outcome 2 (${backend}): safe revision-checked recovery for stranded facts-absorb jobs`, () => {
    let engine: BrainEngine;
    let closeEngine: () => Promise<void>;
    let chatCalls = 0;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        closeEngine = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        closeEngine = () => pglite.disconnect();
      }
    }, 90_000);

    afterEach(async () => {
      await disposePersistenceConsumer(engine);
    });

    afterAll(async () => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      resetGateway();
      if (engine) await disposePersistenceConsumer(engine);
      if (closeEngine) await closeEngine();
    });

    async function waitUntil(pred: () => Promise<boolean>, ms: number): Promise<void> {
      const end = performance.now() + ms;
      while (performance.now() < end) {
        if (await pred()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      throw new Error(`waitUntil timed out after ${ms}ms`);
    }

    async function putAndDispatch(ctx: OperationContext, sourceId: string, slug: string, bodyText: string, expectedRevision?: string) {
      const content = ['---', 'type: meeting', `title: ${slug}`, '---', '', bodyText].join('\n');
      await operationsByName.put_page.handler(ctx, {
        slug,
        content,
        ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
        request_id: randomUUID(),
      });
      await disposePersistenceConsumer(engine);
      await engine.executeRaw("UPDATE persistence_effects SET next_attempt_at=now()+interval '1 hour' WHERE kind<>'facts-backstop'");
      const effect = (await claimPersistenceEffect(engine, localHostId()))!;
      expect(effect.kind).toBe('facts-backstop');
      await dispatchFactsBackstopEffect(engine, effect, localHostId());
      const [job] = await engine.executeRaw<{ id: number; data: Record<string, unknown> }>(
        "SELECT id, data FROM minion_jobs WHERE name='facts-absorb' AND data->>'sourceId'=$1 AND data->>'slug'=$2 ORDER BY id DESC LIMIT 1",
        [sourceId, slug],
      );
      return { id: Number(job!.id), data: job!.data };
    }

    async function markDead(jobId: number, errorText: string, result: Record<string, unknown> | null = null) {
      await engine.executeRaw(
        `UPDATE minion_jobs
            SET status = 'dead',
                attempts_made = 5,
                attempts_started = 5,
                error_text = $2,
                result = $3::jsonb,
                finished_at = now(),
                updated_at = now()
          WHERE id = $1`,
        [jobId, errorText, result],
      );
    }

    async function snapshotTables(sourceId: string) {
      const jobs = await engine.executeRaw(
        "SELECT id, status, attempts_made, attempts_started, error_text, result FROM minion_jobs WHERE data->>'sourceId'=$1 ORDER BY id",
        [sourceId],
      );
      const logs = await engine.executeRaw(
        "SELECT id, source_ref, summary FROM ingest_log WHERE source_id=$1 ORDER BY id",
        [sourceId],
      );
      const facts = await engine.executeRaw(
        'SELECT id, fact, expired_at FROM facts WHERE source_id=$1 ORDER BY id',
        [sourceId],
      );
      const retryCfg = await engine.getConfig('facts.absorb_retry.state');
      return JSON.stringify({ jobs, logs, facts, retryCfg }, (_k, v) => typeof v === 'bigint' ? v.toString() : v);
    }

    test('classifies all 5 categories with 100% reconciliation, zero dry-run side effects, idempotent apply, and exact-once recovery', async () => {
      const home = mkdtempSync(join(tmpdir(), `gbrain-6991-recover-${backend}-`));
      const sourceId = `recover-${randomUUID().slice(0, 8)}`;
      const CLAIM_RECOVERED = 'Alice-example approves weekly architecture notes.';
      const CLAIM_WITHDRAWN = 'Alice-example prefers Friday afternoon syncs.';
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          configureGateway({
            chat_model: 'anthropic:claude-sonnet-4-6',
            embedding_model: 'openai:text-embedding-3-large',
            embedding_dimensions: 1536,
            env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' },
          });
          __setChatTransportForTests(async (): Promise<ChatResult> => {
            chatCalls++;
            return {
              text: JSON.stringify({
                facts: [
                  { fact: CLAIM_RECOVERED, kind: 'fact', entity: 'people/alice-example', confidence: 0.9, notability: 'high' },
                  { fact: CLAIM_WITHDRAWN, kind: 'preference', entity: 'people/alice-example', confidence: 0.9, notability: 'high' },
                ],
              }),
              blocks: [],
              stopReason: 'end',
              usage,
              model: 'anthropic:claude-sonnet-4-6',
              providerId: 'anthropic',
            };
          });
          __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({
            embeddings: values.map(() => Array(1536).fill(0.01)),
          })) as never);

          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.setConfig('facts.extraction_enabled', 'true');
          const root = join(home, 'repo');
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'A registered person.' } as never, { sourceId });
          mkdirSync(join(root, 'people'), { recursive: true });
          writeFileSync(join(root, 'people/alice-example.md'), serializePageToMarkdown((await engine.getPage('people/alice-example', { sourceId }))!, []));
          await registerLocalWriter(engine, 'cli');
          await claimWorktree(engine, sourceId, root);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          const ctx = {
            engine,
            config: { engine: engine.kind },
            remote: false,
            sourceId,
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          const queue = new MinionQueue(engine);

          // Withdraw CLAIM_WITHDRAWN ahead of recovery so we also prove withdrawn claims stay blocked during recovery.
          const seeded = await operationsByName.remember.handler(ctx, {
            fact: CLAIM_WITHDRAWN,
            entity: 'people/alice-example',
            provenance: 'synthetic-test',
            content_origin: 'user_said',
            request_id: randomUUID(),
          }) as { fact_id?: number; id?: number };
          const withdrawnId = seeded.fact_id ?? seeded.id ?? (await engine.executeRaw<{ id: number }>(
            'SELECT id FROM facts WHERE source_id=$1 AND fact=$2 ORDER BY id DESC LIMIT 1',
            [sourceId, CLAIM_WITHDRAWN],
          ))[0]!.id;
          await disposePersistenceConsumer(engine);
          await operationsByName.forget.handler(ctx, { fact_id: withdrawnId, reason: 'withdrawn before recovery', request_id: randomUUID() });
          await disposePersistenceConsumer(engine);

          const body = (tag: string) => `Substantive synthetic meeting notes about ${tag} and quarterly architecture decisions. `.repeat(4);

          // (a) sync_collision: isolated live revision with all 5 attempts accounted for by write_deferred_unadmitted (writer_lock_unavailable)
          const jSync = await putAndDispatch(ctx, sourceId, 'meetings/sync-collision', body('sync-collision'));
          for (let attempt = 0; attempt < 5; attempt++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/sync-collision',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): The canonical fact writer is busy; extraction has not started.`,
            });
          }
          await markDead(jSync.id, 'The canonical fact writer is busy; extraction has not started.');

          // (a-dup) non-overlapping older duplicate dead job for the SAME live revision -> must classify in_flight (no double extraction!)
          const jSyncDup = await queue.add('facts-absorb', jSync.data, { queue: 'default', max_attempts: 5 });
          await markDead(jSyncDup.id, 'The canonical fact writer is busy; extraction has not started.');
          await engine.executeRaw(
            "UPDATE minion_jobs SET created_at = created_at + interval '10 minutes', finished_at = finished_at + interval '10 minutes', updated_at = updated_at + interval '10 minutes' WHERE id=$1",
            [jSyncDup.id],
          );

          // (b1) stale_superseded (newer revision)
          const jSuperseded = await putAndDispatch(ctx, sourceId, 'meetings/superseded', body('superseded-v1'));
          await markDead(jSuperseded.id, 'The canonical fact writer is busy; extraction has not started.');
          const supSnap = (await engine.readPageSnapshot('meetings/superseded', { sourceId }))!;
          const jSupV2 = await putAndDispatch(ctx, sourceId, 'meetings/superseded', body('superseded-v2'), supSnap.revision);
          // Mark v2 completed with skipped=superseded? No, leave v2 cancelled so jSuperseded is strictly tested for stale_superseded.
          await engine.executeRaw("UPDATE minion_jobs SET status='cancelled' WHERE id=$1", [jSupV2.id]);

          // (b2) stale_superseded (deleted page)
          const jDeleted = await putAndDispatch(ctx, sourceId, 'meetings/deleted', body('deleted'));
          await markDead(jDeleted.id, 'The canonical fact writer is busy; extraction has not started.');
          const delSnap = (await engine.readPageSnapshot('meetings/deleted', { sourceId }))!;
          await operationsByName.delete_page.handler(ctx, { slug: 'meetings/deleted', expected_revision: delSnap.revision, request_id: randomUUID() });
          await disposePersistenceConsumer(engine);

          // (c) already_completed (another usable completed facts-absorb job for same revision)
          const jCompleted = await putAndDispatch(ctx, sourceId, 'meetings/completed', body('completed'));
          await markDead(jCompleted.id, 'The canonical fact writer is busy; extraction has not started.');
          const jCompletedWinner = await queue.add('facts-absorb', jCompleted.data, { queue: 'default' });
          await engine.executeRaw(
            `UPDATE minion_jobs SET status='completed', result='{"mode":"inline","inserted":1}'::jsonb, finished_at=now() WHERE id=$1`,
            [jCompletedWinner.id],
          );

          // (d) in_flight (sibling job currently delayed/waiting for same revision)
          const jInFlightDead = await putAndDispatch(ctx, sourceId, 'meetings/in-flight', body('in-flight'));
          await markDead(jInFlightDead.id, 'The canonical fact writer is busy; extraction has not started.');
          const jInFlightLive = await queue.add('facts-absorb', jInFlightDead.data, { queue: 'default' });
          await engine.executeRaw("UPDATE minion_jobs SET status='delayed', delay_until=now()+interval '10 minutes' WHERE id=$1", [jInFlightLive.id]);

          // (e1) unknown: provider failure (latest ingest_log reason is gateway_error, NOT write_deferred_unadmitted)
          const jProvider = await putAndDispatch(ctx, sourceId, 'meetings/provider-err', body('provider-err'));
          await engine.logIngest({
            source_id: sourceId,
            source_type: 'facts:absorb',
            source_ref: 'meetings/provider-err',
            pages_updated: [],
            summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy earlier`,
          });
          await new Promise(r => setTimeout(r, 20));
          await engine.logIngest({
            source_id: sourceId,
            source_type: 'facts:absorb',
            source_ref: 'meetings/provider-err',
            pages_updated: [],
            summary: 'gateway_error: provider request failed (Error)',
          });
          await markDead(jProvider.id, '[facts-extract] provider_error');

          // (e2) unknown: structured refusal (never auto-retried)
          const jRefused = await putAndDispatch(ctx, sourceId, 'meetings/refused', body('refused'));
          await markDead(jRefused.id, 'facts_absorb_write_refused', { job_outcome: 'refused', refusal: { code: 'permission_denied', message: 'denied', docs_cmd: [] } });

          // (e3) unknown: error_text mimics busy prose WITHOUT ingest_log write_deferred_unadmitted -> proves ZERO message-string matching!
          const jUnprovenProse = await putAndDispatch(ctx, sourceId, 'meetings/unproven-prose', body('unproven-prose'));
          await markDead(jUnprovenProse.id, 'The canonical fact writer is busy; extraction has not started.');

          // 1. DRY-RUN: read-only preview with 0 DB side effects and 100% reconciliation across all 9 dead jobs!
          const beforeDryRun = await snapshotTables(sourceId);
          const preview = await recoverStrandedFactsAbsorb(engine, { dryRun: true, sourceId });
          const afterDryRun = await snapshotTables(sourceId);
          expect(afterDryRun).toBe(beforeDryRun);
          expect(preview.mode).toBe('dry_run');
          expect(preview.reconciled).toBe(true);
          expect(preview.counts).toEqual({
            total_examined: 9,
            sync_collision: 1,
            stale_superseded: 2,
            already_completed: 1,
            in_flight: 2, // jInFlightDead + jSyncDup
            unknown: 3,   // jProvider + jRefused + jUnprovenProse
          });
          expect(preview.actions).toEqual({
            requeued: 0,
            would_requeue: 1,
            skipped: 8,
            changed_since_plan: 0,
          });
          const byId = new Map(preview.items.map(i => [i.job_id, i]));
          expect(byId.get(jSync.id)).toMatchObject({ category: 'sync_collision', eligible: true, action: 'would_requeue' });
          expect(byId.get(jSyncDup.id)).toMatchObject({ category: 'in_flight', eligible: false, action: 'skipped' });
          expect(byId.get(jSuperseded.id)).toMatchObject({ category: 'stale_superseded', eligible: false, reason: 'superseded' });
          expect(byId.get(jDeleted.id)).toMatchObject({ category: 'stale_superseded', eligible: false, reason: 'page_missing' });
          expect(byId.get(jCompleted.id)).toMatchObject({ category: 'already_completed', eligible: false });
          expect(byId.get(jInFlightDead.id)).toMatchObject({ category: 'in_flight', eligible: false });
          expect(byId.get(jProvider.id)).toMatchObject({ category: 'unknown', eligible: false, reason: 'gateway_error' });
          expect(byId.get(jRefused.id)).toMatchObject({ category: 'unknown', eligible: false });
          expect(byId.get(jUnprovenProse.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'evidence_expired', reason: 'evidence_expired_or_missing' });

          // 2. CLI integration test: --dry-run --json returns exit 0 with identical report; conflicting flags return exit 1.
          const captured: string[] = [];
          const origLog = console.log;
          const origErr = console.error;
          console.log = (...a: unknown[]) => captured.push(a.map(String).join(' '));
          console.error = () => {};
          try {
            const badCode = await runFactsCommand(engine, ['retry-dead', '--dry-run', '--apply'], { engine: engine.kind } as never, sourceId);
            expect(badCode).toBe(1);
            const cliCode = await runFactsCommand(engine, ['retry-dead', '--dry-run', '--source', sourceId, '--json'], { engine: engine.kind } as never, sourceId);
            expect(cliCode).toBe(0);
          } finally {
            console.log = origLog;
            console.error = origErr;
          }
          const cliReport = JSON.parse(captured.join('\n'));
          expect(cliReport.reconciled).toBe(true);
          expect(cliReport.counts).toEqual(preview.counts);

          // 3. APPLY #1: re-queues ONLY jSync (1 job), leaves all 8 other dead jobs untouched.
          const apply1 = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
          expect(apply1.reconciled).toBe(true);
          expect(apply1.actions).toEqual({ requeued: 1, would_requeue: 0, skipped: 8, changed_since_plan: 0 });

          // 4. APPLY #2 (immediate idempotency check while jSync is waiting): 0 requeued!
          const apply2 = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
          expect(apply2.reconciled).toBe(true);
          expect(apply2.counts.total_examined).toBe(8);
          expect(apply2.counts.sync_collision).toBe(0);
          expect(apply2.actions.requeued).toBe(0);

          // 5. Real MinionWorker drains jSync ONCE; CLAIM_RECOVERED lands, CLAIM_WITHDRAWN is skipped!
          chatCalls = 0;
          const worker = new MinionWorker(engine, { queue: 'default', pollInterval: 25, stalledInterval: 5_000 });
          worker.register('facts-absorb', makeFactsAbsorbHandler(engine));
          const running = worker.start();
          try {
            await waitUntil(async () => {
              const [r] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id=$1', [jSync.id]);
              return r?.status === 'completed';
            }, 25_000);
          } finally {
            worker.stop();
            await running;
          }
          expect(chatCalls).toBe(1);
          const activeFacts = await engine.executeRaw<{ fact: string }>(
            'SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL',
            [sourceId],
          );
          expect(activeFacts.map(f => f.fact)).toEqual([CLAIM_RECOVERED]);

          // 6. APPLY #3 (post-completion idempotency): jSyncDup now classifies already_completed -> 0 requeued!
          const apply3 = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
          expect(apply3.reconciled).toBe(true);
          expect(apply3.counts.total_examined).toBe(8);
          expect(apply3.counts.sync_collision).toBe(0);
          expect(apply3.counts.already_completed).toBe(2); // jCompleted + jSyncDup
          expect(apply3.actions.requeued).toBe(0);
          expect(chatCalls).toBe(1);
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("DELETE FROM minion_jobs WHERE data->>'sourceId'=$1", [sourceId]).catch(() => {});
        await engine.executeRaw("DELETE FROM ingest_log WHERE source_id=$1", [sourceId]).catch(() => {});
        rmSync(home, { recursive: true, force: true });
      }
    }, 120_000);

    test('NEGATIVE CONTROL: overlapping same-slug jobs, prior paid attempt, unaccounted/expired evidence fail closed, and writer vs sync dispositions stay separate', async () => {
      const home = mkdtempSync(join(tmpdir(), `gbrain-6991-neg-${backend}-`));
      const sourceId = `neg-ctrl-${randomUUID().slice(0, 8)}`;
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.setConfig('facts.extraction_enabled', 'true');
          const root = join(home, 'repo');
          mkdirSync(root, { recursive: true });
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await registerLocalWriter(engine, 'cli');
          await claimWorktree(engine, sourceId, root);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          const ctx = {
            engine,
            config: { engine: engine.kind },
            remote: false,
            sourceId,
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          const queue = new MinionQueue(engine);
          const body = (tag: string) => `Synthetic architecture review notes for ${tag} covering service boundaries and recovery. `.repeat(4);

          // Control 1 (COO exact negative control): two overlapping facts-absorb jobs for the SAME slug.
          // Job A logs pre-admission writer_lock_unavailable; Job B had an ambiguous provider/paid attempt
          // overlapping Job A's window. Neither may be misattributed or auto-retried!
          const jobA = await putAndDispatch(ctx, sourceId, 'meetings/overlap-slug', body('overlap-v1'));
          const jobB = await queue.add('facts-absorb', { ...jobA.data, persistenceRequestId: randomUUID() }, { queue: 'default', max_attempts: 5 });
          for (let i = 0; i < 5; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/overlap-slug',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): The canonical fact writer is busy; extraction has not started.`,
            });
          }
          await markDead(jobA.id, 'The canonical fact writer is busy; extraction has not started.');
          await markDead(jobB.id, 'timeout exceeded');

          // Control 2 (prior paid/provider attempt BEFORE later write_deferred_unadmitted on the SAME job):
          // Must fail closed to unknown — latest row alone MUST NOT mask an earlier paid/provider attempt!
          const jobMixed = await putAndDispatch(ctx, sourceId, 'meetings/prior-paid', body('prior-paid'));
          await engine.logIngest({
            source_id: sourceId,
            source_type: 'facts:absorb',
            source_ref: 'meetings/prior-paid',
            pages_updated: [],
            summary: 'gateway_error: HTTP 503 after paid inference attempt',
          });
          await new Promise(r => setTimeout(r, 20));
          for (let i = 0; i < 4; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/prior-paid',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy later`,
            });
          }
          await markDead(jobMixed.id, 'The canonical fact writer is busy; extraction has not started.');

          // Control 3 (unaccounted attempts: attempts_made=5, only 2 write_deferred_unadmitted rows -> 3 attempts unlogged/ambiguous):
          const jobPartial = await putAndDispatch(ctx, sourceId, 'meetings/unaccounted-attempts', body('unaccounted'));
          for (let i = 0; i < 2; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/unaccounted-attempts',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
            });
          }
          await markDead(jobPartial.id, 'The canonical fact writer is busy; extraction has not started.');

          // Control 4 (expired evidence: ingest_log aged out / outside window):
          const jobExpired = await putAndDispatch(ctx, sourceId, 'meetings/expired-evidence', body('expired'));
          await markDead(jobExpired.id, 'The canonical fact writer is busy; extraction has not started.');
          await engine.executeRaw(
            "UPDATE minion_jobs SET created_at = created_at - interval '48 hours', finished_at = finished_at - interval '48 hours', updated_at = updated_at - interval '48 hours' WHERE id=$1",
            [jobExpired.id],
          );

          // Control 5 (provable writer lock vs distinct sync_conflict disposition):
          const jobWriter = await putAndDispatch(ctx, sourceId, 'meetings/provable-writer', body('provable-writer'));
          for (let i = 0; i < 5; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/provable-writer',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): The canonical fact writer is busy; extraction has not started.`,
            });
          }
          await markDead(jobWriter.id, 'The canonical fact writer is busy; extraction has not started.');

          const jobSyncConflict = await putAndDispatch(ctx, sourceId, 'meetings/provable-sync', body('provable-sync'));
          for (let i = 0; i < 5; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/provable-sync',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: sync_conflict (OperationError): concurrent sync in progress`,
            });
          }
          await markDead(jobSyncConflict.id, 'concurrent sync in progress');

          // Control 6 (Outcome 1 attempts_started > attempts_made with non-regex error_text -> hits attemptsStarted guard directly):
          const jobStartedGap = await putAndDispatch(ctx, sourceId, 'meetings/attempts-started-gap', body('attempts-started-gap'));
          await engine.logIngest({
            source_id: sourceId,
            source_type: 'facts:absorb',
            source_ref: 'meetings/attempts-started-gap',
            pages_updated: [],
            summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy once`,
          });
          await engine.executeRaw(
            `UPDATE minion_jobs SET status='dead', attempts_made=1, attempts_started=2, error_text='worker crashed unexpectedly', finished_at=now(), updated_at=now() WHERE id=$1`,
            [jobStartedGap.id],
          );

          // Control 6b (Life-2 claim_generation + stacktrace guard: 6 total deferral logs across Life 1+2,
          // final attempt logged busy, but earlier Life-2 claim in stacktrace had timeout/provider crash OR claim_generation=7 > 6 logs):
          const jobLife2Stack = await putAndDispatch(ctx, sourceId, 'meetings/life2-stacktrace', body('life2-stacktrace'));
          for (let i = 0; i < 6; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/life2-stacktrace',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
            });
          }
          await engine.executeRaw(
            `UPDATE minion_jobs SET status='dead', attempts_made=5, attempts_started=5, stacktrace='["timeout exceeded","busy"]'::jsonb, error_text='The canonical fact writer is busy; extraction has not started.', started_at=now(), finished_at=now(), updated_at=now() WHERE id=$1`,
            [jobLife2Stack.id],
          );

          // Control 7 (unknown × dry_run & unknown × apply: mixed writer_lock_unavailable + sync_conflict detail codes):
          const jobUnknownCode = await putAndDispatch(ctx, sourceId, 'meetings/mixed-deferral-codes', body('mixed-deferral-codes'));
          for (let i = 0; i < 3; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/mixed-deferral-codes',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
            });
          }
          for (let i = 0; i < 2; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/mixed-deferral-codes',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: sync_conflict (OperationError): sync`,
            });
          }
          await markDead(jobUnknownCode.id, 'mixed deferral');

          // Control 8 (operator --clear tombstone in facts.absorb_retry.state must NEVER be requeued):
          const jobCleared = await putAndDispatch(ctx, sourceId, 'meetings/operator-cleared', body('operator-cleared'));
          for (let i = 0; i < 5; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/operator-cleared',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
            });
          }
          await markDead(jobCleared.id, 'The canonical fact writer is busy; extraction has not started.');
          const [clearedRow] = await engine.executeRaw<{ idempotency_key: string }>('SELECT idempotency_key FROM minion_jobs WHERE id=$1', [jobCleared.id]);
          const { updateDeadFactsAbsorbKeys } = await import('../src/core/facts/dead-absorb-retry.ts');
          await updateDeadFactsAbsorbKeys(engine, 'clear', [clearedRow!.idempotency_key]);

          // Control 9 (older-revision completion finishing AFTER newer live-revision dead job creation MUST NOT mask newer revision):
          const jobOldRevDone = await putAndDispatch(ctx, sourceId, 'meetings/rev-order', body('rev-order-v1'));
          const rev1Snap = (await engine.readPageSnapshot('meetings/rev-order', { sourceId }))!;
          const jobNewRevDead = await putAndDispatch(ctx, sourceId, 'meetings/rev-order', body('rev-order-v2'), rev1Snap.revision);
          // Non-overlapping window AFTER jobNewRevDead ended, with finished_at > jobNewRevDead.created_at:
          // proves an older-revision completion finishing later never falsely classifies the live revision as already_completed.
          await engine.executeRaw(
            `UPDATE minion_jobs SET created_at = now() + interval '2 minutes', status='completed', result='{"mode":"inline","inserted":1}'::jsonb, finished_at = now() + interval '5 minutes', updated_at = now() + interval '5 minutes' WHERE id=$1`,
            [jobOldRevDone.id],
          );
          for (let i = 0; i < 5; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/rev-order',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
            });
          }
          await markDead(jobNewRevDead.id, 'The canonical fact writer is busy; extraction has not started.');



          // Dry-run: ZERO misattribution and ZERO unsafe retry!
          const dry = await recoverStrandedFactsAbsorb(engine, { dryRun: true, sourceId });
          expect(dry.reconciled).toBe(true);
          const byId = new Map(dry.items.map(i => [i.job_id, i]));

          expect(byId.get(jobA.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'ambiguous_overlap', action: 'skipped' });
          expect(byId.get(jobB.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'ambiguous_overlap', action: 'skipped' });
          expect(byId.get(jobMixed.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'mixed_or_provider_attempt', action: 'skipped' });
          expect(byId.get(jobPartial.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'unaccounted_attempts', action: 'skipped' });
          expect(byId.get(jobExpired.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'evidence_expired', action: 'skipped' });
          expect(byId.get(jobStartedGap.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'unaccounted_attempts', reason: 'unaccounted_attempts_ambiguous', action: 'skipped' });
          expect(byId.get(jobLife2Stack.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'unaccounted_attempts', reason: 'contradictory_terminal_error', action: 'skipped' });
          expect(byId.get(jobUnknownCode.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'unknown', reason: 'ambiguous_deferral_code', action: 'skipped' });
          expect(byId.get(jobCleared.id)).toMatchObject({ category: 'unknown', eligible: false, disposition: 'unknown', reason: 'operator_cleared', action: 'skipped' });
          expect(byId.get(jobWriter.id)).toMatchObject({ category: 'sync_collision', eligible: true, disposition: 'writer_lock_contention', action: 'would_requeue' });
          expect(byId.get(jobSyncConflict.id)).toMatchObject({ category: 'sync_collision', eligible: true, disposition: 'sync_conflict', action: 'would_requeue' });
          expect(byId.get(jobNewRevDead.id)).toMatchObject({ category: 'sync_collision', eligible: true, disposition: 'writer_lock_contention', action: 'would_requeue' });

          // ALL_SOURCES ('__all__') returns unscoped inventory including our sourceId!
          const { ALL_SOURCES } = await import('../src/core/source-id.ts');
          const allDry = await recoverStrandedFactsAbsorb(engine, { dryRun: true, sourceId: ALL_SOURCES });
          expect(allDry.items.some(i => i.job_id === jobWriter.id)).toBe(true);

          // CLI negative paths (incl. p4/red-team#1): strict flag/positional parsing rejects out-of-scope flags before any DB write.
          const origErr = console.error;
          const origLog = console.log;
          const textOut: string[] = [];
          console.error = () => {};
          console.log = (...a: unknown[]) => textOut.push(a.map(String).join(' '));
          try {
            expect(await runFactsCommand(engine, ['retry-dead', '--list', '--apply'], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--dry-run', '--source'], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--apply', '--source-id', sourceId], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--apply', '--limit', '1'], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--apply', '--slug', 'meetings/isolated-writer'], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--apply', '--all'], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--apply', 'unexpected-arg'], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--dry-run', '--source', sourceId, '--source', sourceId], { engine: engine.kind } as never, sourceId)).toBe(1);
            // A1 fix-routing (pinRouting) appends --source <id> to retry-dead --list --json because facts has routes_source: true.
            expect(await runFactsCommand(engine, ['retry-dead', '--list', '--json', '--source', sourceId], { engine: engine.kind } as never, sourceId)).toBe(0);
            expect(await runFactsCommand(engine, ['retry-dead', '--apply', `--source=${sourceId}`], { engine: engine.kind } as never, sourceId)).toBe(1);
            expect(await runFactsCommand(engine, ['retry-dead', '--dry-run', '--source', sourceId], { engine: engine.kind } as never, sourceId)).toBe(0);
          } finally {
            console.error = origErr;
            console.log = origLog;
          }
          expect(textOut.join('\n')).toContain('writer_lock_contention=');
          // Rejected --apply invocations must never mutate jobWriter out of dead status.
          const [stillDeadAfterRejectedCli] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id=$1', [jobWriter.id]);
          expect(stillDeadAfterRejectedCli?.status).toBe('dead');

          // p5/red-team#4: capability refusal inside retryJob must propagate, never be swallowed as retry_refused.
          const { OperationError } = await import('../src/core/ops/contract.ts');
          const capRetryEngine = Object.create(engine) as BrainEngine;
          capRetryEngine.transaction = (async () => {
            throw new OperationError('engine_capability_missing', 'test_retry_capability_refusal');
          }) as BrainEngine['transaction'];
          await expect(recoverStrandedFactsAbsorb(capRetryEngine, { dryRun: false, sourceId })).rejects.toThrow('test_retry_capability_refusal');

          // Apply #1: ONLY provable isolated jobs (jobWriter, jobSyncConflict, jobNewRevDead; plus jobRevoked if authority check didn't skip it — check separately)
          const applied = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
          expect(applied.reconciled).toBe(true);
          for (const deadId of [jobA.id, jobB.id, jobMixed.id, jobPartial.id, jobExpired.id, jobStartedGap.id, jobLife2Stack.id, jobUnknownCode.id, jobCleared.id]) {
            const [r] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id=$1', [deadId]);
            expect(r?.status).toBe('dead');
          }
          for (const reqId of [jobWriter.id, jobSyncConflict.id, jobNewRevDead.id]) {
            const [r] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id=$1', [reqId]);
            expect(r?.status).toBe('waiting');
          }

          // Control 11 (Life-2 unlogged crash guard — non-regex error_text proves terminalStartedMs guard fires directly!):
          await engine.executeRaw(
            `UPDATE minion_jobs
                SET status = 'dead',
                    attempts_made = 1,
                    attempts_started = 1,
                    started_at = now() + interval '10 minutes',
                    finished_at = now() + interval '15 minutes',
                    updated_at = now() + interval '15 minutes',
                    error_text = 'worker crashed unexpectedly'
              WHERE id = $1`,
            [jobWriter.id],
          );
          const appliedLife2 = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
          expect(appliedLife2.reconciled).toBe(true);
          const life2Item = appliedLife2.items.find(i => i.job_id === jobWriter.id);
          expect(life2Item).toMatchObject({ category: 'unknown', eligible: false, disposition: 'unaccounted_attempts', reason: 'terminal_attempt_unlogged', action: 'skipped' });

          // Control 11b (corrupted or malformed keys in facts.absorb_retry.state fails closed and never requeues keyed dead jobs):
          const { FACTS_ABSORB_RETRY_STATE_KEY } = await import('../src/core/facts/dead-absorb-retry.ts');
          const prevRetryState = await engine.getConfig(FACTS_ABSORB_RETRY_STATE_KEY);
          try {
            for (const badState of ['{corrupt', JSON.stringify({ version: 1, keys: null }), JSON.stringify({ version: 1, keys: [] })]) {
              await engine.setConfig(FACTS_ABSORB_RETRY_STATE_KEY, badState);
              const corruptRun = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
              expect(corruptRun.reconciled).toBe(true);
              expect(corruptRun.actions.requeued).toBe(0);
              expect(corruptRun.items.find(i => i.job_id === jobCleared.id)).toMatchObject({
                category: 'unknown',
                eligible: false,
                reason: 'cleared_state_unreadable',
              });
            }
          } finally {
            if (prevRetryState !== null) await engine.setConfig(FACTS_ABSORB_RETRY_STATE_KEY, prevRetryState);
          }

          // Control 11c (infrastructure error during readFactsBackstopJobPage rethrows instead of silently returning exit 0):
          const failingEngine = Object.create(engine) as BrainEngine;
          failingEngine.readPageSnapshot = async () => { throw new Error('simulated_db_disconnect'); };
          await expect(recoverStrandedFactsAbsorb(failingEngine, { dryRun: true, sourceId })).rejects.toThrow('simulated_db_disconnect');

          // Control 11d (src/cli/commands/facts.ts handles --source '*' and --source=<id> for retry-dead without SourceTargetError):
          const cliFacts = await import('../src/cli/commands/facts.ts');
          const { setCliExitVerdict } = await import('../src/core/cli-force-exit.ts');
          const nonClosingEngine = Object.create(engine) as BrainEngine;
          nonClosingEngine.disconnect = async () => {};
          const cliCtx = {
            connectEngine: async () => nonClosingEngine,
            SELECTED_CONFIG_BY_ENGINE: new WeakMap(),
            dbMarkerBrainId: () => undefined,
          } as unknown as Parameters<typeof cliFacts.run>[1];
          const prevLog2 = console.log;
          const prevErr2 = console.error;
          const prevExitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
          console.log = () => {};
          console.error = () => {};
          try {
            setCliExitVerdict(0);
            await cliFacts.run(['retry-dead', '--dry-run', '--source', '*', '--json'], cliCtx);
            expect(process.exitCode).toBe(0);
            await cliFacts.run(['retry-dead', '--dry-run', '--source', sourceId, '--json'], cliCtx);
            expect(process.exitCode).toBe(0);
            await cliFacts.run(['retry-dead', '--apply', '--source-id', sourceId], cliCtx);
            expect(process.exitCode).toBe(1);
            // Ambient GBRAIN_SOURCE pointing at a nonexistent/archived source must not break brain-wide retry-dead when --source is omitted.
            await withEnv({ GBRAIN_SOURCE: 'nonexistent-archived-source-6991' }, async () => {
              setCliExitVerdict(0);
              await cliFacts.run(['retry-dead', '--dry-run', '--json'], cliCtx);
              expect(process.exitCode).toBe(0);
            });
          } finally {
            console.log = prevLog2;
            console.error = prevErr2;
            setCliExitVerdict(prevExitCode);
          }
          const [life2Row] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id=$1', [jobWriter.id]);
          expect(life2Row?.status).toBe('dead');

          // Control 12 (revoked/confined writer grant with 5 deferral logs -> stale_superseded, stays dead on apply):
          const jobRevoked = await putAndDispatch(ctx, sourceId, 'meetings/revoked-grant', body('revoked-grant'));
          for (let i = 0; i < 5; i++) {
            await engine.logIngest({
              source_id: sourceId,
              source_type: 'facts:absorb',
              source_ref: 'meetings/revoked-grant',
              pages_updated: [],
              summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
            });
          }
          await markDead(jobRevoked.id, 'The canonical fact writer is busy; extraction has not started.');
          await engine.executeRaw(
            `UPDATE persistence_local_writers
                SET grant_ceiling = jsonb_set(COALESCE(grant_ceiling, '{}'::jsonb), '{slugPrefixes}', '["meetings/"]'::jsonb)
              WHERE id = (SELECT principal_id::uuid FROM persistence_requests WHERE id = $1::uuid)`,
            [jobRevoked.data.persistence_request_id],
          );
          const appliedRevoked = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
          expect(appliedRevoked.reconciled).toBe(true);
          expect(appliedRevoked.items.find(i => i.job_id === jobRevoked.id)).toMatchObject({
            category: 'stale_superseded',
            disposition: 'stale',
            eligible: false,
            action: 'skipped',
          });
          const [revokedRow] = await engine.executeRaw<{ status: string }>('SELECT status FROM minion_jobs WHERE id=$1', [jobRevoked.id]);
          expect(revokedRow?.status).toBe('dead');
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("DELETE FROM minion_jobs WHERE data->>'sourceId'=$1", [sourceId]).catch(() => {});
        await engine.executeRaw("DELETE FROM ingest_log WHERE source_id=$1", [sourceId]).catch(() => {});
        rmSync(home, { recursive: true, force: true });
      }
    }, 120_000);

    test('CONCURRENT APPLY: two racing --apply runs on two non-overlapping dead jobs for the same revision requeue at most one', async () => {
      const home = mkdtempSync(join(tmpdir(), `gbrain-6991-race-${backend}-`));
      const sourceId = `race-apply-${randomUUID().slice(0, 8)}`;
      try {
        await withEnv({ GBRAIN_HOME: home }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.setConfig('facts.extraction_enabled', 'true');
          const root = join(home, 'repo');
          mkdirSync(root, { recursive: true });
          await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
          await registerLocalWriter(engine, 'cli');
          await claimWorktree(engine, sourceId, root);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

          const ctx = {
            engine,
            config: { engine: engine.kind },
            remote: false,
            sourceId,
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          const queue = new MinionQueue(engine);
          const slug = 'meetings/concurrent-dup';
          const j1 = await putAndDispatch(ctx, sourceId, slug, 'Synthetic concurrent duplicate recovery notes. '.repeat(4));
          const j2 = await queue.add('facts-absorb', j1.data, { queue: 'default', max_attempts: 5 });

          // Seed two non-overlapping execution windows (t-20m..-18m and t-10m..-8m), each with 5 deferral logs.
          await markDead(j1.id, 'The canonical fact writer is busy; extraction has not started.');
          await engine.executeRaw(
            `UPDATE minion_jobs
                SET created_at = now() - interval '20 minutes', started_at = now() - interval '19 minutes',
                    finished_at = now() - interval '18 minutes', updated_at = now() - interval '18 minutes'
              WHERE id = $1`,
            [j1.id],
          );
          await markDead(j2.id, 'The canonical fact writer is busy; extraction has not started.');
          await engine.executeRaw(
            `UPDATE minion_jobs
                SET created_at = now() - interval '10 minutes', started_at = now() - interval '9 minutes',
                    finished_at = now() - interval '8 minutes', updated_at = now() - interval '8 minutes'
              WHERE id = $1`,
            [j2.id],
          );
          for (const offset of ['19 minutes', '9 minutes']) {
            for (let i = 0; i < 5; i++) {
              await engine.executeRaw(
                `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary, created_at)
                 VALUES ($1, 'facts:absorb', $2, '[]'::jsonb, $3, now() - $4::interval)`,
                [sourceId, slug, `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`, offset],
              );
            }
          }

          // Deterministic lost-CAS interleaving: Process B loads stale snapshot, Process A requeues j1 first,
          // then Process B loses CAS on j1 and MUST NOT fall through to requeue j2.
          let processAResult: Awaited<ReturnType<typeof recoverStrandedFactsAbsorb>> | null = null;
          let triggeredRace = false;
          const racingEngine = Object.create(engine) as BrainEngine;
          racingEngine.transaction = (async (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) => {
            if (!triggeredRace) {
              triggeredRace = true;
              processAResult = await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId });
            }
            return engine.transaction(fn, opts as never);
          }) as BrainEngine['transaction'];

          const processBResult = await recoverStrandedFactsAbsorb(racingEngine, { dryRun: false, sourceId });
          expect(processAResult).not.toBeNull();
          expect(processAResult!.actions.requeued).toBe(1);
          expect(processBResult.actions.requeued).toBe(0);
          const rowsAfterDeterministic = await engine.executeRaw<{ id: number; status: string }>(
            'SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id ASC',
            [[j1.id, j2.id]],
          );
          expect(rowsAfterDeterministic.map(r => r.status)).toEqual(['waiting', 'dead']);

          // Reset j1 back to dead and also test real simultaneous Promise.all concurrency.
          await markDead(j1.id, 'The canonical fact writer is busy; extraction has not started.');
          await engine.executeRaw(
            `UPDATE minion_jobs
                SET created_at = now() - interval '20 minutes', started_at = now() - interval '19 minutes',
                    finished_at = now() - interval '18 minutes', updated_at = now() - interval '18 minutes'
              WHERE id = $1`,
            [j1.id],
          );
          const [rA, rB] = await Promise.all([
            recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId }),
            recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId }),
          ]);
          expect(rA.actions.requeued + rB.actions.requeued).toBe(1);
          const rowsAfterParallel = await engine.executeRaw<{ id: number; status: string }>(
            'SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id ASC',
            [[j1.id, j2.id]],
          );
          expect(rowsAfterParallel.filter(r => r.status === 'waiting')).toHaveLength(1);
          expect(rowsAfterParallel.filter(r => r.status === 'dead')).toHaveLength(1);
        });
      } finally {
        await disposePersistenceConsumer(engine);
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw("DELETE FROM minion_jobs WHERE data->>'sourceId'=$1", [sourceId]).catch(() => {});
        await engine.executeRaw("DELETE FROM ingest_log WHERE source_id=$1", [sourceId]).catch(() => {});
        rmSync(home, { recursive: true, force: true });
      }
    }, 60_000);
  });
}
