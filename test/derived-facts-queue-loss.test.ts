/**
 * Dual-engine end-to-end suite for durable derived-state fact extraction:
 * - Queue-loss survival: DELETE FROM persistence_effects + minion_jobs -> reconcile -> converge
 * - 100-page upgrade grandfathering: queue wipe yields 0 provider calls; editing 1 page yields 1 call
 * - Managed-mode stale authority confinement protection (0 LLM calls after confined skip)
 * - Managed non-body write on pending page preserves authority and converges
 * - Stale worker lease takeover fence (terminal + non-terminal outcomes cannot clobber winner)
 * - Cut C post-dispatch crash settlement, remote batch multi-deferral & per-item proof, and ambiguous_held
 * - Failure budget exhaustion (5 failures -> budget_exhausted) and edit-to-new-revision recovery
 *
 * Dual-engine: runs on PGLite and PostgreSQL 16 via testBackends().
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { v358 } from '../src/core/schema-migrations/v358-derived-coverage-state.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { queuePublicationEffects } from '../src/core/persistence/effect-journal.ts';
import { __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import { segmentPage } from './helpers/segmented-chunks-fixture.ts';
import { KEY_BODY, PEM_BLOCK } from './helpers/segment-bodies.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';
import { segmentString, SEGMENTER_VERSION } from '../src/core/page-body/segmenter.ts';
import { readConversationOccurrences, readOccurrenceExtractableText } from '../src/core/page-body/segment-conversation.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { runSegmentedBackstop } from '../src/core/facts/backstop-segments.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../src/core/facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { JobDeferredError, UnrecoverableError, type MinionJobContext } from '../src/core/minions/types.ts';
import { withAIInvocationGuard } from '../src/core/ai/invocation-guard.ts';
import { SpendGroupPressureError } from '../src/core/minions/spend-authorization.ts';
import {
  advanceCoveredRevisionOnNonBodyWriteSql,
  attachDerivedProviderBatchRefSql,
  claimDerivedCoverageLeaseSql,
  clearStaleFactsAuthorityOnSkipSql,
  markDerivedDispatchedSql,
  markDerivedPendingSql,
  readDerivedCoverageRowSql,
  recordDerivedCoverageOutcomeSql,
} from '../src/core/engine-sql/derived-coverage.ts';
import {
  claimAndReconcileFactsAttempt,
  classifyFactsExtractionOutcome,
  computeExtractableContentHash,
  computeExtractableWatermarkSha256,
  computeFactsPolicyHash,
  FACTS_DURABLE_SINCE_KEY,
  markFactsPending,
  normalizeFactsOriginKind,
  readFactsCoverageHealth,
  reconcileDueFactsPages,
  runInProcessQueuedExtractionWithCoverage,
} from '../src/core/facts/durable-coverage.ts';

const EXTRACTABLE_BODY = (
  'Meeting note with Alice Example at Acme Example on 2026-12-20. '
  + 'Alice Example leads platform reliability at Acme Example and approved the new durable queue rollout.'
);

async function ensureSource(engine: BrainEngine, sourceId = 'default'): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO NOTHING`,
    [sourceId, `/tmp/ql-src-${sourceId}`],
  );
}

async function insertPage(
  engine: BrainEngine,
  opts: { slug: string; body?: string; sourceId?: string; updatedAtSql?: string },
): Promise<{ id: number; slug: string; sourceId: string; revision: string; body: string }> {
  const sourceId = opts.sourceId ?? 'default';
  const body = opts.body ?? EXTRACTABLE_BODY;
  const revision = randomUUID();
  await ensureSource(engine, sourceId);
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, body_storage, knowledge_revision, updated_at)
     VALUES ($1, $2, 'note', $2, $3, 'inline', $4::uuid, ${opts.updatedAtSql ?? 'now()'})
     RETURNING id`,
    [sourceId, opts.slug, body, revision],
  );
  return { id: Number(row!.id), slug: opts.slug, sourceId, revision, body };
}

async function runQueuedFactsJobs(engine: BrainEngine): Promise<Array<{ id: number; result?: unknown; error?: unknown }>> {
  const handler = makeFactsAbsorbHandler(engine);
  const jobs = await engine.executeRaw<{ id: number; data: unknown; attempts_made: number; max_attempts: number }>(
    `SELECT id, data, attempts_made, max_attempts FROM minion_jobs WHERE name = 'facts-absorb' AND status = 'waiting' ORDER BY id ASC`,
  );
  const out: Array<{ id: number; result?: unknown; error?: unknown }> = [];
  for (const j of jobs) {
    const data = typeof j.data === 'string' ? JSON.parse(j.data) : (j.data ?? {});
    const ac = new AbortController();
    const ctx: MinionJobContext = {
      id: Number(j.id),
      name: 'facts-absorb',
      data,
      attempts_made: Number(j.attempts_made ?? 0),
      idempotency_key: null,
      signal: ac.signal,
      deadlineAtMs: null,
      shutdownSignal: ac.signal,
      updateProgress: async () => {},
      updateTokens: async () => {},
      log: async () => {},
      isActive: async () => true,
      readInbox: async () => [],
    };
    try {
      const result = await handler(ctx);
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'completed', result = $2::text::jsonb, finished_at = now(), updated_at = now() WHERE id = $1`,
        [Number(j.id), JSON.stringify(result ?? null)],
      );
      out.push({ id: Number(j.id), result });
    } catch (error) {
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'failed', error_text = $2, finished_at = now(), updated_at = now() WHERE id = $1`,
        [Number(j.id), error instanceof Error ? error.message : String(error)],
      );
      out.push({ id: Number(j.id), error });
    }
  }
  return out;
}

for (const backend of testBackends()) {
  describe(`derived-facts queue-loss survival and Cut C (${backend})`, () => {
    let engine: BrainEngine;
    let cleanup: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        cleanup = pg.close;
      } else {
        const pgl = new PGLiteEngine();
        await pgl.connect({});
        await pgl.initSchema();
        engine = pgl;
        cleanup = async () => { await pgl.disconnect(); };
      }
    });

    afterAll(async () => {
      if (cleanup) await cleanup();
    });

    beforeEach(async () => {
      configureGateway({
        embedding_model: 'openai:text-embedding-3-small',
        embedding_dimensions: 1536,
        env: { OPENAI_API_KEY: 'sk-test-derived-facts' },
      });
      __setEmbedTransportForTests(async ({ values }) => ({
        embeddings: values.map(() => [0.1, 0.2, 0.3]),
        values,
        usage: { tokens: 1 },
        warnings: [],
      }));
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`).catch(() => {});
      await engine.executeRaw('DELETE FROM model_batch_attempts');
      await engine.executeRaw('DELETE FROM model_batch_items');
      await engine.executeRaw('DELETE FROM model_batches');
      await engine.executeRaw('DELETE FROM page_extraction_state');
      await engine.executeRaw('DELETE FROM facts');
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw('DELETE FROM persistence_effects');
      await engine.executeRaw('DELETE FROM persistence_requests');
      await engine.executeRaw('DELETE FROM persistence_local_writers');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw(`DELETE FROM config WHERE key IN ($1, 'facts.extraction_enabled', 'facts.extraction_model', 'sync.write_through')`, [FACTS_DURABLE_SINCE_KEY]);
    });

    afterEach(async () => {
      await stopPersistenceConsumer(engine);
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      __resetFactsDrainNoticesForTests();
      resetGateway();
    });

    test('survives full wipe of persistence_effects and minion_jobs and converges to covered_populated', async () => {
      let llmCalls = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls++;
        return {
          text: JSON.stringify({
            facts: [{ fact: 'Alice Example leads reliability at Acme Example.', kind: 'fact', entity: null, confidence: 0.95, notability: 'high' }],
          }),
          model: 'gpt-4o-mini',
          stopReason: 'end',
          blocks: [],
          providerId: 'test',
          usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      const p1 = await insertPage(engine, { slug: 'ql-survive-1' });
      const p2 = await insertPage(engine, { slug: 'ql-survive-2' });
      const pol = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, { pageId: p1.id, revision: p1.revision, compiledTruth: p1.body, policyHash: pol });
      await markFactsPending(engine, { pageId: p2.id, revision: p2.revision, compiledTruth: p2.body, policyHash: pol });

      // Simulate catastrophic queue loss: wipe both persistence_effects and minion_jobs.
      await engine.executeRaw('DELETE FROM persistence_effects');
      await engine.executeRaw('DELETE FROM minion_jobs');

      const rec = await reconcileDueFactsPages(engine, { limit: 20 });
      expect(rec.enqueued).toBe(2);

      const results = await runQueuedFactsJobs(engine);
      expect(results.every((r) => !r.error)).toBe(true);
      expect(llmCalls).toBe(2);

      const cov1 = await readDerivedCoverageRowSql(engine, p1.id);
      const cov2 = await readDerivedCoverageRowSql(engine, p2.id);
      expect(cov1!.outcome).toBe('covered_populated');
      expect(cov1!.covered_revision).toBe(p1.revision);
      expect(cov2!.outcome).toBe('covered_populated');
      expect(cov2!.covered_revision).toBe(p2.revision);

      // Second reconcile after another queue wipe does 0 work (already covered).
      await engine.executeRaw('DELETE FROM minion_jobs');
      const rec2 = await reconcileDueFactsPages(engine, { limit: 20 });
      expect(rec2.enqueued).toBe(0);
      expect(llmCalls).toBe(2);
    });

    test('100-page upgrade grandfathering triggers 0 provider calls after queue wipe; editing 1 page triggers exactly 1 call', async () => {
      let llmCalls = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls++;
        return {
          text: JSON.stringify({
            facts: [{ fact: 'Acme Example ships v2.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }],
          }),
          model: 'gpt-4o-mini',
          stopReason: 'end',
          blocks: [],
          providerId: 'test',
          usage: { input_tokens: 80, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      await ensureSource(engine, 'default');
      const pageIds: number[] = [];
      for (let i = 0; i < 100; i++) {
        const p = await insertPage(engine, {
          slug: `legacy-page-${i}`,
          updatedAtSql: "now() - interval '2 hours'",
        });
        pageIds.push(p.id);
      }

      // Run v358 upgrade grandfathering cutoff.
      await v358.handler!(engine);

      // Wipe queues completely.
      await engine.executeRaw('DELETE FROM persistence_effects');
      await engine.executeRaw('DELETE FROM minion_jobs');

      const recBeforeEdit = await reconcileDueFactsPages(engine, { limit: 200, includeRevisionDrift: true });
      expect(recBeforeEdit.scanned).toBe(0);
      expect(recBeforeEdit.enqueued).toBe(0);
      expect(llmCalls).toBe(0);

      // Now edit 1 of the 100 grandfathered pages after the cutoff.
      const newRev = randomUUID();
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid, updated_at = now() WHERE id = $1`,
        [pageIds[42]!, `${EXTRACTABLE_BODY} Newly appended update for page 42.`, newRev],
      );

      // Default (includeRevisionDrift: false) never auto-sweeps unmarked bulk-imported pages.
      expect((await reconcileDueFactsPages(engine, { limit: 200 })).enqueued).toBe(0);
      // Explicit includeRevisionDrift: true catches ONLY the 1 post-cutoff edited page.
      const recAfterEdit = await reconcileDueFactsPages(engine, { limit: 200, includeRevisionDrift: true });
      expect(recAfterEdit.scanned).toBe(1);
      expect(recAfterEdit.enqueued).toBe(1);

      await runQueuedFactsJobs(engine);
      expect(llmCalls).toBe(1);
      const cov42 = await readDerivedCoverageRowSql(engine, pageIds[42]!);
      expect(cov42!.outcome).toBe('covered_populated');
      expect(cov42!.covered_revision).toBe(newRev);
    });

    test('managed mode: confined skip clears stale authority_request_id and non-body write on pending page preserves authority and converges', async () => {
      let llmCalls = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls++;
        return {
          text: JSON.stringify({
            facts: [{ fact: 'Alice Example joined Acme Example.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }],
          }),
          model: 'gpt-4o-mini',
          stopReason: 'end',
          blocks: [],
          providerId: 'test',
          usage: { input_tokens: 80, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      await ensureSource(engine, 'default');
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(
        `SELECT incarnation FROM sources WHERE id = 'default'`,
      );
      const inc = srcRow?.incarnation ?? 'inc-default';

      // Seed both pages & revisions before flipping persistence_brain.enabled = true so managed triggers stay enforced during reconciliation.
      const pConfined = await insertPage(engine, { slug: 'managed-confined' });
      const pNonBody = await insertPage(engine, { slug: 'managed-nonbody-pending' });

      const writerId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_local_writers (id, lane, credential_hash, grant_ceiling)
         VALUES ($1::uuid, 'cli', 'hash-test', '{"scopes":["write"],"sourceIds":["*"]}'::jsonb)`,
        [writerId],
      );
      const validAuth = JSON.stringify({
        version: 1,
        remote: false,
        principal: { kind: 'local_cli', id: writerId },
        sourceId: 'default',
        sourceIncarnation: inc,
        scopes: ['write'],
        slugPrefixes: null,
      });

      const req1 = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $4, 'default', $2::uuid, $3, 'put_page', 'committed', 'd1', '{}'::jsonb, $5::text::jsonb, 0, 4096, now())`,
        [req1, inc, pConfined.slug, writerId, validAuth],
      );
      await markFactsPending(engine, {
        pageId: pConfined.id, revision: pConfined.revision, compiledTruth: pConfined.body, policyHash: 'pol1',
        authorityRequestId: req1, writePolicy: { origin_kind: 'put_page', authority_revision: pConfined.revision },
      });
      const rev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid, compiled_truth = $3 WHERE id = $1`, [pConfined.id, rev2, `${EXTRACTABLE_BODY} Confined edit.`]);
      await clearStaleFactsAuthorityOnSkipSql(engine, { pageId: pConfined.id, revision: rev2, reason: 'slug_bound_client' });

      const req2 = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, outcome, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $4, 'default', $2::uuid, $3, 'put_page', 'committed', 'd2', '{}'::jsonb, $5::text::jsonb, $6::text::jsonb, 0, 4096, now())`,
        [req2, inc, pNonBody.slug, writerId, validAuth, JSON.stringify({ revision: pNonBody.revision })],
      );
      await engine.executeRaw(`INSERT INTO config (key, value) VALUES ('sync.write_through', 'false') ON CONFLICT (key) DO UPDATE SET value = 'false'`);
      await markFactsPending(engine, {
        pageId: pNonBody.id, revision: pNonBody.revision, compiledTruth: pNonBody.body, policyHash: 'pol1',
        authorityRequestId: req2,
        writePolicy: { origin_kind: 'put_page', authority_revision: pNonBody.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      const { replaceOrInsertFactsFence, renderFactsTable } = await import('../src/core/facts-fence.ts');
      const { replaceOrInsertLinksFence, renderLinksFence } = await import('../src/core/links-fence.ts');
      const nbWithFences = replaceOrInsertLinksFence(
        replaceOrInsertFactsFence(
          pNonBody.body,
          renderFactsTable([{ rowNum: 1, claim: 'CONFINED_PRIVATE_FENCE_SECRET_DO_NOT_LEAK', kind: 'fact', confidence: 0.9, visibility: 'private', notability: 'high', validFrom: '2026-12-01', validUntil: undefined, source: 'remember', context: '', active: true, supersededBy: undefined, forgotten: false }]),
        ),
        renderLinksFence([{ to: 'companies/acme-example', type: 'works_at', source: 'manual', context: 'CONFINED_LINK_SECRET' }]),
      );
      const nbRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1`, [pNonBody.id, nbWithFences, nbRev2]);

      // Seed Case 3 pages before enabling managed-writer trigger.
      const pBad = await insertPage(engine, { slug: 'reconcile-bad-head' });
      const pGood = await insertPage(engine, { slug: 'reconcile-good-tail' });

      await engine.executeRaw(
        `INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`,
      );

      // Case 1: Confined edit R2 stays skipped_policy with 0 LLM calls.
      const skippedRow = await readDerivedCoverageRowSql(engine, pConfined.id);
      expect(skippedRow!.outcome).toBe('skipped_policy');
      expect(skippedRow!.authority_request_id).toBeNull();

      // Case 2: Concurrent fence write (## Facts + ## Links) on pending put_page advances authority_revision,
      // converges without stale_write_authority drop, and NEVER sends fence text to the LLM.
      const capturedPrompts: string[] = [];
      __setChatTransportForTests(async (req): Promise<ChatResult> => {
        llmCalls++;
        capturedPrompts.push(JSON.stringify(req));
        return {
          text: JSON.stringify({
            facts: [{ fact: 'Alice Example approved durable queue rollout', kind: 'decision', entity: 'alice-example', notability: 'high' }],
          }),
          model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      const advanced = await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pNonBody.id, readRevision: nbRev2,
        extractableHash: computeExtractableContentHash(nbWithFences),
      });
      expect(advanced).toBe(true);
      const nbRow = await readDerivedCoverageRowSql(engine, pNonBody.id);
      expect(nbRow!.write_policy?.authority_revision).toBe(nbRev2);

      const rec2 = await reconcileDueFactsPages(engine);
      expect(rec2.enqueued).toBe(1);
      await runQueuedFactsJobs(engine);
      expect(llmCalls).toBe(1);
      expect(capturedPrompts.join('\n')).not.toContain('CONFINED_PRIVATE_FENCE_SECRET_DO_NOT_LEAK');
      expect(capturedPrompts.join('\n')).not.toContain('CONFINED_LINK_SECRET');
      expect((await readDerivedCoverageRowSql(engine, pNonBody.id))!.outcome).toBe('covered_populated');

      // Case 3: Per-row reconcile isolation — a corrupt/failing oldest due row defers without starving healthy rows behind it.
      const badReqId = randomUUID();
      const goodReqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, outcome, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $4, 'default', $2::uuid, $3, 'put_page', 'committed', 'd3', '{}'::jsonb, $5::text::jsonb, $6::text::jsonb, 0, 4096, now())`,
        [goodReqId, inc, pGood.slug, writerId, validAuth, JSON.stringify({ revision: pGood.revision })],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, outcome, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $4, 'default', $2::uuid, $3, 'put_page', 'committed', 'd-bad', '{}'::jsonb, '{"kind":"corrupt_unknown"}'::jsonb, $5::text::jsonb, 0, 4096, now())`,
        [badReqId, inc, pBad.slug, writerId, JSON.stringify({ revision: pBad.revision })],
      );
      await markFactsPending(engine, {
        pageId: pBad.id, revision: pBad.revision, compiledTruth: pBad.body, policyHash: 'pol1',
        authorityRequestId: badReqId,
        writePolicy: { origin_kind: 'put_page', authority_revision: pBad.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      await markFactsPending(engine, {
        pageId: pGood.id, revision: pGood.revision, compiledTruth: pGood.body, policyHash: 'pol1',
        authorityRequestId: goodReqId,
        writePolicy: { origin_kind: 'put_page', authority_revision: pGood.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      await engine.executeRaw(`UPDATE page_extraction_state SET first_pending_at = now() - interval '10 minutes' WHERE page_id = $1`, [pBad.id]);
      const recIsolated = await reconcileDueFactsPages(engine);
      expect(recIsolated.enqueued).toBe(1);
    });

    test('stale worker lease takeover cannot clobber covered_populated with terminal or non-terminal outcomes', async () => {
      const page = await insertPage(engine, { slug: 'lease-fence-page' });
      const hash = computeExtractableContentHash(page.body);
      const claimA = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: page.revision, extractableHash: hash, policyHash: 'pol1', owner: 'workerA',
      });
      if (!claimA.claimed) throw new Error('expected claimA');

      // Expire Worker A lease so Worker B takes over and commits covered_populated.
      await engine.executeRaw(
        `UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '5 seconds' WHERE page_id = $1`,
        [page.id],
      );
      const claimB = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: page.revision, extractableHash: hash, policyHash: 'pol1', owner: 'workerB',
      });
      if (!claimB.claimed) throw new Error('expected claimB');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: page.revision, attemptId: claimB.attemptId,
        outcome: 'covered_populated', extractableHash: hash, policyHash: 'pol1',
      });

      // Late Worker A tries covered_empty, deferred, and failed -> all rejected as attempt_mismatch.
      for (const outcome of ['covered_empty', 'deferred', 'failed'] as const) {
        const stale = await recordDerivedCoverageOutcomeSql(engine, {
          pageId: page.id, readRevision: page.revision, attemptId: claimA.attemptId,
          outcome, errorCode: 'stale_worker', budgetDelta: 1,
        });
        expect(stale).toEqual({ applied: false, outcome, reason: 'attempt_mismatch' });
      }

      const finalRow = await readDerivedCoverageRowSql(engine, page.id);
      expect(finalRow!.outcome).toBe('covered_populated');
      expect(finalRow!.failure_budget_spent).toBe(0);
    });

    test('Cut C post-dispatch crash settles landed receipts, waits across remote-batch deferrals, and holds ambiguous/expired items', async () => {
      // 1. Landed facts receipt settles with 0 duplicate LLM calls.
      const pLanded = await insertPage(engine, { slug: 'cutc-landed' });
      const c1 = await claimDerivedCoverageLeaseSql(engine, { pageId: pLanded.id, readRevision: pLanded.revision, owner: 'w1' });
      if (!c1.claimed) throw new Error('expected c1');
      await markDerivedDispatchedSql(engine, pLanded.id, c1.attemptId);
      await engine.executeRaw(
        `UPDATE page_extraction_state
            SET watermark_sha256 = $2,
                watermark_bytes = $3,
                watermark_updated_at = now(),
                in_flight_lease_expires_at = now() - interval '5 seconds'
          WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [pLanded.id, computeExtractableWatermarkSha256(pLanded.body), Buffer.byteLength(pLanded.body, 'utf8')],
      );
      const act1 = await claimAndReconcileFactsAttempt(engine, {
        pageId: pLanded.id, sourceId: pLanded.sourceId, slug: pLanded.slug, readRevision: pLanded.revision,
        extractableHash: computeExtractableContentHash(pLanded.body), policyHash: 'pol1', segmented: false,
        bodySha256: computeExtractableWatermarkSha256(pLanded.body), owner: 'w2',
      });
      expect(act1.action).toBe('settled_from_receipt');
      expect((await readDerivedCoverageRowSql(engine, pLanded.id))!.outcome).toBe('covered_populated');

      // 2. Remote batch in_progress -> wait_remote_batch across multiple deferral cycles -> per-item applied -> settled_from_receipt.
      const pBatch = await insertPage(engine, { slug: 'cutc-remote-batch' });
      const batchId = `mb-${randomUUID()}`;
      await engine.executeRaw(
        `INSERT INTO model_batches (id, provider_batch_id, phase, source_id, model, scope_fingerprint, state, request_count, manifest_hash)
         VALUES ($1, $2, 'extract_atoms', 'default', 'claude-test', 'fp1', 'in_progress', 1, 'mh1')`,
        [batchId, `prov-${batchId}`],
      );
      const [item] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO model_batch_items (phase, source_id, origin_kind, origin_key, request_hash, state)
         VALUES ('extract_atoms', 'default', 'page', $1, 'rh-b', 'in_batch') RETURNING id`,
        [pBatch.slug],
      );
      await engine.executeRaw(
        `INSERT INTO model_batch_attempts (batch_id, custom_id, item_id, request_hash) VALUES ($1, 'cid-b', $2, 'rh-b')`,
        [batchId, Number(item!.id)],
      );
      const cb1 = await claimDerivedCoverageLeaseSql(engine, { pageId: pBatch.id, readRevision: pBatch.revision, owner: 'wb1' });
      if (!cb1.claimed) throw new Error('expected cb1');
      await attachDerivedProviderBatchRefSql(engine, pBatch.id, cb1.attemptId, batchId);
      await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '5 seconds' WHERE page_id = $1`, [pBatch.id]);

      const w1 = await claimAndReconcileFactsAttempt(engine, {
        pageId: pBatch.id, sourceId: pBatch.sourceId, slug: pBatch.slug, readRevision: pBatch.revision,
        extractableHash: computeExtractableContentHash(pBatch.body), policyHash: 'pol1', segmented: false,
        bodySha256: computeExtractableWatermarkSha256(pBatch.body), owner: 'wb2',
      });
      expect(w1.action).toBe('wait_remote_batch');

      // Deferral expires while batch is still in_progress -> MUST still wait_remote_batch (never double-spend!).
      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = now() - interval '5 seconds' WHERE page_id = $1`, [pBatch.id]);
      const w2 = await claimAndReconcileFactsAttempt(engine, {
        pageId: pBatch.id, sourceId: pBatch.sourceId, slug: pBatch.slug, readRevision: pBatch.revision,
        extractableHash: computeExtractableContentHash(pBatch.body), policyHash: 'pol1', segmented: false,
        bodySha256: computeExtractableWatermarkSha256(pBatch.body), owner: 'wb3',
      });
      expect(w2.action).toBe('wait_remote_batch');

      // Item applies -> next claim settles cleanly from receipt with 0 duplicate LLM calls.
      await engine.executeRaw(`UPDATE model_batches SET state = 'collected' WHERE id = $1`, [batchId]);
      await engine.executeRaw(`UPDATE model_batch_items SET state = 'applied', applied_at = now(), publication_ref = 'pub-b' WHERE id = $1`, [Number(item!.id)]);
      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = now() - interval '5 seconds' WHERE page_id = $1`, [pBatch.id]);
      const w3 = await claimAndReconcileFactsAttempt(engine, {
        pageId: pBatch.id, sourceId: pBatch.sourceId, slug: pBatch.slug, readRevision: pBatch.revision,
        extractableHash: computeExtractableContentHash(pBatch.body), policyHash: 'pol1', segmented: false,
        bodySha256: computeExtractableWatermarkSha256(pBatch.body), owner: 'wb4',
      });
      expect(w3.action).toBe('settled_from_receipt');

      // 3. Post-dispatch crash with NO landed receipt holds in ambiguous_held & surfaces in health.
      const pAmb = await insertPage(engine, { slug: 'cutc-ambiguous' });
      const ca1 = await claimDerivedCoverageLeaseSql(engine, { pageId: pAmb.id, readRevision: pAmb.revision, owner: 'wa1' });
      if (!ca1.claimed) throw new Error('expected ca1');
      await markDerivedDispatchedSql(engine, pAmb.id, ca1.attemptId);
      await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '5 seconds' WHERE page_id = $1`, [pAmb.id]);
      const actAmb = await claimAndReconcileFactsAttempt(engine, {
        pageId: pAmb.id, sourceId: pAmb.sourceId, slug: pAmb.slug, readRevision: pAmb.revision,
        extractableHash: computeExtractableContentHash(pAmb.body), policyHash: 'pol1', segmented: false,
        bodySha256: computeExtractableWatermarkSha256(pAmb.body), owner: 'wa2',
      });
      expect(actAmb.action).toBe('held_ambiguous');
      const health = await readFactsCoverageHealth(engine, ['default']);
      expect(health.length).toBe(1);
      expect(health[0]!.ambiguous_held).toBe(1);
    });

    test('failure budget exhaustion stops retrying at 5 failures and editing to a new revision resets budget and converges', async () => {
      let llmCalls = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls++;
        return {
          text: JSON.stringify({
            facts: [{ fact: 'Acme Example recovered on rev2.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }],
          }),
          model: 'gpt-4o-mini',
          stopReason: 'end',
          blocks: [],
          providerId: 'test',
          usage: { input_tokens: 80, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      const page = await insertPage(engine, { slug: 'budget-exhaust-recover' });
      for (let i = 0; i < 5; i++) {
        const c = await claimDerivedCoverageLeaseSql(engine, { pageId: page.id, readRevision: page.revision, owner: `w-${i}` });
        if (!c.claimed) throw new Error(`expected claim ${i}`);
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: page.id, readRevision: page.revision, attemptId: c.attemptId,
          outcome: 'failed', errorCode: 'provider_500', budgetDelta: 1, retryDelayMs: 0,
        });
      }
      const held = await readDerivedCoverageRowSql(engine, page.id);
      expect(held!.outcome).toBe('budget_exhausted');
      expect(held!.failure_budget_spent).toBe(5);

      // Held revision does NOT re-enqueue.
      const recHeld = await reconcileDueFactsPages(engine);
      expect(recHeld.enqueued).toBe(0);

      // Editing page to R2 resets budget and converges.
      const rev2 = randomUUID();
      const body2 = `${EXTRACTABLE_BODY} Revised content for rev2.`;
      await engine.executeRaw(
        `UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid, updated_at = now() WHERE id = $1`,
        [page.id, body2, rev2],
      );
      await markFactsPending(engine, {
        pageId: page.id, revision: rev2, compiledTruth: body2,
        policyHash: computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' }),
      });
      await engine.executeRaw('DELETE FROM minion_jobs');

      const recR2 = await reconcileDueFactsPages(engine);
      expect(recR2.enqueued).toBe(1);
      await runQueuedFactsJobs(engine);
      expect(llmCalls).toBe(1);

      const afterR2 = await readDerivedCoverageRowSql(engine, page.id);
      expect(afterR2!.outcome).toBe('covered_populated');
      expect(afterR2!.covered_revision).toBe(rev2);
      expect(afterR2!.failure_budget_spent).toBe(0);
    });

    test('review regressions: skipped classification, in-process abort, policy_hash parity, segmented bodyGeneration, AI guard ordering & lease_lost, and unmanaged writer refusal', async () => {
      // 1. classifyFactsExtractionOutcome handles skipped, segmented_stop=skipped, and deterministic vs transient skipped_reason.
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'extraction_disabled' }))
        .toEqual({ action: 'record', outcome: 'skipped_policy', errorCode: 'extraction_disabled' });
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped: 'eligibility_failed:excluded_type' }))
        .toEqual({ action: 'record', outcome: 'skipped_policy', errorCode: 'eligibility_failed:excluded_type' });
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], segmented_stop: 'purge_sweep_pending' }))
        .toEqual({ action: 'defer', errorCode: 'segmented_purge_sweep_pending', retryDelayMs: 30_000 });
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], segmented_stop: 'skipped' }))
        .toEqual({ action: 'record', outcome: 'failed', errorCode: 'segmented_skipped', budgetDelta: 1, retryDelayMs: 60_000 });
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped_reason: 'content_filter', segmented_stop: 'skipped' }))
        .toEqual({ action: 'record', outcome: 'skipped_policy', errorCode: 'content_filter' });
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped_reason: 'refusal' }))
        .toEqual({ action: 'record', outcome: 'skipped_policy', errorCode: 'refusal' });
      expect(classifyFactsExtractionOutcome({ mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped_reason: 'chat_unavailable' }))
        .toEqual({ action: 'record', outcome: 'failed', errorCode: 'chat_unavailable', budgetDelta: 1, retryDelayMs: 60_000 });

      // 2. In-process queued extraction aborted via signal records deferred (never covered_empty).
      const abortPage = await insertPage(engine, { slug: 'inproc-abort-page' });
      const abortPolicy = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'sync:import' });
      await markFactsPending(engine, {
        pageId: abortPage.id, revision: abortPage.revision, compiledTruth: abortPage.body, policyHash: abortPolicy,
      });
      const ac = new AbortController();
      ac.abort(new Error('shutdown'));
      await runInProcessQueuedExtractionWithCoverage(engine, {
        unmanaged: { pageId: abortPage.id, revision: abortPage.revision, segmented: false },
        slug: abortPage.slug,
        sourceId: abortPage.sourceId,
        queuedExtractableHash: computeExtractableContentHash(abortPage.body),
        queuedBodySha256: computeExtractableWatermarkSha256(abortPage.body),
        policyHash: abortPolicy,
        signal: ac.signal,
        matchesSnapshot: () => true,
        execute: async () => ({ inserted: 0, duplicate: 0, superseded: 0, fact_ids: [] }),
      });
      const abortRow = await readDerivedCoverageRowSql(engine, abortPage.id);
      expect(abortRow!.outcome).toBe('deferred');
      expect(abortRow!.last_error_code).toBe('aborted');
      expect(abortRow!.covered_extractable_hash).toBeNull();

      // 3. Policy hash normalization parity between put_page / connector intents and facts-absorb.
      expect(normalizeFactsOriginKind('put_page')).toBe('mcp:put_page');
      expect(normalizeFactsOriginKind('connector_v2_slack')).toBe('sync:import');
      expect(normalizeFactsOriginKind('managed_connector_google')).toBe('sync:import');
      expect(computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'put_page' }))
        .toBe(computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' }));
      expect(computeFactsPolicyHash({ notabilityFilter: 'high-only', visibility: 'private', originKind: 'connector_v2_slack' }))
        .toBe(computeFactsPolicyHash({ notabilityFilter: 'high-only', visibility: 'private', originKind: 'sync:import' }));

      // 4. Segmented page bodyGeneration read from PageSnapshot preserves authority on non-body write.
      const segRev1 = randomUUID();
      const [segRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (slug, title, type, compiled_truth, timeline, source_id, knowledge_revision, body_storage, body_generation, body_bytes)
         VALUES ('seg-body-gen', 'Seg', 'note', NULL, NULL, 'default', $1::uuid, 'segmented', 3, 128) RETURNING id`,
        [segRev1],
      );
      const segSnap = await engine.readPageSnapshot('seg-body-gen', { sourceId: 'default' });
      expect(segSnap?.bodyGeneration).toBe(3);
      await markFactsPending(engine, {
        pageId: Number(segRow!.id), revision: segRev1, compiledTruth: null, segmented: true,
        bodyGeneration: segSnap!.bodyGeneration ?? null, policyHash: abortPolicy,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segRev1, notability_filter: 'all', visibility: 'private' },
      });
      const segRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET title = 'Seg Renamed', knowledge_revision = $2::uuid WHERE id = $1`, [Number(segRow!.id), segRev2]);
      const segAdvanced = await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: Number(segRow!.id), readRevision: segRev2, extractableHash: null, bodyGeneration: 3,
      });
      expect(segAdvanced).toBe(true);
      const segCov = await readDerivedCoverageRowSql(engine, Number(segRow!.id));
      expect(segCov!.write_policy?.authority_body_generation).toBe(3);
      expect(segCov!.write_policy?.authority_revision).toBe(segRev2);

      // 5. Parent AI guard SpendGroupPressureError never stamps dispatched_at or burns failure_budget_spent.
      let transportCalled = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        transportCalled++;
        return {
          text: JSON.stringify({ facts: [] }),
          model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      const guardPage = await insertPage(engine, { slug: 'ai-guard-order-page' });
      const guardPolicy = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: guardPage.id, revision: guardPage.revision, compiledTruth: guardPage.body, policyHash: guardPolicy,
      });
      const handler = makeFactsAbsorbHandler(engine);
      const makeJob = (id: number, p: { id: number; slug: string; sourceId: string; revision: string }): MinionJobContext => ({
        id, name: 'facts-absorb',
        data: { page_id: p.id, slug: p.slug, sourceId: p.sourceId, source: 'mcp:put_page', revision: p.revision, notabilityFilter: 'all', visibility: 'private' },
        attempts_made: 0, idempotency_key: null, signal: new AbortController().signal,
        deadlineAtMs: null, shutdownSignal: new AbortController().signal,
        updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
        isActive: async () => true, readInbox: async () => [],
      });
      let guardErr: unknown = null;
      try {
        await withAIInvocationGuard(async () => {
          throw new SpendGroupPressureError('facts', 100, 100);
        }, () => handler(makeJob(701, guardPage)));
      } catch (e) {
        guardErr = e;
      }
      expect(guardErr).toBeInstanceOf(SpendGroupPressureError);
      expect(transportCalled).toBe(0);
      const afterGuard = await readDerivedCoverageRowSql(engine, guardPage.id);
      expect(afterGuard!.dispatched_at).toBeNull();
      expect(afterGuard!.outcome).toBe('deferred');
      expect(afterGuard!.failure_budget_spent).toBe(0);

      // 6. Expired lease inside onBeforeLlmDispatch throws JobDeferredError('lease_lost') directly without burning budget.
      const leasePage = await insertPage(engine, { slug: 'lease-lost-page' });
      await markFactsPending(engine, {
        pageId: leasePage.id, revision: leasePage.revision, compiledTruth: leasePage.body, policyHash: guardPolicy,
      });
      let leaseErr: unknown = null;
      try {
        await withAIInvocationGuard(async () => {
          // Expire the lease right after claim and right before onBeforeLlmDispatch runs.
          await engine.executeRaw(
            `UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '10 seconds' WHERE page_id = $1`,
            [leasePage.id],
          );
          return { settle: async () => {} };
        }, () => handler(makeJob(702, leasePage)));
      } catch (e) {
        leaseErr = e;
      }
      expect(leaseErr).toBeInstanceOf(JobDeferredError);
      expect((leaseErr as JobDeferredError).reason).toBe('lease_lost');
      expect(transportCalled).toBe(0);
      const afterLease = await readDerivedCoverageRowSql(engine, leasePage.id);
      expect(afterLease!.failure_budget_spent).toBe(0);

      // 7. Unmanaged claimed worktree refusal records budget_exhausted (write_refused) so reconcileDueFactsPages stops re-enqueuing.
      const claimedDir = mkdtempSync(join(tmpdir(), 'gbrain-claimed-refusal-'));
      try {
        writeFileSync(join(claimedDir, '.gbrain-managed'), JSON.stringify({ brain_id: 'other-brain', source_id: 'claimed-src' }));
        await engine.executeRaw(
          `INSERT INTO sources (id, name, local_path) VALUES ('claimed-src', 'claimed-src', $1)
           ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
          [claimedDir],
        );
        const claimedPage = await insertPage(engine, { slug: 'claimed-refusal-page', sourceId: 'claimed-src' });
        await markFactsPending(engine, {
          pageId: claimedPage.id, revision: claimedPage.revision, compiledTruth: claimedPage.body, policyHash: guardPolicy,
        });
        let refusedErr: unknown = null;
        try {
          await handler(makeJob(703, claimedPage));
        } catch (e) {
          refusedErr = e;
        }
        expect(refusedErr).toBeInstanceOf(UnrecoverableError);
        const afterClaimed = await readDerivedCoverageRowSql(engine, claimedPage.id);
        expect(afterClaimed!.outcome).toBe('budget_exhausted');
        expect(afterClaimed!.last_error_code).toBe('write_refused');
        await reconcileDueFactsPages(engine);
        const claimedJobs = await engine.executeRaw<{ id: number }>(
          `SELECT id FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'page_id' = $1`,
          [String(claimedPage.id)],
        );
        expect(claimedJobs.length).toBe(0);
      } finally {
        rmSync(claimedDir, { recursive: true, force: true });
      }

      // 8. Handler-level segmented Cut C: live-lease non-body write preserves dispatched_at + provider_batch_ref -> 0 LLM calls -> ambiguous_held.
      const segCutRev1 = randomUUID();
      const [segCutRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO pages (slug, title, type, compiled_truth, timeline, source_id, knowledge_revision, body_storage, body_generation, body_bytes)
         VALUES ('seg-cut-c-handler', 'Seg Cut C', 'note', NULL, NULL, 'default', $1::uuid, 'segmented', 5, 128) RETURNING id`,
        [segCutRev1],
      );
      const segCutId = Number(segCutRow!.id);
      await markFactsPending(engine, {
        pageId: segCutId, revision: segCutRev1, compiledTruth: null, segmented: true,
        bodyGeneration: 5, policyHash: guardPolicy,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segCutRev1, notability_filter: 'all', visibility: 'private' },
      });
      const segCl = await claimDerivedCoverageLeaseSql(engine, {
        pageId: segCutId, readRevision: segCutRev1, extractableHash: null, bodyGeneration: 5, policyHash: guardPolicy, owner: 'w-seg-crash',
      });
      expect(segCl.claimed).toBe(true);
      if (!segCl.claimed) throw new Error('expected segmented claim');
      expect(await markDerivedDispatchedSql(engine, segCutId, segCl.attemptId)).toBe(true);
      expect(await attachDerivedProviderBatchRefSql(engine, segCutId, segCl.attemptId, 'batch-seg-live-1')).toBe(true);
      const segCutRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET title = 'Seg Cut C Renamed', knowledge_revision = $2::uuid WHERE id = $1`, [segCutId, segCutRev2]);
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: segCutId, readRevision: segCutRev2, extractableHash: null, bodyGeneration: 5,
      })).toBe(true);
      await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute' WHERE page_id = $1`, [segCutId]);
      transportCalled = 0;
      let segHeldErr: unknown = null;
      try {
        await handler(makeJob(704, { id: segCutId, slug: 'seg-cut-c-handler', sourceId: 'default', revision: segCutRev2 }));
      } catch (e) {
        segHeldErr = e;
      }
      expect(segHeldErr).toBeInstanceOf(UnrecoverableError);
      expect(String((segHeldErr as Error).message)).toContain('facts_coverage_ambiguous_held');
      expect(transportCalled).toBe(0);
      const afterSegCut = await readDerivedCoverageRowSql(engine, segCutId);
      expect(afterSegCut!.outcome).toBe('ambiguous_held');
      expect(afterSegCut!.dispatched_at).not.toBeNull();
    });

    test('hardening regressions: on-demand drain recovery, Cut C skip parking (no livelock), segmented timeline confinement, post-dispatch AbortError, and segmented self-fence', async () => {
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      const handler = makeFactsAbsorbHandler(engine);

      // 1. Independent on-demand utility proof: queue wipe recovers end-to-end via runPhaseFactsDrain / runFactsDrain without background timers.
      const pDrain = await insertPage(engine, { slug: 'on-demand-drain-recovery' });
      await markFactsPending(engine, {
        pageId: pDrain.id, revision: pDrain.revision, compiledTruth: pDrain.body, policyHash,
        writePolicy: { origin_kind: 'mcp:put_page', pending_revision: pDrain.revision, notability_filter: 'all', visibility: 'private' },
      });
      await engine.executeRaw(`DELETE FROM persistence_effects`);
      await engine.executeRaw(`DELETE FROM minion_jobs`);
      // shouldStop quiesces reconcileDueFactsPages immediately.
      const stopped = await reconcileDueFactsPages(engine, { shouldStop: () => true });
      expect(stopped.scanned).toBe(0);
      expect(stopped.enqueued).toBe(0);

      let drainLlmCalls = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        drainLlmCalls++;
        return {
          text: JSON.stringify({
            facts: [{ fact: 'Alice Example approved durable queue rollout at Acme Example', kind: 'fact', confidence: 0.95 }],
          }),
          model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 100, output_tokens: 40, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      const phaseRes = await runPhaseFactsDrain(engine, { dryRun: false });
      expect(phaseRes.phase).toBe('facts_drain');
      if (engine.kind === 'pglite') {
        expect(drainLlmCalls).toBe(1);
        const covPglite = await readDerivedCoverageRowSql(engine, pDrain.id);
        expect(covPglite!.outcome).toBe('covered_populated');
        expect(covPglite!.covered_revision).toBe(pDrain.revision);
      } else {
        // Postgres brains re-enqueue via runPhaseFactsDrain; running that re-enqueued job settles coverage.
        const queue = new MinionQueue(engine);
        const claimed = await queue.claim('pg-on-demand-drain', 60_000, 'default', ['facts-absorb']);
        expect(claimed).not.toBeNull();
        expect(claimed!.data.page_id).toBe(pDrain.id);
        await handler({
          id: claimed!.id, name: 'facts-absorb', data: claimed!.data,
          attempts_made: 0, idempotency_key: claimed!.idempotency_key,
          signal: new AbortController().signal, deadlineAtMs: null, shutdownSignal: new AbortController().signal,
          updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
          isActive: async () => true, readInbox: async () => [],
        });
        expect(drainLlmCalls).toBe(1);
        const covPg = await readDerivedCoverageRowSql(engine, pDrain.id);
        expect(covPg!.outcome).toBe('covered_populated');
        expect(covPg!.covered_revision).toBe(pDrain.revision);
      }

      // 2. Post-dispatch thrown AbortError in facts-absorb preserves dispatched_at + idempotency key for Cut C.
      const pAbort = await insertPage(engine, { slug: 'abort-post-dispatch' });
      await markFactsPending(engine, {
        pageId: pAbort.id, revision: pAbort.revision, compiledTruth: pAbort.body, policyHash,
      });
      const abortCtrl = new AbortController();
      let calls = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        calls++;
        abortCtrl.abort(new DOMException('aborted mid-call', 'AbortError'));
        throw abortCtrl.signal.reason;
      });
      const abortJob: MinionJobContext = {
        id: 801, name: 'facts-absorb',
        data: { page_id: pAbort.id, slug: pAbort.slug, sourceId: pAbort.sourceId, source: 'mcp:put_page', revision: pAbort.revision, notabilityFilter: 'all', visibility: 'private' },
        attempts_made: 0, idempotency_key: null, signal: abortCtrl.signal,
        deadlineAtMs: null, shutdownSignal: new AbortController().signal,
        updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
        isActive: async () => true, readInbox: async () => [],
      };
      let abortCaught: unknown = null;
      try {
        await handler(abortJob);
      } catch (err) {
        abortCaught = err;
      }
      expect(abortCaught).not.toBeNull();
      expect(calls).toBe(1);
      const afterAbort = await readDerivedCoverageRowSql(engine, pAbort.id);
      expect(afterAbort!.outcome).toBe('failed');
      expect(afterAbort!.last_error_code).toBe('aborted_post_dispatch');
      expect(afterAbort!.dispatched_at).not.toBeNull();
      expect(afterAbort!.in_flight_idempotency_key).not.toBeNull();

      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = now() - interval '1 second' WHERE page_id = $1`, [pAbort.id]);
      let cutCErr: unknown = null;
      try {
        await handler({ ...abortJob, id: 802, signal: new AbortController().signal });
      } catch (err) {
        cutCErr = err;
      }
      expect(cutCErr).toBeInstanceOf(UnrecoverableError);
      expect(String((cutCErr as Error).message)).toContain('facts_coverage_ambiguous_held');
      expect(calls).toBe(1);

      // 2b. Local in-process queue: post-dispatch thrown AbortError with unaborted signal preserves dispatched_at.
      const pInprocAbort = await insertPage(engine, { slug: 'inproc-abort-unaborted-signal' });
      await markFactsPending(engine, {
        pageId: pInprocAbort.id, revision: pInprocAbort.revision, compiledTruth: pInprocAbort.body, policyHash,
      });
      const unabortedSignal = new AbortController().signal;
      let inprocAbortErr: unknown = null;
      try {
        await runInProcessQueuedExtractionWithCoverage(engine, {
          sourceId: pInprocAbort.sourceId, slug: pInprocAbort.slug, policyHash,
          queuedExtractableHash: null, queuedBodySha256: null,
          unmanaged: { pageId: pInprocAbort.id, revision: pInprocAbort.revision, segmented: false },
          signal: unabortedSignal,
          matchesSnapshot: () => true,
          execute: async ({ onBeforeLlmDispatch }) => {
            await onBeforeLlmDispatch?.();
            throw new DOMException('provider request timeout', 'AbortError');
          },
        });
      } catch (err) {
        inprocAbortErr = err;
      }
      expect(inprocAbortErr).not.toBeNull();
      const afterInprocAbort = await readDerivedCoverageRowSql(engine, pInprocAbort.id);
      expect(afterInprocAbort!.outcome).toBe('failed');
      expect(afterInprocAbort!.last_error_code).toBe('aborted_post_dispatch');
      expect(afterInprocAbort!.dispatched_at).not.toBeNull();
      await engine.executeRaw(`UPDATE page_extraction_state SET outcome = 'covered_empty', covered_revision = $2, first_pending_at = NULL, next_retry_at = NULL WHERE page_id = $1`, [pInprocAbort.id, pInprocAbort.revision]);

      // 3. Security regression: confined add_timeline_entry on a segmented page NEVER carries an unconfined pending authority_request_id.
      await ensureSource(engine, 'default');
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id = 'default'`);
      const inc = srcRow!.incarnation;
      const writerId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_local_writers (id, lane, credential_hash, grant_ceiling)
         VALUES ($1::uuid, 'cli', 'hash-harden', '{"scopes":["write"],"sourceIds":["*"]}'::jsonb)`,
        [writerId],
      );
      const validAuthJson = JSON.stringify({
        version: 1,
        remote: false,
        principal: { kind: 'local_cli', id: writerId },
        sourceId: 'default',
        sourceIncarnation: inc,
        scopes: ['write'],
        slugPrefixes: null,
      });
      const { pageId: segTlId } = await segmentPage(engine, 'seg-timeline-confined', {
        generation: 2,
        occurrences: [
          { id: 201, byteStart: 0, genFrom: 2, chunks: [{ text: 'Alice Example leads platform engineering at Acme Example on durable derived coverage.' }] },
        ],
      });
      const [segTlInit] = await engine.executeRaw<{ knowledge_revision: string }>(
        `SELECT knowledge_revision::text AS knowledge_revision FROM pages WHERE id = $1`,
        [segTlId],
      );
      const segTlRev1 = segTlInit!.knowledge_revision;
      const unconfinedReqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $3, 'default', $2::uuid, 'seg-timeline-confined', 'put_page', 'committed', 'd-tl-1', '{}'::jsonb, $4::text::jsonb, 0, 4096, now())`,
        [unconfinedReqId, inc, writerId, validAuthJson],
      );
      await markFactsPending(engine, {
        pageId: segTlId, revision: segTlRev1, compiledTruth: null, segmented: true, bodyGeneration: 2, policyHash,
        authorityRequestId: unconfinedReqId,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segTlRev1, notability_filter: 'all', visibility: 'private' },
      });
      const segTlRev2 = randomUUID();
      await engine.executeRaw(
        `UPDATE pages SET knowledge_revision = $2::uuid, body_generation = 3 WHERE id = $1`,
        [segTlId, segTlRev2],
      );
      const snapTl = await engine.readPageSnapshot('seg-timeline-confined', { sourceId: 'default' });
      const tlReqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $3, 'default', $2::uuid, 'seg-timeline-confined', 'add_timeline_entry', 'committed', 'd-tl-2', '{}'::jsonb, '{"remote":true}'::jsonb, 0, 4096, now())`,
        [tlReqId, inc, writerId],
      );
      await queuePublicationEffects(
        engine,
        {
          id: tlReqId, source_id: 'default', source_incarnation: inc, worktree_id: null,
          slug: 'seg-timeline-confined', operation: 'add_timeline_entry', intent: {},
          authority: { remote: true }, principal_kind: 'local_cli', principal_id: writerId,
        } as unknown as Parameters<typeof queuePublicationEffects>[1],
        snapTl,
        {},
        { observedRevision: segTlRev1 } as unknown as Parameters<typeof queuePublicationEffects>[4],
      );
      const segTlAfter = await readDerivedCoverageRowSql(engine, segTlId);
      expect(segTlAfter!.write_policy?.authority_revision).toBe(segTlRev1);
      expect(segTlAfter!.write_policy?.authority_revision).not.toBe(segTlRev2);

      // 4. Multi-window segmented page survives Window 1 self-fence (knowledge_revision + body_generation bump) and completes Window 2 without lease_lost.
      const segWin1Text = 'Alice Example leads platform engineering at Acme Example on durable derived coverage window one.\n';
      const segWin2Text = 'Bob Example oversees distributed indexing at Acme Example on durable derived coverage window two.\n';
      const { pageId: segId } = await segmentPage(engine, 'seg-self-fence', {
        generation: 2,
        occurrences: [
          { id: 101, byteStart: 0, genFrom: 2, chunks: [{ text: segWin1Text }] },
          { id: 102, byteStart: Buffer.byteLength(segWin1Text, 'utf8'), genFrom: 2, chunks: [{ text: segWin2Text }] },
        ],
      });
      const segWin1Out = segmentString(segWin1Text, initialEntryState({ region: 'truth' }), { byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof' })[0]!;
      const segWin2Out = segmentString(segWin2Text, segWin1Out.exitState, { byteStart: segWin1Out.bytes.length, lineStart: segWin1Out.lineCount, fenceTrust: 'trusted', end: 'eof' })[0]!;
      await engine.executeRaw(`UPDATE pages SET segmenter_version = $2, body_flags = '{"fence_trust":"trusted"}'::jsonb WHERE id = $1`, [segId, SEGMENTER_VERSION]);
      await engine.executeRaw('UPDATE page_body_manifest SET entry_state = $2::text::jsonb, protected_regions = $3::text::jsonb WHERE page_id = $1 AND occurrence_id = 101', [segId, JSON.stringify(segWin1Out.entryState), JSON.stringify(segWin1Out.protectedRegions)]);
      await engine.executeRaw('UPDATE page_body_manifest SET entry_state = $2::text::jsonb, protected_regions = $3::text::jsonb WHERE page_id = $1 AND occurrence_id = 102', [segId, JSON.stringify(segWin2Out.entryState), JSON.stringify(segWin2Out.protectedRegions)]);
      const [segInit] = await engine.executeRaw<{ knowledge_revision: string }>(
        `SELECT knowledge_revision::text AS knowledge_revision FROM pages WHERE id = $1`,
        [segId],
      );
      const segRev1 = segInit!.knowledge_revision;
      await markFactsPending(engine, {
        pageId: segId, revision: segRev1, compiledTruth: null, segmented: true, bodyGeneration: 2, policyHash,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segRev1, notability_filter: 'all', visibility: 'private' },
      });
      const segRev2 = randomUUID();
      let segWindowsCalled = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        segWindowsCalled++;
        if (segWindowsCalled === 1) {
          // Simulate Window 1 self-fence bumping knowledge_revision + body_generation before Window 2 dispatches.
          await engine.executeRaw(
            `UPDATE pages SET knowledge_revision = $2::uuid, body_generation = 3 WHERE id = $1`,
            [segId, segRev2],
          );
        }
        return {
          text: JSON.stringify({ facts: [] }),
          model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });
      const segJob: MinionJobContext = {
        id: 803, name: 'facts-absorb',
        data: { page_id: segId, slug: 'seg-self-fence', sourceId: 'default', source: 'mcp:put_page', revision: segRev1, notabilityFilter: 'all', visibility: 'private' },
        attempts_made: 0, idempotency_key: null, signal: new AbortController().signal,
        deadlineAtMs: null, shutdownSignal: new AbortController().signal,
        updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {},
        isActive: async () => true, readInbox: async () => [],
      };
      await handler(segJob);
      expect(segWindowsCalled).toBe(2);
      const segFinal = await readDerivedCoverageRowSql(engine, segId);
      expect(segFinal!.in_flight_attempt_id).toBeNull();
      // Slice 1b fails closed when body_generation bumps mid-extraction (never false-covering rev2 without Slice 1c carry).
      expect(segFinal!.outcome).toBe('pending');
      expect(segFinal!.covered_revision).toBeNull();
      // Fail-closed: concurrent segmented body_generation bump during in-process extraction must NOT stamp unextracted revision covered_populated.
      const { pageId: segRaceId } = await segmentPage(engine, 'seg-inproc-race', {
        generation: 2,
        occurrences: [{ id: 109, byteStart: 0, genFrom: 2, chunks: [{ text: 'Alice Example started Acme Example in 2026.\n' }] }],
      });
      const [segRaceInit] = await engine.executeRaw<{ knowledge_revision: string }>(
        `SELECT knowledge_revision::text AS knowledge_revision FROM pages WHERE id = $1`,
        [segRaceId],
      );
      const segRaceRev1 = segRaceInit!.knowledge_revision;
      const segRaceRev2 = randomUUID();
      await markFactsPending(engine, {
        pageId: segRaceId, revision: segRaceRev1, compiledTruth: null, segmented: true, bodyGeneration: 2, policyHash,
        writePolicy: { origin_kind: 'mcp:put_page', pending_revision: segRaceRev1, notability_filter: 'all', visibility: 'private' },
      });
      await runInProcessQueuedExtractionWithCoverage(engine, {
        sourceId: 'default', slug: 'seg-inproc-race', policyHash,
        queuedExtractableHash: null, queuedBodySha256: null,
        unmanaged: { pageId: segRaceId, revision: segRaceRev1, segmented: true },
        matchesSnapshot: () => false,
        execute: async ({ onBeforeLlmDispatch }) => {
          await onBeforeLlmDispatch?.();
          await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid, body_generation = 3 WHERE id = $1`, [segRaceId, segRaceRev2]);
          return { inserted: 1, duplicate: 0, superseded: 0, fact_ids: [1], entity_slugs: ['seg-inproc-race'] };
        },
      });
      const segRaceAfter = await readDerivedCoverageRowSql(engine, segRaceId);
      expect(segRaceAfter!.covered_revision).not.toBe(segRaceRev2);
      expect(segRaceAfter!.outcome).toBe('pending');
      expect(segRaceAfter!.in_flight_attempt_id).toBeNull();
      await engine.executeRaw(`UPDATE page_extraction_state SET outcome = 'covered_empty', covered_revision = $2, first_pending_at = NULL, next_retry_at = NULL WHERE page_id = $1`, [segRaceId, segRaceRev2]);

      // 5. Unleased Cut C rows failing terminal reconcile skips (!auth.ok) settle/park cleanly and NEVER livelock healthy pages behind them.
      await engine.executeRaw(`DELETE FROM minion_jobs`);
      await engine.executeRaw(`DELETE FROM persistence_effects`);
      // Clear earlier pages from due set so this check isolates the 4 test pages cleanly.
      await engine.executeRaw(`UPDATE page_extraction_state SET outcome = 'covered_empty', covered_revision = (SELECT knowledge_revision::text FROM pages WHERE id = page_extraction_state.page_id), first_pending_at = NULL, next_retry_at = NULL WHERE page_id IN ($1, $2)`, [segTlId, segId]);

      const pCutHold = await insertPage(engine, { slug: 'cutc-skip-park-hold' });
      const pCutLanded = await insertPage(engine, { slug: 'cutc-skip-landed' });
      const pCutInProg = await insertPage(engine, { slug: 'cutc-skip-inprog' });
      const pHealthy = await insertPage(engine, { slug: 'cutc-skip-healthy-behind' });
      const validReqId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', $3, 'default', $2::uuid, $4, 'put_page', 'committed', 'd-healthy', '{}'::jsonb, $5::text::jsonb, 0, 4096, now())`,
        [validReqId, inc, writerId, pHealthy.slug, validAuthJson],
      );
      const staleReqA = randomUUID();
      const staleReqB = randomUUID();
      const staleReqC = randomUUID();

      // Seed A (no receipt -> should park in ambiguous_held with cleared authority)
      await markFactsPending(engine, {
        pageId: pCutHold.id, revision: pCutHold.revision, compiledTruth: pCutHold.body, policyHash,
        authorityRequestId: staleReqA,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pCutHold.revision },
      });
      await engine.executeRaw(
        `UPDATE page_extraction_state
            SET outcome = 'uncertain_reconciling', last_attempted_revision = $2,
                dispatched_at = now() - interval '10 minutes',
                first_pending_at = now() - interval '30 minutes'
          WHERE page_id = $1`,
        [pCutHold.id, pCutHold.revision],
      );

      // Seed B (completed facts-absorb receipt -> should settle as covered_populated with cleared authority)
      await markFactsPending(engine, {
        pageId: pCutLanded.id, revision: pCutLanded.revision, compiledTruth: pCutLanded.body, policyHash,
        authorityRequestId: staleReqB,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pCutLanded.revision },
      });
      await engine.executeRaw(
        `UPDATE page_extraction_state
            SET outcome = 'pending', last_attempted_revision = $2,
                dispatched_at = now() - interval '10 minutes',
                first_pending_at = now() - interval '25 minutes'
          WHERE page_id = $1`,
        [pCutLanded.id, pCutLanded.revision],
      );
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, status, data, result, finished_at, submission_authority)
         VALUES ('facts-absorb', 'default', 'completed', $1::text::jsonb, '{"mode":"inline","inserted":1}'::jsonb, now() - interval '5 minutes', '{"kind":"local_cli"}'::jsonb)`,
        [JSON.stringify({ slug: pCutLanded.slug, sourceId: pCutLanded.sourceId, page_id: pCutLanded.id, revision: pCutLanded.revision })],
      );

      // Seed C (remote batch still in_progress -> should back off uncertain_reconciling with next_retry_at > now() and cleared authority)
      await markFactsPending(engine, {
        pageId: pCutInProg.id, revision: pCutInProg.revision, compiledTruth: pCutInProg.body, policyHash,
        authorityRequestId: staleReqC,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pCutInProg.revision },
      });
      await engine.executeRaw(
        `INSERT INTO model_batches (id, provider_batch_id, phase, source_id, model, scope_fingerprint, state, request_count, manifest_hash)
         VALUES ('mb-cutc-skip-prog', 'prov-mb-cutc-skip-prog', 'extract_atoms', 'default', 'claude-test', 'fp-skip', 'in_progress', 1, 'mh-skip')`,
      );
      await engine.executeRaw(
        `UPDATE page_extraction_state
            SET outcome = 'uncertain_reconciling', last_attempted_revision = $2,
                dispatched_at = now() - interval '10 minutes',
                provider_batch_ref = 'mb-cutc-skip-prog',
                first_pending_at = now() - interval '20 minutes'
          WHERE page_id = $1`,
        [pCutInProg.id, pCutInProg.revision],
      );

      // Seed D (healthy authorized page, newest first_pending_at behind A, B, C)
      await markFactsPending(engine, {
        pageId: pHealthy.id, revision: pHealthy.revision, compiledTruth: pHealthy.body, policyHash,
        authorityRequestId: validReqId,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pHealthy.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });

      await engine.executeRaw(`INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`);
      // Run reconcile with limit=2 twice: pass 1 settles A & B; pass 2 backs off C and enqueues healthy D (zero livelock!).
      const rPass1 = await reconcileDueFactsPages(engine, { limit: 2 });
      expect(rPass1.skippedPolicy).toBe(2);
      const rPass2 = await reconcileDueFactsPages(engine, { limit: 2 });
      expect(rPass2.skippedPolicy).toBe(1);
      expect(rPass2.enqueued).toBe(1);

      const covHold = await readDerivedCoverageRowSql(engine, pCutHold.id);
      expect(covHold!.outcome).toBe('ambiguous_held');
      expect(covHold!.authority_request_id).toBeNull();
      expect(covHold!.write_policy).toBeNull();
      expect(covHold!.dispatched_at).not.toBeNull();

      const covLanded = await readDerivedCoverageRowSql(engine, pCutLanded.id);
      expect(covLanded!.outcome).toBe('covered_populated');
      expect(covLanded!.covered_revision).toBe(pCutLanded.revision);
      expect(covLanded!.authority_request_id).toBeNull();
      expect(covLanded!.write_policy).toBeNull();

      const covInProg = await readDerivedCoverageRowSql(engine, pCutInProg.id);
      expect(covInProg!.outcome).toBe('uncertain_reconciling');
      expect(covInProg!.next_retry_at).not.toBeNull();
      expect(Date.parse(covInProg!.next_retry_at!)).toBeGreaterThan(Date.parse(covInProg!.updated_at));
      expect(covInProg!.authority_request_id).toBeNull();
      expect(covInProg!.write_policy).toBeNull();
      expect(covInProg!.provider_batch_ref).toBe('mb-cutc-skip-prog');

      const healthyJobs = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'page_id' = $1`,
        [String(pHealthy.id)],
      );
      expect(healthyJobs.length).toBe(1);
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
    });

    test('privacy boundary: >8,000-char inline tail/window and segmented window/cross-segment extractions never leak protected rows to the LLM', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const capturedPrompts: string[] = [];
      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        capturedPrompts.push(JSON.stringify(opts.messages));
        return {
          text: JSON.stringify({ facts: [] }),
          model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
          usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      // 1. Inline unpaired FACTS_FENCE_BEGIN + >8k tail append never leaks private rows past the tail slice.
      const longProseHead = Array.from({ length: 120 }, (_, i) => 'Public note paragraph ' + i + ': Alice Example works at Acme Example on durable sync.').join('\n');
      const shortProseHead = Array.from({ length: 50 }, (_, i) => 'Public note paragraph ' + i + ': Alice Example works at Acme Example on durable sync.').join('\n');
      const unpairedInitBody = longProseHead + '\n\n## Facts\n' + FACTS_FENCE_BEGIN + '\n| 1 | SECRET_UNPAIRED_ROW_1 | fact | 0.9 | private | high | 2026-01-01 | | note | |\n';
      const pUnpaired = await insertPage(engine, { slug: 'privacy-inline-unpaired', body: unpairedInitBody });
      await runFactsBackstop(
        { slug: pUnpaired.slug, type: 'note', compiled_truth: unpairedInitBody, frontmatter: {} },
        { engine, sourceId: 'default', source: 'mcp:put_page', sessionId: 'priv-1', mode: 'inline', visibility: 'world' },
      );
      expect(capturedPrompts.length).toBe(1);
      expect(capturedPrompts.join('\n')).not.toContain('SECRET_UNPAIRED_ROW_1');

      const appendedSecrets = Array.from({ length: 40 }, (_, i) => '| ' + (i + 2) + ' | SECRET_UNPAIRED_APPEND_' + i + ' | fact | 0.9 | private | high | 2026-01-01 | | note | |').join('\n');
      const unpairedUpdatedBody = unpairedInitBody + appendedSecrets + '\n';
      await engine.executeRaw('UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1', [pUnpaired.id, unpairedUpdatedBody, randomUUID()]);
      capturedPrompts.length = 0;
      await runFactsBackstop(
        { slug: pUnpaired.slug, type: 'note', compiled_truth: unpairedUpdatedBody, frontmatter: {} },
        { engine, sourceId: 'default', source: 'mcp:put_page', sessionId: 'priv-1', mode: 'inline', visibility: 'world' },
      );
      expect(capturedPrompts.length).toBe(0);

      // 2. Inline balanced code-wrapped ## Facts fence straddling an 8,000-char window boundary never leaks to LLM.
      const codeWrappedSecretRows = Array.from({ length: 120 }, (_, i) => '| ' + (i + 1) + ' | SECRET_CODEFENCED_PRIVATE_' + i + ' | fact | 0.9 | private | high | 2026-01-01 | | note | |').join('\n');
      const tripleTick = '```';
      const codeWrappedBody = shortProseHead + '\n\n' + tripleTick + 'markdown\n## Facts\n' + FACTS_FENCE_BEGIN + '\n' + codeWrappedSecretRows + '\n' + FACTS_FENCE_END + '\n' + tripleTick + '\n\nTrailing public summary after code fence.\n';
      const pCodeFence = await insertPage(engine, { slug: 'privacy-inline-codefence', body: codeWrappedBody });
      capturedPrompts.length = 0;
      await runFactsBackstop(
        { slug: pCodeFence.slug, type: 'note', compiled_truth: codeWrappedBody, frontmatter: {} },
        { engine, sourceId: 'default', source: 'mcp:put_page', sessionId: 'priv-2', mode: 'inline', visibility: 'world' },
      );
      expect(capturedPrompts.length).toBeGreaterThan(0);
      expect(capturedPrompts.join('\n')).toContain('Trailing public summary after code fence.');
      expect(capturedPrompts.join('\n')).not.toContain('SECRET_CODEFENCED_PRIVATE_');

      // 3. Real segmented page with a 10,000-char private ## Facts fence spanning an 8,000-char window boundary never leaks to LLM.
      const segPrivateRows = Array.from({ length: 140 }, (_, i) => '| ' + (i + 1) + ' | SECRET_SEG_WINDOW_PRIVATE_' + i + ' | fact | 0.9 | private | high | 2026-01-01 | | note | |').join('\n');
      const segRawDoc = [
        'Public segmented opening line: Alice Example ships durable derived state at Acme Example.',
        '',
        '## Facts',
        FACTS_FENCE_BEGIN,
        segPrivateRows,
        FACTS_FENCE_END,
        '',
        'Public segmented closing line: Bob Example verified the segmented privacy fix.',
      ].join('\n');
      const segChunks = segmentString(segRawDoc, initialEntryState({ region: 'truth' }), {
        byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof',
      });
      const pRealSeg = await insertPage(engine, { slug: 'privacy-real-segmented', body: 'placeholder' });
      const totalSegBytes = segChunks.reduce((n, s) => n + s.bytes.length, 0);
      await engine.executeRaw(
        "UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = $2, body_generation = 1, segmenter_version = $3, body_flags = '{\"fence_trust\":\"trusted\"}'::jsonb WHERE id = $1",
        [pRealSeg.id, totalSegBytes, SEGMENTER_VERSION],
      );
      for (const [idx, s] of segChunks.entries()) {
        await engine.executeRaw(
          "INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', $1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [s.sha256, s.bytes.length, s.lineCount, Buffer.from(s.bytes)],
        );
        await engine.executeRaw(
          "INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, protected_regions, static_proj_bytes, static_proj_lines, hash_state) VALUES ($1, $2, 1, NULL, $3, 'truth', 'default', $4, $5, $6, $7, $8, $9, $10::text::jsonb, $11::text::jsonb, $12, $13, '\\x00'::bytea)",
          [
            pRealSeg.id, 900 + idx, idx, s.sha256, s.byteStart, s.bytes.length, s.lineStart, s.lineCount,
            s.cutKind, JSON.stringify(s.entryState), JSON.stringify(s.protectedRegions), s.bytes.length, s.lineCount,
          ],
        );
      }
      const seenSegWindows: string[] = [];
      await runSegmentedBackstop({
        engine,
        page: { id: pRealSeg.id, body_storage: 'segmented' },
        model: 'gpt-4o-mini',
        observation: null,
        extract: async (windowText) => {
          seenSegWindows.push(windowText);
          return { inserted: 0 };
        },
      });
      expect(seenSegWindows.length).toBeGreaterThan(0);
      expect(seenSegWindows.join('\n')).toContain('Public segmented opening line');
      expect(seenSegWindows.join('\n')).toContain('Public segmented closing line');
      expect(seenSegWindows.join('\n')).not.toContain('SECRET_SEG_WINDOW_PRIVATE_');

      // 4. Trusted segmented page with code-fenced end marker inside reader-visible ## Facts + code-wrapped ## Facts never leaks (both fresh and stale-recompute paths).
      const codeEndInFactsDoc = [
        'Public trusted intro.',
        '',
        '## Facts',
        '',
        FACTS_FENCE_BEGIN,
        '| 1 | a | fact | 0.9 | private | high | 2026-01-01 | | note | |',
        tripleTick,
        FACTS_FENCE_END,
        tripleTick,
        '| 2 | PRIVATE_SECRET_AFTER_CODE_END | fact | 0.9 | private | high | 2026-01-01 | | note | |',
        FACTS_FENCE_END,
        '',
        tripleTick + 'markdown',
        FACTS_FENCE_BEGIN,
        '| 3 | PRIVATE_SECRET_IN_CODE_BLOCK | fact | 0.9 | private | high | 2026-01-01 | | note | |',
        FACTS_FENCE_END,
        tripleTick,
        '',
        'Public trusted outro.',
      ].join('\n');
      const codeEndSegs = segmentString(codeEndInFactsDoc, initialEntryState({ region: 'truth' }), {
        byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof',
      });
      const pCodeEndSeg = await insertPage(engine, { slug: 'privacy-seg-code-end', body: 'placeholder' });
      const codeEndTotalBytes = codeEndSegs.reduce((n, s) => n + s.bytes.length, 0);
      await engine.executeRaw(
        `UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = $2, body_generation = 1, segmenter_version = $3, body_flags = '{"fence_trust":"trusted"}'::jsonb WHERE id = $1`,
        [pCodeEndSeg.id, codeEndTotalBytes, SEGMENTER_VERSION],
      );
      for (const [idx, s] of codeEndSegs.entries()) {
        await engine.executeRaw(
          "INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', $1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [s.sha256, s.bytes.length, s.lineCount, Buffer.from(s.bytes)],
        );
        await engine.executeRaw(
          "INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, protected_regions, static_proj_bytes, static_proj_lines, hash_state) VALUES ($1, $2, 1, NULL, $3, 'truth', 'default', $4, $5, $6, $7, $8, $9, $10::text::jsonb, $11::text::jsonb, $12, $13, '\\x00'::bytea)",
          [
            pCodeEndSeg.id, 920 + idx, idx, s.sha256, s.byteStart, s.bytes.length, s.lineStart, s.lineCount,
            s.cutKind, JSON.stringify(s.entryState), JSON.stringify(s.protectedRegions), s.bytes.length, s.lineCount,
          ],
        );
      }
      for (const staleFlag of [false, true]) {
        if (staleFlag) {
          await engine.executeRaw('UPDATE pages SET segmenter_version = 0 WHERE id = $1', [pCodeEndSeg.id]);
        }
        const { body: opened, occurrences } = await readConversationOccurrences(engine, pCodeEndSeg.id);
        const extractedParts: string[] = [];
        for (const occ of occurrences) {
          extractedParts.push(await readOccurrenceExtractableText(engine, opened, occ));
        }
        const joined = extractedParts.join('\n');
        expect(joined).toContain('Public trusted intro.');
        expect(joined).toContain('Public trusted outro.');
        expect(joined).not.toContain('PRIVATE_SECRET_AFTER_CODE_END');
        expect(joined).not.toContain('PRIVATE_SECRET_IN_CODE_BLOCK');
      }

      // 5. Real multi-segment cross-occurrence ## Takes fence strips fail-closed across >=3 segments; stale page with incompatible entry_state={v:0} throws page_projection_stale instead of leaking middle segment.
      const padCell = 'x'.repeat(240);
      const bigTakeFiller = Array.from({ length: 7800 }, (_, i) => '| ' + i + ' | PRIVATE_SECRET_MIDDLE_SEGMENT_' + i + ' | take | 0.9 | private | high | 2026-01-01 | | ' + padCell + ' | |').join('\n');
      const crossDoc = [
        'Public occ1 prose.',
        '',
        '## Takes',
        TAKES_FENCE_BEGIN,
        'SECRET_CROSS_OCC_TAKE_1',
        bigTakeFiller,
        'SECRET_CROSS_OCC_TAKE_2',
        TAKES_FENCE_END,
        '',
        'Public occ3 prose.',
      ].join('\n');
      const crossSegs = segmentString(crossDoc, initialEntryState({ region: 'truth' }), {
        byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof',
      });
      expect(crossSegs.length).toBeGreaterThanOrEqual(3);
      const pCrossSeg = await insertPage(engine, { slug: 'privacy-cross-occ-seg', body: 'placeholder' });
      const crossTotalBytes = crossSegs.reduce((n, s) => n + s.bytes.length, 0);
      await engine.executeRaw(
        `UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = $2, body_generation = 1, segmenter_version = $3, body_flags = '{"fence_trust":"trusted"}'::jsonb WHERE id = $1`,
        [pCrossSeg.id, crossTotalBytes, SEGMENTER_VERSION],
      );
      for (const [idx, s] of crossSegs.entries()) {
        await engine.executeRaw(
          "INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', $1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [s.sha256, s.bytes.length, s.lineCount, Buffer.from(s.bytes)],
        );
        await engine.executeRaw(
          "INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, protected_regions, static_proj_bytes, static_proj_lines, hash_state) VALUES ($1, $2, 1, NULL, $3, 'truth', 'default', $4, $5, $6, $7, $8, $9, $10::text::jsonb, $11::text::jsonb, $12, $13, '\\x00'::bytea)",
          [
            pCrossSeg.id, 950 + idx, idx, s.sha256, s.byteStart, s.bytes.length, s.lineStart, s.lineCount,
            s.cutKind, JSON.stringify(s.entryState), JSON.stringify(s.protectedRegions), s.bytes.length, s.lineCount,
          ],
        );
      }
      const seenCrossWindows: string[] = [];
      await runSegmentedBackstop({
        engine,
        page: { id: pCrossSeg.id, body_storage: 'segmented' },
        model: 'gpt-4o-mini',
        observation: null,
        extract: async (windowText) => {
          seenCrossWindows.push(windowText);
          return { inserted: 0 };
        },
      });
      expect(seenCrossWindows.join('\n')).toContain('Public occ1 prose.');
      expect(seenCrossWindows.join('\n')).toContain('Public occ3 prose.');
      expect(seenCrossWindows.join('\n')).not.toContain('SECRET_CROSS_OCC_TAKE_1');
      expect(seenCrossWindows.join('\n')).not.toContain('PRIVATE_SECRET_MIDDLE_SEGMENT_');
      expect(seenCrossWindows.join('\n')).not.toContain('SECRET_CROSS_OCC_TAKE_2');

      // Downgrade to stale segmenter_version=0 with incompatible entry_state={v:0}: MUST throw page_projection_stale, NEVER leaking middle segment.
      await engine.executeRaw('UPDATE pages SET segmenter_version = 0 WHERE id = $1', [pCrossSeg.id]);
      await engine.executeRaw(`UPDATE page_body_manifest SET entry_state = '{"v":0}'::jsonb WHERE page_id = $1`, [pCrossSeg.id]);
      const { body: staleOpened, occurrences: staleOccs } = await readConversationOccurrences(engine, pCrossSeg.id);
      let staleErr: unknown = null;
      try {
        await readOccurrenceExtractableText(engine, staleOpened, staleOccs[1]!);
      } catch (err) {
        staleErr = err;
      }
      expect(staleErr).not.toBeNull();
      expect(String((staleErr as { code?: string; message?: string }).code ?? (staleErr as Error).message)).toContain('page_projection_stale');

      // 6. Active fact_withdrawals overlay shifts byte offsets on a non-stale segmented page: recompute MUST fire so withdrawn/private ## Facts rows, trailing ## Takes, and PEM keys never leak.
      const wClaim1 = 'Withdrawn segmented claim one about Acme Example.';
      const wClaim2 = 'Withdrawn segmented claim two about Acme Example.';
      const wdSegDoc = [
        'Public withdrawal intro prose.',
        '',
        '## Facts',
        '',
        FACTS_FENCE_BEGIN,
        '| id | claim | kind | confidence | visibility | notability | valid_from | valid_until | provenance |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        '| 1 | ' + wClaim1 + ' | fact | 0.9 | world | high | 2026-01-01 | | note |',
        '| 2 | ' + wClaim2 + ' | fact | 0.9 | world | high | 2026-01-01 | | note |',
        '| 3 | ULTRA_PRIVATE_SECRET_CLAIM_LEAKED | fact | 0.9 | private | high | 2026-01-01 | | note |',
        FACTS_FENCE_END,
        '',
        '## Takes',
        TAKES_FENCE_BEGIN,
        'TRAILING_TAKES_SECRET_AFTER_WITHDRAWAL',
        TAKES_FENCE_END,
        '',
        PEM_BLOCK,
        '',
        'Public withdrawal outro prose.',
      ].join('\n');
      const wdSegs = segmentString(wdSegDoc, initialEntryState({ region: 'truth' }), {
        byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof',
      });
      const pWdSeg = await insertPage(engine, { slug: 'privacy-seg-withdrawal-overlay', body: 'placeholder' });
      const wdTotalBytes = wdSegs.reduce((n, s) => n + s.bytes.length, 0);
      await engine.executeRaw(
        `UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = $2, body_generation = 1, segmenter_version = $3, body_flags = '{"fence_trust":"trusted"}'::jsonb WHERE id = $1`,
        [pWdSeg.id, wdTotalBytes, SEGMENTER_VERSION],
      );
      for (const [idx, s] of wdSegs.entries()) {
        await engine.executeRaw(
          "INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body) VALUES ('default', $1, $2, $3, $4) ON CONFLICT DO NOTHING",
          [s.sha256, s.bytes.length, s.lineCount, Buffer.from(s.bytes)],
        );
        await engine.executeRaw(
          "INSERT INTO page_body_manifest (page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256, byte_start, byte_len, line_start, line_count, cut_kind, entry_state, protected_regions, static_proj_bytes, static_proj_lines, hash_state) VALUES ($1, $2, 1, NULL, $3, 'truth', 'default', $4, $5, $6, $7, $8, $9, $10::text::jsonb, $11::text::jsonb, $12, $13, '\\x00'::bytea)",
          [
            pWdSeg.id, 970 + idx, idx, s.sha256, s.byteStart, s.bytes.length, s.lineStart, s.lineCount,
            s.cutKind, JSON.stringify(s.entryState), JSON.stringify(s.protectedRegions), s.bytes.length, s.lineCount,
          ],
        );
      }
      for (const claim of [wClaim1, wClaim2]) {
        await engine.executeRaw(
          `INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash)
           VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1)) ON CONFLICT DO NOTHING`,
          [claim],
        );
      }
      const { body: wdBody, occurrences: wdOccs } = await readConversationOccurrences(engine, pWdSeg.id);
      const wdDirectParts: string[] = [];
      for (const occ of wdOccs) {
        wdDirectParts.push(await readOccurrenceExtractableText(engine, wdBody, occ));
      }
      const wdDirect = wdDirectParts.join('\n');
      expect(wdDirect).toContain('Public withdrawal intro prose.');
      expect(wdDirect).toContain('Public withdrawal outro prose.');
      expect(wdDirect).not.toContain('forgotten: memory withdrawn');
      expect(wdDirect).not.toContain('ULTRA_PRIVATE_SECRET_CLAIM_LEAKED');
      expect(wdDirect).not.toContain(FACTS_FENCE_END);
      expect(wdDirect).not.toContain('TRAILING_TAKES_SECRET_AFTER_WITHDRAWAL');
      expect(wdDirect).not.toContain(KEY_BODY);

      const seenWdWindows: string[] = [];
      await runSegmentedBackstop({
        engine,
        page: { id: pWdSeg.id, body_storage: 'segmented' },
        model: 'gpt-4o-mini',
        observation: null,
        extract: async (windowText) => {
          seenWdWindows.push(windowText);
          return { inserted: 0 };
        },
      });
      const wdJoined = seenWdWindows.join('\n');
      expect(wdJoined).toContain('Public withdrawal intro prose.');
      expect(wdJoined).toContain('Public withdrawal outro prose.');
      expect(wdJoined).not.toContain('forgotten: memory withdrawn');
      expect(wdJoined).not.toContain('ULTRA_PRIVATE_SECRET_CLAIM_LEAKED');
      expect(wdJoined).not.toContain(FACTS_FENCE_END);
      expect(wdJoined).not.toContain('TRAILING_TAKES_SECRET_AFTER_WITHDRAWAL');
      expect(wdJoined).not.toContain(KEY_BODY);
    });
  });
}
