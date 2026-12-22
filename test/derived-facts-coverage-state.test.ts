/**
 * Dual-engine regression suite for the unified transactional derived-state
 * coverage state machine (derived-coverage-state.ts + derived-coverage.ts +
 * derived-coverage-queries.ts) and Slice 1a follow-ups.
 *
 * Covers all 9 state-machine/concurrency/Cut-C invariants (C1-C9), lease-less
 * revision_changed reporting, stalled failed health surfacing, soft-deleted
 * authority compaction release, rolling-upgrade 42703 watermark fallback, and
 * graduation lease-reset transforms on both PGLite and PostgreSQL 16.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import {
  advanceCoverageOnFactsFenceRewriteSql,
  advanceCoveredRevisionNoopSql,
  advanceCoveredRevisionOnNonBodyWriteSql,
  attachDerivedProviderBatchRefSql,
  claimDerivedCoverageLeaseSql,
  clearStaleFactsAuthorityOnSkipSql,
  discoverDueDerivedPagesSql,
  markDerivedDispatchedSql,
  markDerivedPendingSql,
  probeCutCFactsReceiptsSql,
  readDerivedCoverageRowSql,
  readDurableFactsOfferStateSql,
  readFactsCoverageHealthSql,
  recordDerivedCoverageOutcomeSql,
  renewDerivedCoverageLeaseSql,
  resetHeldDerivedCoverageForRetrySql,
} from '../src/core/engine-sql/derived-coverage.ts';
import { hasUncoveredDerivedAuthoritySql } from '../src/core/engine-sql/derived-authority-guard.ts';
import { listCompactableReceipts } from '../src/core/engine-sql/persistence-housekeeping.ts';
import { commitExtractionPlan, planExtraction, setExtractionReceipt } from '../src/core/extraction-watermark.ts';
import { GRADUATION_INVENTORY } from '../src/core/persistence/graduation-inventory.ts';
import {
  computeExtractableContentHash,
  computeExtractableWatermarkSha256,
  FACTS_DURABLE_SINCE_KEY,
  markUnmanagedInProcessFactsPending,
  stripManagedFencesForExtraction,
  stripProtectedFencesForLlmExtraction,
} from '../src/core/facts/durable-coverage.ts';
import { retryDeadFactsAbsorb } from '../src/core/facts/dead-absorb-retry.ts';
import { replaceOrInsertFactsFence, renderFactsTable } from '../src/core/facts-fence.ts';
import { replaceOrInsertLinksFence, renderLinksFence, LINKS_FENCE_BEGIN, LINKS_FENCE_END } from '../src/core/links-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { bookkeepingStatements } from '../src/shadow/write-capture.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { withEnv } from './helpers/with-env.ts';
import { MinionQueue, retryMinionJobWithGuard } from '../src/core/minions/queue.ts';
import { recoverStrandedFactsAbsorb } from '../src/core/facts/stranded-recovery.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { prepareFactsBackstop } from '../src/core/persistence/effect-facts.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';

async function seedPage(
  engine: BrainEngine,
  opts: { slug: string; body?: string; sourceId?: string },
): Promise<{ id: number; slug: string; sourceId: string; revision: string; body: string; hash: string }> {
  const sourceId = opts.sourceId ?? 'default';
  const body = opts.body ?? `Notes for ${opts.slug}: Alice Example launched Acme Example.`;
  const revision = randomUUID();
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2) ON CONFLICT (id) DO NOTHING`,
    [sourceId, `/tmp/test-src-${sourceId}`],
  );
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, body_storage, knowledge_revision)
     VALUES ($1, $2, 'note', $2, $3, 'inline', $4::uuid)
     RETURNING id`,
    [sourceId, opts.slug, body, revision],
  );
  return { id: Number(row!.id), slug: opts.slug, sourceId, revision, body, hash: computeExtractableContentHash(body) };
}

async function bumpPageRevision(
  engine: BrainEngine,
  pageId: number,
  newBody?: string,
): Promise<{ revision: string; hash?: string }> {
  const revision = randomUUID();
  if (newBody !== undefined) {
    await engine.executeRaw(
      `UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid, updated_at = now() WHERE id = $1`,
      [pageId, newBody, revision],
    );
    return { revision, hash: computeExtractableContentHash(newBody) };
  }
  await engine.executeRaw(
    `UPDATE pages SET knowledge_revision = $2::uuid, updated_at = now() WHERE id = $1`,
    [pageId, revision],
  );
  return { revision };
}

for (const backend of testBackends()) {
  describe(`derived-facts coverage state machine (${backend})`, () => {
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
      await engine.executeRaw('DELETE FROM model_batch_attempts');
      await engine.executeRaw('DELETE FROM model_batch_items');
      await engine.executeRaw('DELETE FROM model_batches');
      await engine.executeRaw('DELETE FROM page_extraction_state');
      await engine.executeRaw('DELETE FROM minion_jobs');
      await engine.executeRaw('DELETE FROM persistence_effects');
      await engine.executeRaw('DELETE FROM persistence_requests');
      await engine.executeRaw('DELETE FROM pages');
    });

    test('C1: markDerivedPendingSql pipelineVersion bump resets held/remote-batch cleanly without tearing, and older worker never downgrades', async () => {
      const pBatch = await seedPage(engine, { slug: 'c1-batch' });
      const claimB = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pBatch.id, readRevision: pBatch.revision, policyHash: 'pol1', owner: 'w1', pipelineVersion: 1,
      });
      expect(claimB.claimed).toBe(true);
      if (!claimB.claimed) throw new Error('expected claim');
      await attachDerivedProviderBatchRefSql(engine, pBatch.id, claimB.attemptId, 'batch-1');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pBatch.id, readRevision: pBatch.revision, attemptId: claimB.attemptId,
        outcome: 'deferred', errorCode: 'remote_batch_in_progress', retryDelayMs: 60_000, preserveDispatchedAt: true,
      });

      const pHeld = await seedPage(engine, { slug: 'c1-held' });
      const claimH = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pHeld.id, readRevision: pHeld.revision, policyHash: 'pol1', owner: 'w1', pipelineVersion: 1,
      });
      if (!claimH.claimed) throw new Error('expected claim');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pHeld.id, readRevision: pHeld.revision, attemptId: claimH.attemptId,
        outcome: 'budget_exhausted', errorCode: 'write_refused', budgetDelta: 1,
      });

      // Upgrade pipelineVersion 1 -> 2 cleanly transitions both to pending with cleared batch/error/retry.
      const upB = await markDerivedPendingSql(engine, {
        pageId: pBatch.id, revision: pBatch.revision, policyHash: 'pol1', pipelineVersion: 2,
      });
      expect(upB).toEqual({ noopAdvanced: false, held: false });
      const rowB = await readDerivedCoverageRowSql(engine, pBatch.id);
      expect(rowB!.pipeline_version).toBe(2);
      expect(rowB!.outcome).toBe('pending');
      expect(rowB!.next_retry_at).toBeNull();
      expect(rowB!.provider_batch_ref).toBeNull();
      expect(rowB!.dispatched_at).toBeNull();

      const upH = await markDerivedPendingSql(engine, {
        pageId: pHeld.id, revision: pHeld.revision, policyHash: 'pol1', pipelineVersion: 2,
      });
      expect(upH).toEqual({ noopAdvanced: false, held: false });
      const rowH = await readDerivedCoverageRowSql(engine, pHeld.id);
      expect(rowH!.pipeline_version).toBe(2);
      expect(rowH!.outcome).toBe('pending');
      expect(rowH!.failure_budget_spent).toBe(0);
      expect(rowH!.last_error_code).toBeNull();

      // Older rolling-deploy worker (pipelineVersion=1) cannot downgrade or wipe pipelineVersion=2 row.
      await markDerivedPendingSql(engine, {
        pageId: pHeld.id, revision: pHeld.revision, policyHash: 'old-pol', pipelineVersion: 1,
      });
      const afterOld = await readDerivedCoverageRowSql(engine, pHeld.id);
      expect(afterOld!.pipeline_version).toBe(2);
      expect(afterOld!.policy_hash).toBe('pol1');
    });

    test('C2: claimLease triggers Cut C reconciliation on failed/pending rows with preserved dispatched_at and markPending preserves them', async () => {
      const page = await seedPage(engine, { slug: 'c2-failed-dispatched' });
      const claim1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: page.revision, policyHash: 'pol1', owner: 'w1', idempotencyKey: 'idem-1',
      });
      if (!claim1.claimed) throw new Error('expected claim1');
      expect(await markDerivedDispatchedSql(engine, page.id, claim1.attemptId)).toBe(true);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: page.revision, attemptId: claim1.attemptId,
        outcome: 'failed', errorCode: 'transient_post_dispatch', budgetDelta: 1, preserveDispatchedAt: true,
      });

      // Same-scope markDerivedPendingSql must preserve dispatched_at + idempotency key on the failed row.
      await markDerivedPendingSql(engine, { pageId: page.id, revision: page.revision, policyHash: 'pol1' });
      const afterMark = await readDerivedCoverageRowSql(engine, page.id);
      expect(afterMark!.dispatched_at).not.toBeNull();
      expect(afterMark!.in_flight_idempotency_key).toBe('idem-1');

      // Next claim must detect preserved dispatched_at and enter uncertain_reconciling with expiredAfterDispatch.
      const claim2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: page.revision, policyHash: 'pol1', owner: 'w2',
      });
      expect(claim2.claimed).toBe(true);
      if (!claim2.claimed) throw new Error('expected claim2');
      expect(claim2.expiredAfterDispatch).not.toBeNull();
      expect(claim2.expiredAfterDispatch!.previousIdempotencyKey).toBe('idem-1');
      expect(claim2.row.outcome).toBe('uncertain_reconciling');
      expect(claim2.row.dispatched_at).not.toBeNull();
    });

    test('C3: stale readRevision in claimDerivedCoverageLeaseSql returns revision_changed without wiping newer held/covered/batch state', async () => {
      const page = await seedPage(engine, { slug: 'c3-stale-claim' });
      const rev1 = page.revision;
      const { revision: rev2 } = await bumpPageRevision(engine, page.id, 'Updated body for rev2.');

      const claimR2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: rev2, policyHash: 'pol1', owner: 'w-r2',
      });
      if (!claimR2.claimed) throw new Error('expected claimR2');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: rev2, attemptId: claimR2.attemptId,
        outcome: 'budget_exhausted', errorCode: 'provider_error', budgetDelta: 5,
      });

      // Stale worker holding rev1 attempts to claim -> must refuse with revision_changed and preserve R2 hold.
      const staleClaim = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: rev1, policyHash: 'pol1', owner: 'w-stale-r1',
      });
      expect(staleClaim).toEqual({ claimed: false, reason: 'revision_changed', row: null });

      const row = await readDerivedCoverageRowSql(engine, page.id);
      expect(row!.outcome).toBe('budget_exhausted');
      expect(row!.last_attempted_revision).toBe(rev2);
      expect(row!.failure_budget_spent).toBe(5);
    });

    test('C4: probeCutCFactsReceiptsSql requires per-page applied item proof and never trusts batch-level collected/deleted', async () => {
      const page = await seedPage(engine, { slug: 'c4-batch-page' });
      const batchId = `batch-${randomUUID()}`;
      await engine.executeRaw(
        `INSERT INTO model_batches (id, provider_batch_id, phase, source_id, model, scope_fingerprint, state, request_count, manifest_hash)
         VALUES ($1, $2, 'extract_atoms', $3, 'claude-test', 'fp1', 'collected', 2, 'mh1')`,
        [batchId, `prov-${batchId}`, page.sourceId],
      );

      // 1. Batch collected with NO item for this page -> NOT landed, terminalFailure=true.
      const probeMissing = await probeCutCFactsReceiptsSql(engine, {
        pageId: page.id, sourceId: page.sourceId, slug: page.slug,
        readRevision: page.revision, dispatchedAt: new Date(Date.now() - 5_000).toISOString(),
        providerBatchRef: batchId,
      });
      expect(probeMissing.landed).toBe(false);
      expect(probeMissing.inProgress).toBe(false);
      expect(probeMissing.terminalFailure).toBe(true);

      // 2. Batch collected but THIS page's item expired -> NOT landed, terminalFailure=true.
      const [itemRow] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO model_batch_items (phase, source_id, origin_kind, origin_key, request_hash, state)
         VALUES ('extract_atoms', $1, 'page', $2, 'rh-1', 'expired') RETURNING id`,
        [page.sourceId, page.slug],
      );
      await engine.executeRaw(
        `INSERT INTO model_batch_attempts (batch_id, custom_id, item_id, request_hash, outcome)
         VALUES ($1, 'cid-1', $2, 'rh-1', 'expired')`,
        [batchId, Number(itemRow!.id)],
      );
      const probeExpired = await probeCutCFactsReceiptsSql(engine, {
        pageId: page.id, sourceId: page.sourceId, slug: page.slug,
        readRevision: page.revision, dispatchedAt: new Date(Date.now() - 5_000).toISOString(),
        providerBatchRef: batchId,
      });
      expect(probeExpired.landed).toBe(false);
      expect(probeExpired.terminalFailure).toBe(true);

      // 3. Item succeeded (answer downloaded, not yet applied) -> inProgress=true, landed=false.
      await engine.executeRaw(`UPDATE model_batch_items SET state = 'succeeded' WHERE id = $1`, [Number(itemRow!.id)]);
      const probePendingApply = await probeCutCFactsReceiptsSql(engine, {
        pageId: page.id, sourceId: page.sourceId, slug: page.slug,
        readRevision: page.revision, dispatchedAt: new Date(Date.now() - 5_000).toISOString(),
        providerBatchRef: batchId,
      });
      expect(probePendingApply.landed).toBe(false);
      expect(probePendingApply.inProgress).toBe(true);

      // 4. Item applied with applied_at + publication_ref -> landed=true!
      await engine.executeRaw(
        `UPDATE model_batch_items SET state = 'applied', applied_at = now(), publication_ref = 'pub-1' WHERE id = $1`,
        [Number(itemRow!.id)],
      );
      const probeApplied = await probeCutCFactsReceiptsSql(engine, {
        pageId: page.id, sourceId: page.sourceId, slug: page.slug,
        readRevision: page.revision, dispatchedAt: new Date(Date.now() - 5_000).toISOString(),
        providerBatchRef: batchId,
      });
      expect(probeApplied.landed).toBe(true);
      expect(probeApplied.source).toBe('remote_batch_item');
    });

    test('C5: recordDerivedCoverageOutcomeSql deferred honors clearProviderBatchRef', async () => {
      const page = await seedPage(engine, { slug: 'c5-clear-batch' });
      const claim = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: page.revision, policyHash: 'pol1', owner: 'w1',
      });
      if (!claim.claimed) throw new Error('expected claim');
      await attachDerivedProviderBatchRefSql(engine, page.id, claim.attemptId, 'batch-clear-me');
      const rec = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: page.revision, attemptId: claim.attemptId,
        outcome: 'deferred', errorCode: 'batch_cancelled', retryDelayMs: 5_000, clearProviderBatchRef: true,
      });
      expect(rec.applied).toBe(true);
      const row = await readDerivedCoverageRowSql(engine, page.id);
      expect(row!.outcome).toBe('deferred');
      expect(row!.provider_batch_ref).toBeNull();
    });

    test('C6: advanceCoveredRevisionNoopSql refuses skipped_policy, pipeline downgrade, and policy_hash mismatch', async () => {
      const page = await seedPage(engine, { slug: 'c6-noop' });
      await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: page.id, revision: page.revision, reason: 'slug_bound_client', pipelineVersion: 2,
      });
      const { revision: rev2 } = await bumpPageRevision(engine, page.id);
      // Must NOT clobber skipped_policy or its last_error_code.
      expect(await advanceCoveredRevisionNoopSql(engine, {
        pageId: page.id, readRevision: rev2, extractableHash: page.hash, forceBodyUnchanged: true, pipelineVersion: 1,
      })).toBe(false);
      const skipRow = await readDerivedCoverageRowSql(engine, page.id);
      expect(skipRow!.outcome).toBe('skipped_policy');
      expect(skipRow!.last_error_code).toBe('slug_bound_client');
      expect(skipRow!.pipeline_version).toBe(2);

      // Now seed a covered_populated row at pipelineVersion=2, policyHash='pol-A'.
      const p2 = await seedPage(engine, { slug: 'c6-covered' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p2.id, readRevision: p2.revision, outcome: 'covered_populated',
        extractableHash: p2.hash, policyHash: 'pol-A', pipelineVersion: 2,
      });
      const { revision: p2Rev2 } = await bumpPageRevision(engine, p2.id);
      // Pipeline downgrade refused:
      expect(await advanceCoveredRevisionNoopSql(engine, {
        pageId: p2.id, readRevision: p2Rev2, extractableHash: p2.hash, policyHash: 'pol-A', pipelineVersion: 1,
      })).toBe(false);
      // Policy mismatch refused:
      expect(await advanceCoveredRevisionNoopSql(engine, {
        pageId: p2.id, readRevision: p2Rev2, extractableHash: p2.hash, policyHash: 'pol-B', pipelineVersion: 2,
      })).toBe(false);
      // Matching version + policy + hash advances cleanly:
      expect(await advanceCoveredRevisionNoopSql(engine, {
        pageId: p2.id, readRevision: p2Rev2, extractableHash: p2.hash, policyHash: 'pol-A', pipelineVersion: 2,
      })).toBe(true);
      const covRow = await readDerivedCoverageRowSql(engine, p2.id);
      expect(covRow!.covered_revision).toBe(p2Rev2);
      expect(covRow!.pipeline_version).toBe(2);
    });

    test('C7: clearStaleFactsAuthorityOnSkip clears lease, expired lease on skipped_policy stays covered, and offerState ignores expired leases', async () => {
      const page = await seedPage(engine, { slug: 'c7-skip-lease' });
      const claim = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: page.revision, policyHash: 'pol1', owner: 'w1',
      });
      if (!claim.claimed) throw new Error('expected claim');
      const { revision: rev2 } = await bumpPageRevision(engine, page.id, 'Confined edit body');
      await clearStaleFactsAuthorityOnSkipSql(engine, { pageId: page.id, revision: rev2, reason: 'slug_bound_client' });

      const afterSkip = await readDerivedCoverageRowSql(engine, page.id);
      expect(afterSkip!.outcome).toBe('skipped_policy');
      expect(afterSkip!.in_flight_attempt_id).toBeNull();

      // Even if a pre-dispatch expired lease existed on a skipped_policy row, claim/offerState preserve skipped_policy.
      const fakeAttempt = randomUUID();
      await engine.executeRaw(
        `UPDATE page_extraction_state SET in_flight_attempt_id = $2::uuid, in_flight_lease_expires_at = now() - interval '10 seconds' WHERE page_id = $1`,
        [page.id, fakeAttempt],
      );
      const offer = await readDurableFactsOfferStateSql(engine, page.id, page.hash);
      expect(offer.pending).toBe(false);

      const claim2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: rev2, policyHash: 'pol1', owner: 'w2',
      });
      expect(claim2).toMatchObject({ claimed: false, reason: 'already_covered' });
      const afterClaim = await readDerivedCoverageRowSql(engine, page.id);
      expect(afterClaim!.outcome).toBe('skipped_policy');
    });

    test('C8: recordDerivedCoverageOutcomeSql terminal branch never coalesces prior revision hashes onto a new revision', async () => {
      const page = await seedPage(engine, { slug: 'c8-no-coalesce' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: page.revision, outcome: 'covered_populated',
        extractableHash: page.hash, lineageHash: 'lin-r1', policyHash: 'pol1',
      });
      const { revision: rev2 } = await bumpPageRevision(engine, page.id, 'Segmented or null-hash rev2');
      const rec = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: rev2, outcome: 'covered_populated',
        extractableHash: null, lineageHash: null, policyHash: 'pol1',
      });
      expect(rec.applied).toBe(true);
      const row = await readDerivedCoverageRowSql(engine, page.id);
      expect(row!.covered_revision).toBe(rev2);
      expect(row!.covered_extractable_hash).toBeNull();
      expect(row!.lineage_hash).toBeNull();
    });

    test('C9: advanceCoveredRevisionOnNonBodyWriteSql refuses when write_policy and covered_extractable_hash are both NULL', async () => {
      const page = await seedPage(engine, { slug: 'c9-fail-closed', body: 'Broken body rev1' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: page.id, readRevision: page.revision, outcome: 'budget_exhausted',
        errorCode: 'provider_error', budgetDelta: 5,
      });
      const { revision: rev2, hash: h2 } = await bumpPageRevision(engine, page.id, 'Fixed body rev2');
      // Must NOT blindly advance last_attempted_revision to rev2.
      const advanced = await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: page.id, readRevision: rev2, extractableHash: h2!,
      });
      expect(advanced).toBe(false);
      const row = await readDerivedCoverageRowSql(engine, page.id);
      expect(row!.last_attempted_revision).toBe(page.revision);
      // Subsequent claim on rev2 succeeds (unblocked!).
      const claim2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: page.id, readRevision: rev2, extractableHash: h2!, owner: 'w2',
      });
      expect(claim2.claimed).toBe(true);
    });

    test('lease-less revision_changed, noopAdvanced=true, resetHeld guards, keepLeaseOnRevisionChange, and failed_stalled health', async () => {
      const p1 = await seedPage(engine, { slug: 'bonus-leaseless' });
      const staleRev = p1.revision;
      await bumpPageRevision(engine, p1.id, 'Moved to rev2');
      const res = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p1.id, readRevision: staleRev, outcome: 'deferred', errorCode: 'test',
      });
      expect(res).toEqual({ applied: false, outcome: 'deferred', reason: 'revision_changed' });

      // markDerivedPendingSql noopAdvanced=true on unchanged extractable hash:
      const p2 = await seedPage(engine, { slug: 'bonus-noop-adv' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p2.id, readRevision: p2.revision, outcome: 'covered_populated',
        extractableHash: p2.hash, policyHash: 'pol1',
      });
      const { revision: p2Rev2 } = await bumpPageRevision(engine, p2.id);
      const marked = await markDerivedPendingSql(engine, {
        pageId: p2.id, revision: p2Rev2, extractableHash: p2.hash, policyHash: 'pol1',
      });
      expect(marked).toEqual({ noopAdvanced: true, held: false });
      expect((await readDerivedCoverageRowSql(engine, p2.id))!.covered_revision).toBe(p2Rev2);

      // resetHeldDerivedCoverageForRetrySql preserves unrecoverable under transient_budget_only & honors jobId owner:
      const p3 = await seedPage(engine, { slug: 'bonus-reset-held' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p3.id, readRevision: p3.revision, outcome: 'budget_exhausted', errorCode: 'unrecoverable', budgetDelta: 1,
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: p3.id, mode: 'transient_budget_only' })).toBe(0);
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: p3.id, mode: 'all' })).toBe(1);

      // keepLeaseOnRevisionChange preserves caller attemptId:
      const p4 = await seedPage(engine, { slug: 'bonus-keep-lease' });
      const c4 = await claimDerivedCoverageLeaseSql(engine, { pageId: p4.id, readRevision: p4.revision, owner: 'w4' });
      if (!c4.claimed) throw new Error('expected c4');
      await bumpPageRevision(engine, p4.id);
      const r4 = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p4.id, readRevision: p4.revision, attemptId: c4.attemptId,
        outcome: 'covered_populated', keepLeaseOnRevisionChange: true,
      });
      expect(r4).toEqual({ applied: false, outcome: 'covered_populated', reason: 'revision_changed' });
      expect((await readDerivedCoverageRowSql(engine, p4.id))!.in_flight_attempt_id).toBe(c4.attemptId);

      // readFactsCoverageHealthSql surfaces stalled failed rows:
      const p5 = await seedPage(engine, { slug: 'bonus-failed-stalled' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p5.id, readRevision: p5.revision, outcome: 'failed', errorCode: 'provider_500', budgetDelta: 1,
      });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET first_pending_at = now() - interval '3 hours' WHERE page_id = $1`,
        [p5.id],
      );
      const health = await readFactsCoverageHealthSql(engine, [p5.sourceId], 3_600_000);
      expect(health.length).toBe(1);
      expect(health[0]!.failed_stalled).toBe(1);
    });

    test('Slice 1a follow-ups: soft-deleted page releases authority compaction guard, graduation resets leases, and watermark 42703 fallback works', async () => {
      const page = await seedPage(engine, { slug: 's1a-soft-deleted' });
      const reqId = randomUUID();
      const [srcRow] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id = $1`, [page.sourceId]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, intent_bytes, terminal_reservation, completed_at)
         VALUES ($1::uuid, $1::uuid, 'local_cli', 'owner', $2, $3::uuid, $4, 'put_page', 'committed', 'd1', '{}'::jsonb, '{"remote":false}'::jsonb, 0, 4096, now() - interval '60 days')`,
        [reqId, page.sourceId, srcRow!.incarnation, page.slug],
      );
      await markDerivedPendingSql(engine, {
        pageId: page.id, revision: page.revision, policyHash: 'pol1', authorityRequestId: reqId,
      });
      expect(await hasUncoveredDerivedAuthoritySql(engine, reqId)).toBe(true);

      // Soft-deleting the page releases compaction guard so receipts are never pinned forever.
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [page.id]);
      expect(await hasUncoveredDerivedAuthoritySql(engine, reqId)).toBe(false);
      const compactable = await listCompactableReceipts<{ id: string }>(engine as never, 30);
      expect(compactable.some((r) => r.id === reqId)).toBe(true);

      // Graduation inventory resets process-owned lease columns while preserving Cut C keys.
      const pesEntry = GRADUATION_INVENTORY.entries.find((e) => e.relation === 'page_extraction_state');
      expect(pesEntry?.class).toBe('carry');
      const resetCols = (pesEntry?.transforms ?? []).map((t) => t.column).sort();
      expect(resetCols).toEqual(['in_flight_attempt_id', 'in_flight_lease_expires_at', 'in_flight_owner']);

      // Rolling-upgrade 42703 fallback on missing watermark_updated_at column.
      const calls: string[] = [];
      const fakeEngine = {
        executeRaw: async (sql: string) => {
          calls.push(sql);
          if (sql.includes('watermark_updated_at')) {
            const err = new Error('column "watermark_updated_at" of relation "page_extraction_state" does not exist') as Error & { code?: string };
            err.code = '42703';
            throw err;
          }
          return [];
        },
      } as unknown as BrainEngine;
      const plan = planExtraction('Short test body', null, { cap: 8_000, pipeline: 'facts_backstop', emptyTail: 'skip' });
      await commitExtractionPlan(fakeEngine, 1, plan, { strict: true });
      await setExtractionReceipt(fakeEngine, 1, 'facts_backstop', null);
      expect(calls.length).toBe(4);
      expect(calls[1]!.includes('watermark_updated_at')).toBe(false);
      expect(calls[3]!.includes('watermark_updated_at')).toBe(false);
    });

    test('resetHeldDerivedCoverageForRetrySql full 12-cell state matrix + foreign live-lease protection', async () => {
      // 1. budget_exhausted_transient x all & transient_budget_only
      for (const mode of ['all', 'transient_budget_only'] as const) {
        const p = await seedPage(engine, { slug: `sm-bet-${mode}` });
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: p.id, readRevision: p.revision, outcome: 'budget_exhausted', errorCode: 'provider_500', budgetDelta: 5,
        });
        expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: p.id, mode })).toBe(1);
        const row = await readDerivedCoverageRowSql(engine, p.id);
        expect(row!.outcome).toBe('pending');
        expect(row!.failure_budget_spent).toBe(0);
        expect(row!.consecutive_failures).toBe(0);
        expect(row!.last_error_code).toBeNull();
        expect(row!.next_retry_at).toBeNull();
      }

      // 2. budget_exhausted_refused (write_refused & unrecoverable) x all & transient_budget_only
      for (const code of ['write_refused', 'unrecoverable'] as const) {
        const pTbo = await seedPage(engine, { slug: `sm-ber-tbo-${code}` });
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: pTbo.id, readRevision: pTbo.revision, outcome: 'budget_exhausted', errorCode: code, budgetDelta: 1,
        });
        expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pTbo.id, mode: 'transient_budget_only' })).toBe(0);
        const rowTbo = await readDerivedCoverageRowSql(engine, pTbo.id);
        expect(rowTbo!.outcome).toBe('budget_exhausted');
        expect(rowTbo!.last_error_code).toBe(code);
        expect(rowTbo!.failure_budget_spent).toBe(1);

        const pAll = await seedPage(engine, { slug: `sm-ber-all-${code}` });
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: pAll.id, readRevision: pAll.revision, outcome: 'budget_exhausted', errorCode: code, budgetDelta: 1,
        });
        expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pAll.id, mode: 'all' })).toBe(1);
        const rowAll = await readDerivedCoverageRowSql(engine, pAll.id);
        expect(rowAll!.outcome).toBe('pending');
        expect(rowAll!.failure_budget_spent).toBe(0);
        expect(rowAll!.last_error_code).toBeNull();
      }

      // 2b. budget_exhausted_post_dispatch x all & transient_budget_only (Cut C protection on automated retry)
      for (const mode of ['all', 'transient_budget_only'] as const) {
        const p = await seedPage(engine, { slug: `sm-bepd-${mode}` });
        const c = await claimDerivedCoverageLeaseSql(engine, { pageId: p.id, readRevision: p.revision, owner: 'job:1' });
        if (!c.claimed) throw new Error('expected claim');
        await markDerivedDispatchedSql(engine, p.id, c.attemptId);
        await attachDerivedProviderBatchRefSql(engine, p.id, c.attemptId, 'batch-post-dispatch');
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: p.id, readRevision: p.revision, attemptId: c.attemptId,
          outcome: 'budget_exhausted', errorCode: 'aborted_post_dispatch', budgetDelta: 5, preserveDispatchedAt: true,
        });
        const count = await resetHeldDerivedCoverageForRetrySql(engine, { pageId: p.id, mode });
        const row = await readDerivedCoverageRowSql(engine, p.id);
        if (mode === 'all') {
          expect(count).toBe(1);
          expect(row!.outcome).toBe('pending');
          expect(row!.failure_budget_spent).toBe(0);
          expect(row!.dispatched_at).toBeNull();
          expect(row!.provider_batch_ref).toBeNull();
          expect(row!.in_flight_idempotency_key).toBeNull();
        } else {
          expect(count).toBe(0);
          expect(row!.outcome).toBe('budget_exhausted');
          expect(row!.dispatched_at).not.toBeNull();
          expect(row!.provider_batch_ref).toBe('batch-post-dispatch');
        }
      }

      // 3. ambiguous_held x all & transient_budget_only
      for (const mode of ['all', 'transient_budget_only'] as const) {
        const p = await seedPage(engine, { slug: `sm-amb-${mode}` });
        const c = await claimDerivedCoverageLeaseSql(engine, { pageId: p.id, readRevision: p.revision, owner: 'job:1' });
        if (!c.claimed) throw new Error('expected claim');
        await markDerivedDispatchedSql(engine, p.id, c.attemptId);
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: p.id, readRevision: p.revision, attemptId: c.attemptId,
          outcome: 'ambiguous_held', errorCode: 'post_dispatch_unknown', budgetDelta: 1, preserveDispatchedAt: true,
        });
        const count = await resetHeldDerivedCoverageForRetrySql(engine, { pageId: p.id, mode });
        const row = await readDerivedCoverageRowSql(engine, p.id);
        if (mode === 'all') {
          expect(count).toBe(1);
          expect(row!.outcome).toBe('pending');
          expect(row!.dispatched_at).toBeNull();
          expect(row!.provider_batch_ref).toBeNull();
          expect(row!.in_flight_idempotency_key).toBeNull();
        } else {
          expect(count).toBe(0);
          expect(row!.outcome).toBe('ambiguous_held');
          expect(row!.dispatched_at).not.toBeNull();
          expect(row!.last_error_code).toBe('post_dispatch_unknown');
        }
      }

      // 4. failed x all & transient_budget_only
      for (const mode of ['all', 'transient_budget_only'] as const) {
        const p = await seedPage(engine, { slug: `sm-fail-${mode}` });
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: p.id, readRevision: p.revision, outcome: 'failed', errorCode: 'provider_500', budgetDelta: 2, retryDelayMs: 60_000,
        });
        const count = await resetHeldDerivedCoverageForRetrySql(engine, { pageId: p.id, mode });
        const row = await readDerivedCoverageRowSql(engine, p.id);
        if (mode === 'all') {
          expect(count).toBe(1);
          expect(row!.outcome).toBe('pending');
          expect(row!.failure_budget_spent).toBe(0);
          expect(row!.next_retry_at).toBeNull();
        } else {
          expect(count).toBe(0);
          expect(row!.outcome).toBe('failed');
          expect(row!.failure_budget_spent).toBe(2);
          expect(row!.next_retry_at).not.toBeNull();
        }
      }

      // 5. uncertain_reconciling x all (unleased/same-owner vs foreign live lease) & transient_budget_only
      const pUrAll = await seedPage(engine, { slug: 'sm-ur-all' });
      const cUrAll = await claimDerivedCoverageLeaseSql(engine, { pageId: pUrAll.id, readRevision: pUrAll.revision, owner: 'job:1' });
      if (!cUrAll.claimed) throw new Error('expected claim');
      await markDerivedDispatchedSql(engine, pUrAll.id, cUrAll.attemptId);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pUrAll.id, readRevision: pUrAll.revision, attemptId: cUrAll.attemptId,
        outcome: 'uncertain_reconciling', errorCode: 'coverage_commit_error', preserveDispatchedAt: true,
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pUrAll.id, mode: 'all', jobId: 1 })).toBe(0);
      const rowUrAll = await readDerivedCoverageRowSql(engine, pUrAll.id);
      expect(rowUrAll!.outcome).toBe('uncertain_reconciling');
      expect(rowUrAll!.dispatched_at).not.toBeNull();

      const pUrForeign = await seedPage(engine, { slug: 'sm-ur-foreign' });
      const cUrForeign = await claimDerivedCoverageLeaseSql(engine, { pageId: pUrForeign.id, readRevision: pUrForeign.revision, owner: 'job:10' });
      if (!cUrForeign.claimed) throw new Error('expected claim');
      await attachDerivedProviderBatchRefSql(engine, pUrForeign.id, cUrForeign.attemptId, 'batch-live');
      await engine.executeRaw(`UPDATE page_extraction_state SET outcome = 'uncertain_reconciling' WHERE page_id = $1`, [pUrForeign.id]);
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pUrForeign.id, mode: 'all', jobId: 99 })).toBe(0);
      const rowUrForeign = await readDerivedCoverageRowSql(engine, pUrForeign.id);
      expect(rowUrForeign!.outcome).toBe('uncertain_reconciling');
      expect(rowUrForeign!.dispatched_at).not.toBeNull();
      expect(rowUrForeign!.provider_batch_ref).toBe('batch-live');
      expect(rowUrForeign!.in_flight_attempt_id).toBe(cUrForeign.attemptId);

      const pUrTbo = await seedPage(engine, { slug: 'sm-ur-tbo' });
      const cUrTbo = await claimDerivedCoverageLeaseSql(engine, { pageId: pUrTbo.id, readRevision: pUrTbo.revision, owner: 'job:2' });
      if (!cUrTbo.claimed) throw new Error('expected claim');
      await attachDerivedProviderBatchRefSql(engine, pUrTbo.id, cUrTbo.attemptId, 'batch-ur');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pUrTbo.id, readRevision: pUrTbo.revision, attemptId: cUrTbo.attemptId,
        outcome: 'uncertain_reconciling', errorCode: 'coverage_commit_error', preserveDispatchedAt: true,
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pUrTbo.id, mode: 'transient_budget_only' })).toBe(0);
      const rowUrTbo = await readDerivedCoverageRowSql(engine, pUrTbo.id);
      expect(rowUrTbo!.outcome).toBe('uncertain_reconciling');
      expect(rowUrTbo!.provider_batch_ref).toBe('batch-ur');
    });

    test('security, Cut C completed_job guards, cutoff fail-closed, cross-source starvation, and retry savepoint isolation', async () => {
      // 1. Security: empty sourceIds [] fails closed (never leaks other sources).
      const secretPage = await seedPage(engine, { slug: 'secret-page', sourceId: 'private-src' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: secretPage.id, readRevision: secretPage.revision, outcome: 'ambiguous_held', errorCode: 'post_dispatch_unknown',
      });
      expect(await readFactsCoverageHealthSql(engine, [])).toEqual([]);
      const scoped = await readFactsCoverageHealthSql(engine, ['private-src']);
      expect(scoped.length).toBe(1);

      // 2. Cut C completed_job ignores skipped_reason, refused, fence_refused, segmented_stop, and pre-dispatch jobs.
      const cutCPage = await seedPage(engine, { slug: 'cutc-guard-page' });
      const dispatchIso = new Date().toISOString();
      const badResults = [
        { mode: 'inline', inserted: 0, skipped_reason: 'parse_error' },
        { mode: 'inline', inserted: 0, refused: [{ reason: 'scope' }] },
        { mode: 'inline', inserted: 0, fence_refused: 1 },
        { mode: 'inline', inserted: 0, segmented_stop: 'interrupted' },
      ];
      for (const bad of badResults) {
        await engine.executeRaw(
          `INSERT INTO minion_jobs (name, queue, status, data, result, finished_at, submission_authority)
           VALUES ('facts-absorb', 'default', 'completed', $1::text::jsonb, $2::text::jsonb, now() + interval '5 seconds', '{"kind":"local_cli"}'::jsonb)`,
          [JSON.stringify({ page_id: cutCPage.id, revision: cutCPage.revision }), JSON.stringify(bad)],
        );
      }
      // Also a clean job finished BEFORE dispatchedAt.
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, status, data, result, finished_at, submission_authority)
         VALUES ('facts-absorb', 'default', 'completed', $1::text::jsonb, $2::text::jsonb, now() - interval '30 seconds', '{"kind":"local_cli"}'::jsonb)`,
        [JSON.stringify({ page_id: cutCPage.id, revision: cutCPage.revision }), JSON.stringify({ mode: 'inline', inserted: 1 })],
      );
      const badProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: cutCPage.id, sourceId: cutCPage.sourceId, slug: cutCPage.slug,
        readRevision: cutCPage.revision, dispatchedAt: dispatchIso,
      });
      expect(badProbe.landed).toBe(false);

      // Clean post-dispatch completed job with empty refused and zero fence_refused lands cleanly.
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, status, data, result, finished_at, submission_authority)
         VALUES ('facts-absorb', 'default', 'completed', $1::text::jsonb, $2::text::jsonb, now() + interval '5 seconds', '{"kind":"local_cli"}'::jsonb)`,
        [JSON.stringify({ page_id: cutCPage.id, revision: cutCPage.revision }), JSON.stringify({ mode: 'inline', inserted: 1, refused: [], fence_refused: 0 })],
      );
      const goodProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: cutCPage.id, sourceId: cutCPage.sourceId, slug: cutCPage.slug,
        readRevision: cutCPage.revision, dispatchedAt: dispatchIso,
      });
      expect(goodProbe).toMatchObject({ landed: true, source: 'completed_job' });

      // 3. discoverDueDerivedPagesSql: default includeRevisionDrift=false skips unmarked pages; missing cutoff fails closed.
      await seedPage(engine, { slug: 'unmarked-bulk-page' });
      await engine.executeRaw(`DELETE FROM config WHERE key = $1`, [FACTS_DURABLE_SINCE_KEY]);
      expect((await discoverDueDerivedPagesSql(engine, { limit: 50 })).length).toBe(0);
      expect((await discoverDueDerivedPagesSql(engine, { limit: 50, includeRevisionDrift: true })).length).toBe(0);

      // 4. Cross-source head-of-line starvation: 30 older pages in sourceA with live persistence_effects do not starve sourceB.
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('src-a', 'src-a', '/tmp/src-a'), ('src-b', 'src-b', '/tmp/src-b') ON CONFLICT (id) DO NOTHING`);
      const [srcA] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation FROM sources WHERE id = 'src-a'`);
      for (let i = 0; i < 30; i++) {
        const pa = await seedPage(engine, { slug: `starve-a-${i}`, sourceId: 'src-a' });
        await markDerivedPendingSql(engine, { pageId: pa.id, revision: pa.revision, policyHash: 'pol1' });
        await engine.executeRaw(`UPDATE page_extraction_state SET first_pending_at = now() - interval '2 hours' WHERE page_id = $1`, [pa.id]);
        const reqId = randomUUID();
        await engine.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, principal_kind, principal_id, source_id, source_incarnation, slug, operation, state, digest, intent, authority, intent_bytes, terminal_reservation)
           VALUES ($1::uuid, $1::uuid, 'local_cli', 'owner', 'src-a', $2::uuid, $3, 'put_page', 'committed', $4, '{}'::jsonb, '{"remote":false}'::jsonb, 0, 0)`,
          [reqId, srcA!.incarnation, pa.slug, `d-${i}`],
        );
        await engine.executeRaw(
          `INSERT INTO persistence_effects (request_id, kind, revision, state, data)
           VALUES ($1::uuid, 'facts-backstop', $2::uuid, 'queued', $3::text::jsonb)`,
          [reqId, pa.revision, JSON.stringify({ page_id: pa.id })],
        );
      }
      const pb = await seedPage(engine, { slug: 'healthy-b', sourceId: 'src-b' });
      await markDerivedPendingSql(engine, { pageId: pb.id, revision: pb.revision, policyHash: 'pol1' });
      const due = await discoverDueDerivedPagesSql(engine, { limit: 25 });
      expect(due.some((r) => r.page_id === pb.id)).toBe(true);

      // 5. Savepoint isolation: retryMinionJobWithGuard commits minion_jobs status='waiting' even if coverage reset hits 42703.
      const mq = new MinionQueue(engine);
      const addedJob = await mq.add('facts-absorb', { page_id: pb.id, slug: pb.slug, sourceId: 'src-b' }, { queue: 'default' });
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'dead' WHERE id = $1`, [addedJob.id]);
      const deadJob = { id: addedJob.id };
      let trapHits = 0;
      const proxiedEngine = new Proxy(engine, {
        get(target, prop, receiver) {
          if (prop === 'transaction') {
            return async <T>(fn: (tx: BrainEngine) => Promise<T>): Promise<T> => target.transaction(async (outerTx) => {
              const wrapTx = (tx: BrainEngine, depth: number): BrainEngine => new Proxy(tx, {
                get(t, p, r) {
                  if (p === 'transaction') {
                    return async <U>(innerFn: (itx: BrainEngine) => Promise<U>): Promise<U> => t.transaction(async (itx) => innerFn(wrapTx(itx, depth + 1)));
                  }
                  if (p === 'executeRaw') {
                    return async (sql: string, params?: unknown[]) => {
                      if (sql.includes('UPDATE page_extraction_state')) {
                        trapHits++;
                        await t.executeRaw(`SELECT outcome FROM sources LIMIT 1`);
                      }
                      return t.executeRaw(sql, params);
                    };
                  }
                  const val = Reflect.get(t, p, r);
                  return typeof val === 'function' ? val.bind(t) : val;
                },
              });
              return fn(wrapTx(outerTx, 0));
            });
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });
      const retried = await retryMinionJobWithGuard(proxiedEngine, Number(deadJob!.id), undefined, { resetHeldCoverage: true });
      expect(trapHits).toBe(1);
      expect(retried?.status).toBe('waiting');
      const [persisted] = await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [Number(deadJob!.id)]);
      expect(persisted!.status).toBe('waiting');
    });

    test('C10: self-fence hash stripping, Cut C partial-fact refusal, segmented body_generation sync, policy_hash fencing, held-lease noop, revision-fenced retry, and shadow bookkeeping', async () => {
      // 1. computeExtractableContentHash strips gbrain:facts:begin..end fences + auto-inserted ## Facts heading, but preserves manual ## Facts prose.
      const baseBody = 'Alice founded Acme in 2017.';
      const fencedBody = replaceOrInsertFactsFence(
        baseBody,
        renderFactsTable([{ rowNum: 1, claim: 'Founded Acme', kind: 'fact', confidence: 0.9, visibility: 'private', notability: 'high', validFrom: '2017-01-01', validUntil: undefined, source: 'note', context: '', active: true, supersededBy: undefined, forgotten: false }]),
      );
      expect(computeExtractableContentHash(fencedBody)).toBe(computeExtractableContentHash(baseBody));
      expect(stripManagedFencesForExtraction(fencedBody)).toBe(stripManagedFencesForExtraction(baseBody));
      expect(computeExtractableWatermarkSha256(fencedBody)).toBe(computeExtractableWatermarkSha256(baseBody));
      // Triple-newline prose and multi-fence appends remain byte-for-byte invariant across strip, watermark, and content hashes.
      const multiNewlineBase = 'Alice founded Acme in 2017.\n\n\nBob joined Acme in 2018.';
      const multiNewlineFenced = replaceOrInsertLinksFence(
        replaceOrInsertFactsFence(
          multiNewlineBase,
          renderFactsTable([{ rowNum: 1, claim: 'Founded Acme', kind: 'fact', confidence: 0.9, visibility: 'private', notability: 'high', validFrom: '2017-01-01', validUntil: undefined, source: 'note', context: '', active: true, supersededBy: undefined, forgotten: false }]),
        ),
        `${LINKS_FENCE_BEGIN}\n| target | relation |\n|---|---|\n| acme | founded |\n${LINKS_FENCE_END}`,
      );
      expect(stripManagedFencesForExtraction(multiNewlineFenced)).toBe(multiNewlineBase);
      expect(computeExtractableContentHash(multiNewlineFenced)).toBe(computeExtractableContentHash(multiNewlineBase));
      expect(computeExtractableWatermarkSha256(multiNewlineFenced)).toBe(computeExtractableWatermarkSha256(multiNewlineBase));
      expect(computeExtractableContentHash('Alice founded Acme.\n\n## Facts\n- Manual prose bullet')).not.toBe(computeExtractableContentHash('Alice founded Acme.'));
      // Code-quoted and unclosed facts fence markers keep trailing edits hashed for change detection...
      expect(computeExtractableContentHash('Doc `<!--- gbrain:facts:begin -->`\nAlice is engineer.')).not.toBe(computeExtractableContentHash('Doc `<!--- gbrain:facts:begin -->`\nAlice is CEO.'));
      expect(computeExtractableContentHash('Unclosed <!--- gbrain:facts:begin -->\nAlice is engineer.')).not.toBe(computeExtractableContentHash('Unclosed <!--- gbrain:facts:begin -->\nAlice is CEO.'));
      // ...while LLM privacy stripping fails closed via protectedRegions even inside balanced code fences or unpaired begin markers.
      const secretFactsFence = renderFactsTable([{ rowNum: 1, claim: 'SECRET_PRIVATE_FACT_ROW', kind: 'fact', confidence: 0.9, visibility: 'private', notability: 'high', validFrom: '2026-01-01', validUntil: undefined, source: 'note', context: '', active: true, supersededBy: undefined, forgotten: false }]);
      expect(stripProtectedFencesForLlmExtraction(`Prose\n\`\`\`\n## Facts\n${secretFactsFence}\n\`\`\``)).not.toContain('SECRET_PRIVATE_FACT_ROW');
      expect(stripProtectedFencesForLlmExtraction(`Prose\n~~~\n## Takes\n${TAKES_FENCE_BEGIN}\n- SECRET_PRIVATE_TAKE\n${TAKES_FENCE_END}\n~~~`)).not.toContain('SECRET_PRIVATE_TAKE');
      expect(stripProtectedFencesForLlmExtraction(`Prose\n<!--- gbrain:facts:begin -->\nSECRET_UNPAIRED_TAIL`)).not.toContain('SECRET_UNPAIRED_TAIL');

      // 2. probeCutCFactsReceiptsSql never treats partial/unrelated facts rows as whole-page completion.
      const pCut = await seedPage(engine, { slug: 'people/alice-cutc' });
      const dispatchIso = new Date(Date.now() - 5_000).toISOString();
      await engine.executeRaw(
        `INSERT INTO facts (source_id, fact, kind, source, source_markdown_slug, source_session, confidence)
         VALUES ($1, 'Unrelated fact filed onto Alice', 'fact', 'mcp:put_page', $2, $3, 0.9)`,
        [pCut.sourceId, pCut.slug, `put_page:${pCut.slug}`],
      );
      const partialProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: pCut.id, sourceId: pCut.sourceId, slug: pCut.slug,
        readRevision: pCut.revision, dispatchedAt: dispatchIso,
      });
      expect(partialProbe.landed).toBe(false);
      expect(partialProbe.source).toBe('none');

      // 3. advanceCoveredRevisionOnNonBodyWriteSql on segmented pages advances only when bodyGeneration is unchanged (fail-closed on generation bump).
      const pSeg = await seedPage(engine, { slug: 'seg-withdraw-page' });
      await markDerivedPendingSql(engine, {
        pageId: pSeg.id, revision: pSeg.revision, policyHash: 'pol1',
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pSeg.revision, authority_body_generation: 1 },
      });
      const rev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [rev2, pSeg.id]);
      // Bumped body_generation (e.g. timeline/segment mutation) refuses fail-closed.
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pSeg.id, readRevision: rev2, extractableHash: null, bodyGeneration: 2,
      })).toBe(false);
      // Matching unchanged body_generation (pure metadata write) advances authority_revision cleanly.
      const advSeg = await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pSeg.id, readRevision: rev2, extractableHash: null, bodyGeneration: 1,
      });
      expect(advSeg).toBe(true);
      const segRow = await readDerivedCoverageRowSql(engine, pSeg.id);
      expect(segRow!.write_policy?.authority_revision).toBe(rev2);
      expect(segRow!.write_policy?.authority_body_generation).toBe(1);

      // 3b. Config-marked guest sources and archived sources are excluded by discoverDueDerivedPagesSql.
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config, archived) VALUES ('guest-cfg', 'guest-cfg', '/tmp/gcfg', '{"guest":true}'::jsonb, false), ('arch-src', 'arch-src', '/tmp/arch', '{}'::jsonb, true) ON CONFLICT (id) DO NOTHING`);
      const pGuestCfg = await seedPage(engine, { slug: 'guest-cfg-note', sourceId: 'guest-cfg' });
      const pArch = await seedPage(engine, { slug: 'archived-note', sourceId: 'arch-src' });
      await markDerivedPendingSql(engine, { pageId: pGuestCfg.id, revision: pGuestCfg.revision, policyHash: 'pol1' });
      await markDerivedPendingSql(engine, { pageId: pArch.id, revision: pArch.revision, policyHash: 'pol1' });
      const dueFiltered = await discoverDueDerivedPagesSql(engine, { limit: 100 });
      expect(dueFiltered.some((r) => r.page_id === pGuestCfg.id)).toBe(false);
      expect(dueFiltered.some((r) => r.page_id === pArch.id)).toBe(false);

      // 4. transitionRecordOutcome fences on policy_hash so stale in-flight attempt cannot clobber newer policy.
      const pPol = await seedPage(engine, { slug: 'policy-fence-page' });
      const claimP1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pPol.id, readRevision: pPol.revision, extractableHash: pPol.hash, policyHash: 'pol-1', owner: 'w1',
      });
      expect(claimP1.claimed).toBe(true);
      await markDerivedPendingSql(engine, {
        pageId: pPol.id, revision: pPol.revision, extractableHash: pPol.hash, policyHash: 'pol-2',
      });
      const staleRec = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pPol.id, readRevision: pPol.revision, outcome: 'covered_populated',
        attemptId: claimP1.claimed ? claimP1.attemptId : null, extractableHash: pPol.hash, policyHash: 'pol-1',
      });
      expect(staleRec.applied).toBe(false);
      expect(staleRec.reason).toBe('attempt_mismatch');
      const polRow = await readDerivedCoverageRowSql(engine, pPol.id);
      expect(polRow!.outcome).toBe('pending');
      expect(polRow!.policy_hash).toBe('pol-2');
      expect(polRow!.in_flight_attempt_id).toBeNull();

      // 5. advanceCoveredRevisionNoopSql works under a held lease and restores partial_truncated when wasTruncated=true.
      const pNoop = await seedPage(engine, { slug: 'noop-leased-page' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pNoop.id, readRevision: pNoop.revision, outcome: 'partial_truncated',
        extractableHash: null, policyHash: 'pol1',
      });
      const noopRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [noopRev2, pNoop.id]);
      const noopClaim = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pNoop.id, readRevision: noopRev2, extractableHash: pNoop.hash, policyHash: 'pol1', owner: 'w1',
      });
      expect(noopClaim.claimed).toBe(true);
      const noopOk = await advanceCoveredRevisionNoopSql(engine, {
        pageId: pNoop.id, readRevision: noopRev2, extractableHash: pNoop.hash,
        attemptId: noopClaim.claimed ? noopClaim.attemptId : null, forceBodyUnchanged: true, wasTruncated: true,
      });
      expect(noopOk).toBe(true);
      const noopRow = await readDerivedCoverageRowSql(engine, pNoop.id);
      expect(noopRow!.outcome).toBe('partial_truncated');
      expect(noopRow!.covered_revision).toBe(noopRev2);
      expect(noopRow!.in_flight_attempt_id).toBeNull();

      // 6. resetHeldDerivedCoverageForRetrySql fences on expectedRevision and preserves uncertain_reconciling.
      const pRst = await seedPage(engine, { slug: 'retry-fence-page' });
      const oldRev = randomUUID();
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pRst.id, readRevision: pRst.revision, outcome: 'ambiguous_held',
        errorCode: 'cut_c_ambiguous', policyHash: 'pol1',
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pRst.id, expectedRevision: oldRev, mode: 'all' })).toBe(0);
      expect((await readDerivedCoverageRowSql(engine, pRst.id))!.outcome).toBe('ambiguous_held');
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pRst.id, expectedRevision: pRst.revision, mode: 'all' })).toBe(1);
      expect((await readDerivedCoverageRowSql(engine, pRst.id))!.outcome).toBe('pending');

      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pRst.id, readRevision: pRst.revision, outcome: 'uncertain_reconciling',
        errorCode: 'cut_c', policyHash: 'pol1',
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pRst.id, expectedRevision: pRst.revision, mode: 'all' })).toBe(0);
      expect((await readDerivedCoverageRowSql(engine, pRst.id))!.outcome).toBe('uncertain_reconciling');

      // 7. Shadow write-capture classifies page_extraction_state as bookkeeping so put_page transactions stay comparable.
      expect(bookkeepingStatements(['INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, updated_at) VALUES ($1, $2, 1, now())'])).toBe(true);

      // 8. In-flight non-body write preserves last_attempted_revision; preserveCovered never promotes failed rows;
      //    dead same-revision facts-absorb suppresses pending(last_attempted_revision IS NULL) until queue wipe;
      //    inTransaction + lockedPage fast path inserts pending directly.
      const pFast = await seedPage(engine, { slug: 'fast-path-in-tx-page' });
      const fastRes = await engine.transaction(async (tx) =>
        markDerivedPendingSql(tx, {
          pageId: pFast.id,
          revision: pFast.revision,
          extractableHash: pFast.hash,
          policyHash: 'pol1',
          writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pFast.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
          inTransaction: true,
          lockedPage: { id: pFast.id, knowledgeRevision: pFast.revision, deletedAt: null },
        }),
      );
      expect(fastRes).toEqual({ noopAdvanced: false, held: false });
      const fastRow = await readDerivedCoverageRowSql(engine, pFast.id);
      expect(fastRow!.outcome).toBe('pending');
      expect(fastRow!.write_policy?.authority_extractable_hash).toBe(pFast.hash);

      // Dead same-revision job suppresses re-enqueue while last_attempted_revision IS NULL, but queue wipe restores discovery.
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, data, status, idempotency_key, submission_authority)
         VALUES ('facts-absorb', 'default', $1::text::jsonb, 'dead', $2, '{"kind":"local_cli"}'::jsonb)`,
        [
          JSON.stringify({ slug: 'fast-path-in-tx-page', sourceId: 'default', page_id: pFast.id, revision: pFast.revision }),
          `facts-absorb:write:${randomUUID()}`,
        ],
      );
      expect((await discoverDueDerivedPagesSql(engine, { limit: 100 })).some((r) => r.page_id === pFast.id)).toBe(false);
      await engine.executeRaw(`DELETE FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'page_id' = $1`, [String(pFast.id)]);
      expect((await discoverDueDerivedPagesSql(engine, { limit: 100 })).some((r) => r.page_id === pFast.id)).toBe(true);

      // In-flight non-body write preserves last_attempted_revision for active attempt.
      const inFlightClaim = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pFast.id, readRevision: pFast.revision, extractableHash: pFast.hash, policyHash: 'pol1', owner: 'w-inflight',
      });
      expect(inFlightClaim.claimed).toBe(true);
      const revInFlight2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [revInFlight2, pFast.id]);
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pFast.id, readRevision: revInFlight2, extractableHash: pFast.hash,
      })).toBe(true);
      const afterAdv = await readDerivedCoverageRowSql(engine, pFast.id);
      expect(afterAdv!.write_policy?.authority_revision).toBe(revInFlight2);
      expect(afterAdv!.last_attempted_revision).toBe(pFast.revision);

      // preserveCovered never promotes a failed row to covered_populated or corrupts it to skipped_policy.
      const pFail = await seedPage(engine, { slug: 'preserve-covered-failed-page' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pFail.id, readRevision: pFail.revision, outcome: 'failed', errorCode: 'provider_error', policyHash: 'pol1',
      });
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pFail.id, revision: pFail.revision, reason: 'body_unchanged', preserveCovered: true, extractableHash: pFail.hash,
      })).toBe(false);
      expect((await readDerivedCoverageRowSql(engine, pFail.id))!.outcome).toBe('failed');
    });

    test('C11: pre-v358 25P02 safety, stale null-revision job guard, Cut C across non-body writes, and policy_hash fence on all outcomes', async () => {
      // 1. Stale null-revision completed job from before a body edit must NOT certify the newer pending revision.
      const pNullRev = await seedPage(engine, {
        slug: 'stale-null-rev-page',
        body: 'Substantive updated body B1 that has not been extracted yet after an older legacy null-revision job.',
      });
      await markDerivedPendingSql(engine, {
        pageId: pNullRev.id, revision: pNullRev.revision, extractableHash: pNullRev.hash, policyHash: 'pol1',
      });
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, status, data, result, finished_at, submission_authority)
         VALUES ('facts-absorb', 'default', 'completed', $1::text::jsonb, '{"mode":"inline","inserted":1}'::jsonb, now() - interval '1 hour', '{"kind":"local_cli"}'::jsonb)`,
        [JSON.stringify({ slug: 'stale-null-rev-page', sourceId: 'default', page_id: pNullRev.id })],
      );
      const beforeSnap = (await engine.readPageSnapshot('stale-null-rev-page', { sourceId: 'default' }))!;
      const syntheticReq = {
        id: randomUUID(),
        slug: 'stale-null-rev-page',
        source_id: 'default',
        operation: 'put_page',
        authority: { remote: false, scopes: ['admin'] },
        intent: {},
      } as unknown as WriteRequest;
      const staleOffer = await prepareFactsBackstop(engine, syntheticReq, { ...beforeSnap.page, tags: beforeSnap.tags }, beforeSnap);
      expect(staleOffer).toEqual({ queued: true });

      // 2. Non-body write after post-dispatch crash (both expired-lease AND live-lease-then-crash) preserves Cut C reconciliation.
      for (const mode of ['expired_before_non_body', 'live_during_non_body'] as const) {
        const pCut = await seedPage(engine, { slug: `cut-c-nonbody-${mode}` });
        await markDerivedPendingSql(engine, {
          pageId: pCut.id, revision: pCut.revision, extractableHash: pCut.hash, policyHash: 'pol1',
          writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pCut.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
        });
        const cl1 = await claimDerivedCoverageLeaseSql(engine, {
          pageId: pCut.id, readRevision: pCut.revision, extractableHash: pCut.hash, policyHash: 'pol1', owner: 'w-crash',
        });
        expect(cl1.claimed).toBe(true);
        if (!cl1.claimed) throw new Error('expected claim');
        expect(await markDerivedDispatchedSql(engine, pCut.id, cl1.attemptId)).toBe(true);
        expect(await attachDerivedProviderBatchRefSql(engine, pCut.id, cl1.attemptId, `batch-${mode}`)).toBe(true);
        if (mode === 'expired_before_non_body') {
          await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute' WHERE page_id = $1`, [pCut.id]);
        }
        const rev2 = randomUUID();
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [rev2, pCut.id]);
        expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
          pageId: pCut.id, readRevision: rev2, extractableHash: pCut.hash,
        })).toBe(true);
        if (mode === 'live_during_non_body') {
          await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '1 minute' WHERE page_id = $1`, [pCut.id]);
        }
        const cl2 = await claimDerivedCoverageLeaseSql(engine, {
          pageId: pCut.id, readRevision: rev2, extractableHash: pCut.hash, policyHash: 'pol1', owner: 'w-reconcile',
        });
        expect(cl2.claimed).toBe(true);
        if (!cl2.claimed) throw new Error('expected cut-c claim');
        expect(cl2.expiredAfterDispatch).not.toBeNull();
        expect(cl2.expiredAfterDispatch!.previousProviderBatchRef).toBe(`batch-${mode}`);
        expect(cl2.row.outcome).toBe('uncertain_reconciling');
      }

      // 3. Policy change and new-revision markPending clear stale leases/last_attempted_revision and fence dispatch/batch/renew/outcome.
      for (const staleOutcome of ['skipped_policy', 'failed', 'budget_exhausted'] as const) {
        const pStalePol = await seedPage(engine, { slug: `stale-pol-${staleOutcome}` });
        const clOld = await claimDerivedCoverageLeaseSql(engine, {
          pageId: pStalePol.id, readRevision: pStalePol.revision, extractableHash: pStalePol.hash, policyHash: 'pol-1', owner: 'w-old',
        });
        expect(clOld.claimed).toBe(true);
        if (!clOld.claimed) throw new Error('expected claim');
        await markDerivedPendingSql(engine, {
          pageId: pStalePol.id, revision: pStalePol.revision, extractableHash: pStalePol.hash, policyHash: 'pol-2',
        });
        const afterPending = await readDerivedCoverageRowSql(engine, pStalePol.id);
        expect(afterPending!.in_flight_attempt_id).toBeNull();
        expect(afterPending!.last_attempted_revision).toBeNull();
        expect(await markDerivedDispatchedSql(engine, pStalePol.id, clOld.attemptId, 'facts_backstop', { readRevision: pStalePol.revision, policyHash: 'pol-1' })).toBe(false);
        expect(await attachDerivedProviderBatchRefSql(engine, pStalePol.id, clOld.attemptId, 'batch-stale', 'facts_backstop', { readRevision: pStalePol.revision, policyHash: 'pol-1' })).toBe(false);
        expect(await renewDerivedCoverageLeaseSql(engine, pStalePol.id, clOld.attemptId, 60_000, 'facts_backstop', { readRevision: pStalePol.revision, policyHash: 'pol-1' })).toBe(false);
        const rec = await recordDerivedCoverageOutcomeSql(engine, {
          pageId: pStalePol.id, readRevision: pStalePol.revision, outcome: staleOutcome,
          attemptId: clOld.attemptId, policyHash: 'pol-1', errorCode: 'stale_err', preserveDispatchedAt: true,
        });
        expect(rec).toEqual({ applied: false, outcome: staleOutcome, reason: 'attempt_mismatch' });
        const afterRow = await readDerivedCoverageRowSql(engine, pStalePol.id);
        expect(afterRow!.policy_hash).toBe('pol-2');
        expect(afterRow!.outcome).toBe('pending');
        expect(afterRow!.in_flight_attempt_id).toBeNull();
        expect(afterRow!.dispatched_at).toBeNull();
      }
      // Direct policy_changed mismatch also unconditionally clears dispatched_at & provider_batch_ref, and renewLease enforces live/matching lease.
      const pLeaseCheck = await seedPage(engine, { slug: 'lease-renew-and-pol-mismatch' });
      const clPol2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pLeaseCheck.id, readRevision: pLeaseCheck.revision, extractableHash: pLeaseCheck.hash, policyHash: 'pol-2', owner: 'w-pol2',
      });
      if (!clPol2.claimed) throw new Error('expected clPol2');
      expect(await markDerivedDispatchedSql(engine, pLeaseCheck.id, clPol2.attemptId, 'facts_backstop', { readRevision: pLeaseCheck.revision, policyHash: 'pol-2' })).toBe(true);
      expect(await renewDerivedCoverageLeaseSql(engine, pLeaseCheck.id, clPol2.attemptId, 90_000, 'facts_backstop', { readRevision: pLeaseCheck.revision, policyHash: 'pol-2' })).toBe(true);
      expect(await renewDerivedCoverageLeaseSql(engine, pLeaseCheck.id, randomUUID(), 90_000, 'facts_backstop', { readRevision: pLeaseCheck.revision, policyHash: 'pol-2' })).toBe(false);
      const polMismatch = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pLeaseCheck.id, readRevision: pLeaseCheck.revision, outcome: 'failed',
        attemptId: clPol2.attemptId, policyHash: 'pol-1', preserveDispatchedAt: true,
      });
      expect(polMismatch).toEqual({ applied: false, outcome: 'failed', reason: 'policy_changed' });
      const afterPolMismatch = await readDerivedCoverageRowSql(engine, pLeaseCheck.id);
      expect(afterPolMismatch!.dispatched_at).toBeNull();
      expect(afterPolMismatch!.provider_batch_ref).toBeNull();
      // Expired lease refuses renew and attachProviderBatchRef.
      const clExp = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pLeaseCheck.id, readRevision: pLeaseCheck.revision, extractableHash: pLeaseCheck.hash, policyHash: 'pol-2', owner: 'w-exp',
      });
      if (!clExp.claimed) throw new Error('expected clExp');
      await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '5 seconds' WHERE page_id = $1`, [pLeaseCheck.id]);
      expect(await renewDerivedCoverageLeaseSql(engine, pLeaseCheck.id, clExp.attemptId, 60_000, 'facts_backstop', { readRevision: pLeaseCheck.revision, policyHash: 'pol-2' })).toBe(false);
      expect(await attachDerivedProviderBatchRefSql(engine, pLeaseCheck.id, clExp.attemptId, 'batch-exp', 'facts_backstop', { readRevision: pLeaseCheck.revision, policyHash: 'pol-2' })).toBe(false);

      // 4. Unified managed-fence stripping covers ## Facts, ## Takes, and ## Links: preserves extractableHash, strips fence rows from LLM input, and advances pending authority cleanly.
      const pFence = await seedPage(engine, {
        slug: 'unified-managed-fence-page',
        body: 'Original public body written under unconfined authority for testing fence isolation.',
      });
      await markDerivedPendingSql(engine, {
        pageId: pFence.id, revision: pFence.revision, extractableHash: pFence.hash, policyHash: 'pol1',
        authorityRequestId: randomUUID(),
        writePolicy: {
          origin_kind: 'mcp:put_page',
          authority_revision: pFence.revision,
          notability_filter: 'all',
          visibility: 'world',
          remote_write: true,
        },
      });
      const withFacts = replaceOrInsertFactsFence(
        pFence.body,
        renderFactsTable([{ rowNum: 1, claim: 'Private confined secret claim', kind: 'fact', confidence: 0.9, visibility: 'private', notability: 'high', validFrom: '2026-01-01', validUntil: undefined, source: 'remember', context: '', active: true, supersededBy: undefined, forgotten: false }]),
      );
      const withFactsAndTakes = `${withFacts}\n\n## Takes\n\n${TAKES_FENCE_BEGIN}\n| 1 | Private secret take |\n${TAKES_FENCE_END}\n`;
      const withAllThreeFences = replaceOrInsertLinksFence(
        withFactsAndTakes,
        renderLinksFence([{ to: 'companies/acme-example', type: 'works_at', source: 'manual', context: 'Private link note' }]),
      );
      expect(computeExtractableContentHash(withAllThreeFences)).toBe(pFence.hash);
      const stripped = stripManagedFencesForExtraction(withAllThreeFences);
      expect(stripped).not.toContain('Private confined secret claim');
      expect(stripped).not.toContain('Private secret take');
      expect(stripped).not.toContain('Private link note');
      expect(stripped.trim()).toBe(pFence.body);
      const revFenced = randomUUID();
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1`, [pFence.id, withAllThreeFences, revFenced]);
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pFence.id, readRevision: revFenced, extractableHash: computeExtractableContentHash(withAllThreeFences),
      })).toBe(true);
      expect((await readDerivedCoverageRowSql(engine, pFence.id))!.write_policy?.authority_revision).toBe(revFenced);

      // 5. Unattempted pending row does NOT coalesce a new revision (resets first_pending_at and replaces authority_request_id).
      const pNoCoalesce = await seedPage(engine, { slug: 'unattempted-pending-new-rev', body: 'Initial body B1.' });
      const authReq1 = randomUUID();
      await markDerivedPendingSql(engine, {
        pageId: pNoCoalesce.id, revision: pNoCoalesce.revision, extractableHash: pNoCoalesce.hash, policyHash: 'pol1',
        authorityRequestId: authReq1,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pNoCoalesce.revision },
      });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET first_pending_at = now() - interval '2 hours' WHERE page_id = $1`,
        [pNoCoalesce.id],
      );
      const beforeEditPendingAt = (await readDerivedCoverageRowSql(engine, pNoCoalesce.id))!.first_pending_at!;
      const { revision: ncRev2, hash: ncHash2 } = await bumpPageRevision(engine, pNoCoalesce.id, 'Updated body B2.');
      await markDerivedPendingSql(engine, {
        pageId: pNoCoalesce.id, revision: ncRev2, extractableHash: ncHash2, policyHash: 'pol1',
        authorityRequestId: null,
        writePolicy: { origin_kind: 'sync:import' },
      });
      const afterEditRow = await readDerivedCoverageRowSql(engine, pNoCoalesce.id);
      expect(afterEditRow!.authority_request_id).toBeNull();
      expect(Date.parse(afterEditRow!.first_pending_at!)).toBeGreaterThan(Date.parse(beforeEditPendingAt));

      // 6. Unmanaged markUnmanagedInProcessFactsPending pairs snap.revision with snap.page.compiled_truth (stale caller body cannot mark rev2 covered).
      const pPair = await seedPage(engine, { slug: 'unmanaged-live-body-pair', body: 'Body B1 already extracted.' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pPair.id, readRevision: pPair.revision, outcome: 'covered_populated',
        extractableHash: pPair.hash, policyHash: 'pol-unm',
      });
      const { revision: pairRev2, hash: pairHash2 } = await bumpPageRevision(engine, pPair.id, 'Brand new body B2 never extracted.');
      const staleWriterRes = await markUnmanagedInProcessFactsPending(engine, {
        slug: pPair.slug, sourceId: pPair.sourceId, compiledTruth: pPair.body,
        source: 'sync:import', notabilityFilter: 'all', visibility: 'private', remote: false,
        sessionId: null, policyHash: 'pol-unm',
      });
      expect(staleWriterRes.skipReason).toBeNull();
      const afterPair = await readDerivedCoverageRowSql(engine, pPair.id);
      expect(afterPair!.outcome).toBe('pending');
      expect(afterPair!.covered_revision).toBe(pPair.revision);
      expect(afterPair!.write_policy?.authority_extractable_hash).toBe(pairHash2);
      expect(afterPair!.write_policy?.pending_revision).toBe(pairRev2);

      // 7. v358-grandfathered page (covered_extractable_hash=NULL, policy_hash=NULL) reports covered=true on same-body rewrite in offerState.
      const pV358 = await seedPage(engine, { slug: 'v358-grandfathered-same-body', body: 'Grandfathered page body.' });
      await engine.executeRaw(
        `INSERT INTO page_extraction_state (page_id, pipeline, pipeline_version, covered_revision, covered_extractable_hash, policy_hash, outcome, updated_at)
         VALUES ($1, 'facts_backstop', 1, $2, NULL, NULL, 'covered_populated', now())`,
        [pV358.id, pV358.revision],
      );
      const offerSameBody = await readDurableFactsOfferStateSql(engine, pV358.id, pV358.hash, pV358.revision);
      expect(offerSameBody.covered).toBe(true);
      expect(offerSameBody.pending).toBe(false);

      // 8. discoverDueDerivedPagesSql skips newer pipeline_version rows and scopes dead-job suppression to facts-absorb:write:% keys.
      const pFutureVer = await seedPage(engine, { slug: 'future-pipeline-version-page' });
      await markDerivedPendingSql(engine, {
        pageId: pFutureVer.id, revision: pFutureVer.revision, extractableHash: pFutureVer.hash, policyHash: 'pol1', pipelineVersion: 2,
      });
      const dueDefaultV1 = await discoverDueDerivedPagesSql(engine, { pipelineVersion: 1 });
      expect(dueDefaultV1.some(r => r.page_id === pFutureVer.id)).toBe(false);
      const pNonWriteDead = await seedPage(engine, { slug: 'dead-reconcile-key-page' });
      await markDerivedPendingSql(engine, {
        pageId: pNonWriteDead.id, revision: pNonWriteDead.revision, extractableHash: pNonWriteDead.hash, policyHash: 'pol1',
      });
      const nonWriteQueue = new MinionQueue(engine);
      const nonWriteJob = await nonWriteQueue.add(
        'facts-absorb',
        { page_id: pNonWriteDead.id, revision: pNonWriteDead.revision, slug: pNonWriteDead.slug },
        { queue: 'default', idempotency_key: `derived-facts-reconcile:${pNonWriteDead.id}:${pNonWriteDead.revision}`, max_attempts: 5 },
      );
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'dead', attempts_started = 5, attempts_made = 5 WHERE id = $1`, [nonWriteJob.id]);
      expect((await discoverDueDerivedPagesSql(engine)).some(r => r.page_id === pNonWriteDead.id)).toBe(true);

      // 9. readFactsCoverageHealthSql excludes archived and guest sources.
      const pArchived = await seedPage(engine, { slug: 'archived-health-page', sourceId: 'src-archived' });
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = 'src-archived'`);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pArchived.id, readRevision: pArchived.revision, outcome: 'ambiguous_held', errorCode: 'test',
      });
      const healthAll = await readFactsCoverageHealthSql(engine, ['src-archived']);
      expect(healthAll).toEqual([]);

      // 10. Grandfathered page with no prior row records covered_populated + covered_extractable_hash on preserveCovered skip.
      const pGrand = await seedPage(engine, { slug: 'grandfathered-preserve-covered' });
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pGrand.id, revision: pGrand.revision, reason: 'body_unchanged',
        preserveCovered: true, extractableHash: pGrand.hash,
      })).toBe(true);
      const grandRow = await readDerivedCoverageRowSql(engine, pGrand.id);
      expect(grandRow!.outcome).toBe('covered_populated');
      expect(grandRow!.covered_extractable_hash).toBe(pGrand.hash);
    });

    test('C12: code-quoted fence privacy, lease-less skip/outcome guards, metadata markPending, fenced watermark commit, stranded Cut C guard, and non-array refused', async () => {
      // 1. stripManagedFencesForExtraction strips real ## Facts/## Takes/## Links even after code-quoted or unclosed fence markers.
      const quotedProse = [
        'Fence doc quotes inline `<!--- gbrain:facts:begin -->` in prose.',
        '```md',
        '<!--- gbrain:takes:begin -->',
        '```',
        'Alice Example leads platform reliability at Acme Example.',
      ].join('\n');
      const withFacts = replaceOrInsertFactsFence(
        quotedProse,
        renderFactsTable([{
          rowNum: 1, claim: 'PRIVATE_SECRET_FACT_ROW', kind: 'fact', confidence: 0.95,
          visibility: 'private', notability: 'high', validFrom: '2026-01-01', active: true, forgotten: false,
        }]),
      );
      const withAllFences = replaceOrInsertLinksFence(
        `${withFacts}\n\n## Takes\n${TAKES_FENCE_BEGIN}\n- PRIVATE_SECRET_TAKE_ROW\n${TAKES_FENCE_END}`,
        renderLinksFence([{
          to: 'companies/acme-example', type: 'works_at', source: 'manual', context: 'PRIVATE_SECRET_LINK_ROW',
        }]),
      );
      const stripped = stripManagedFencesForExtraction(withAllFences);
      expect(stripped).toContain('Alice Example leads platform reliability at Acme Example.');
      expect(stripped).toContain('`<!--- gbrain:facts:begin -->`');
      expect(stripped).not.toContain('PRIVATE_SECRET_FACT_ROW');
      expect(stripped).not.toContain('PRIVATE_SECRET_TAKE_ROW');
      expect(stripped).not.toContain('PRIVATE_SECRET_LINK_ROW');
      expect(computeExtractableContentHash(withAllFences)).toBe(computeExtractableContentHash(quotedProse));

      const unclosedBeforeFence = '```md\nunclosed example\n' + withFacts;
      expect(stripManagedFencesForExtraction(unclosedBeforeFence)).not.toContain('PRIVATE_SECRET_FACT_ROW');

      // 2. transitionClearAuthorityOnSkip refuses live leases, Cut C markers, held outcomes, covered_populated, and downgrade.
      const pSkipLive = await seedPage(engine, { slug: 'c12-skip-live' });
      const clLive = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pSkipLive.id, readRevision: pSkipLive.revision, extractableHash: pSkipLive.hash, policyHash: 'pol1', owner: 'w-live',
      });
      if (!clLive.claimed) throw new Error('expected claim');
      expect(await markDerivedDispatchedSql(engine, pSkipLive.id, clLive.attemptId)).toBe(true);
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pSkipLive.id, revision: pSkipLive.revision, reason: 'guest_source',
      })).toBe(false);
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pSkipLive.id, revision: pSkipLive.revision, reason: 'body_unchanged', preserveCovered: true, extractableHash: pSkipLive.hash,
      })).toBe(false);
      const liveAfterSkip = await readDerivedCoverageRowSql(engine, pSkipLive.id);
      expect(liveAfterSkip!.in_flight_attempt_id).toBe(clLive.attemptId);
      expect(liveAfterSkip!.dispatched_at).not.toBeNull();

      const pSkipHeld = await seedPage(engine, { slug: 'c12-skip-held' });
      const clHeld = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pSkipHeld.id, readRevision: pSkipHeld.revision, policyHash: 'pol1', owner: 'w-held',
      });
      if (!clHeld.claimed) throw new Error('expected held claim');
      expect(await markDerivedDispatchedSql(engine, pSkipHeld.id, clHeld.attemptId)).toBe(true);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pSkipHeld.id, readRevision: pSkipHeld.revision, attemptId: clHeld.attemptId,
        outcome: 'ambiguous_held', errorCode: 'cut_c_ambiguous', policyHash: 'pol1', preserveDispatchedAt: true,
      });
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pSkipHeld.id, revision: pSkipHeld.revision, reason: 'extraction_disabled',
      })).toBe(false);
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pSkipHeld.id, revision: pSkipHeld.revision, reason: 'body_unchanged', preserveCovered: true, extractableHash: pSkipHeld.hash,
      })).toBe(false);
      expect((await readDerivedCoverageRowSql(engine, pSkipHeld.id))!.outcome).toBe('ambiguous_held');

      const pSkipCov = await seedPage(engine, { slug: 'c12-skip-cov' });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pSkipCov.id, readRevision: pSkipCov.revision, outcome: 'covered_populated',
        extractableHash: pSkipCov.hash, policyHash: 'pol1',
      });
      expect(await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pSkipCov.id, revision: pSkipCov.revision, reason: 'extraction_disabled',
      })).toBe(false);
      expect((await readDerivedCoverageRowSql(engine, pSkipCov.id))!.outcome).toBe('covered_populated');

      // 3. Lease-less recordDerivedCoverageOutcomeSql refuses live leases, settled/held rows, policy mismatch, and preserves locked dispatched_at.
      const deferLive = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pSkipLive.id, readRevision: pSkipLive.revision, outcome: 'deferred', policyHash: 'pol1', errorCode: 'reconcile_err',
      });
      expect(deferLive).toEqual({ applied: false, outcome: 'deferred', reason: 'lease_active' });
      expect((await readDerivedCoverageRowSql(engine, pSkipLive.id))!.in_flight_attempt_id).toBe(clLive.attemptId);

      const deferCov = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pSkipCov.id, readRevision: pSkipCov.revision, outcome: 'deferred', policyHash: 'pol1', errorCode: 'reconcile_err',
      });
      expect(deferCov).toEqual({ applied: false, outcome: 'deferred', reason: 'already_settled' });
      expect((await readDerivedCoverageRowSql(engine, pSkipCov.id))!.outcome).toBe('covered_populated');

      const deferHeld = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pSkipHeld.id, readRevision: pSkipHeld.revision, outcome: 'deferred', policyHash: 'pol1', errorCode: 'reconcile_err',
      });
      expect(deferHeld).toEqual({ applied: false, outcome: 'deferred', reason: 'already_settled' });

      const pDispatchedFail = await seedPage(engine, { slug: 'c12-leaseless-preserve-dispatch' });
      const clDisp = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pDispatchedFail.id, readRevision: pDispatchedFail.revision, policyHash: 'pol1', owner: 'w-disp',
      });
      if (!clDisp.claimed) throw new Error('expected disp claim');
      expect(await markDerivedDispatchedSql(engine, pDispatchedFail.id, clDisp.attemptId)).toBe(true);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pDispatchedFail.id, readRevision: pDispatchedFail.revision, attemptId: clDisp.attemptId,
        outcome: 'failed', errorCode: 'aborted_post_dispatch', policyHash: 'pol1', preserveDispatchedAt: true, retryDelayMs: 0,
      });
      const wrongPol = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pDispatchedFail.id, readRevision: pDispatchedFail.revision, outcome: 'deferred', policyHash: 'pol-OTHER', errorCode: 'reconcile_err',
      });
      expect(wrongPol).toEqual({ applied: false, outcome: 'deferred', reason: 'policy_changed' });
      const okDefer = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pDispatchedFail.id, readRevision: pDispatchedFail.revision, outcome: 'deferred', policyHash: 'pol1',
        errorCode: 'reconcile_err', preserveDispatchedAt: false, retryDelayMs: 60_000,
      });
      expect(okDefer.applied).toBe(true);
      expect((await readDerivedCoverageRowSql(engine, pDispatchedFail.id))!.dispatched_at).not.toBeNull();

      // 4. transitionMarkPending preserves held / Cut C / live-lease state across metadata-only put_page edits (same hash + policy).
      const pMeta = await seedPage(engine, { slug: 'c12-meta-preserve' });
      await markDerivedPendingSql(engine, {
        pageId: pMeta.id, revision: pMeta.revision, extractableHash: pMeta.hash, policyHash: 'pol1',
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pMeta.revision },
      });
      const clMeta = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pMeta.id, readRevision: pMeta.revision, extractableHash: pMeta.hash, policyHash: 'pol1', owner: 'w-meta',
      });
      if (!clMeta.claimed) throw new Error('expected meta claim');
      expect(await markDerivedDispatchedSql(engine, pMeta.id, clMeta.attemptId)).toBe(true);
      expect(await attachDerivedProviderBatchRefSql(engine, pMeta.id, clMeta.attemptId, 'batch-meta-1')).toBe(true);
      const { revision: metaRev2 } = await bumpPageRevision(engine, pMeta.id);
      const metaMark = await markDerivedPendingSql(engine, {
        pageId: pMeta.id, revision: metaRev2, extractableHash: pMeta.hash, policyHash: 'pol1',
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: metaRev2 },
      });
      expect(metaMark).toEqual({ noopAdvanced: false, held: false });
      const afterMeta = await readDerivedCoverageRowSql(engine, pMeta.id);
      expect(afterMeta!.in_flight_attempt_id).toBe(clMeta.attemptId);
      expect(afterMeta!.provider_batch_ref).toBe('batch-meta-1');
      expect(afterMeta!.dispatched_at).not.toBeNull();
      expect(afterMeta!.write_policy?.authority_revision).toBe(metaRev2);
      await markDerivedPendingSql(engine, {
        pageId: pMeta.id, revision: metaRev2, extractableHash: pMeta.hash, policyHash: 'pol2',
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: metaRev2 },
      });
      const afterPolChange = await readDerivedCoverageRowSql(engine, pMeta.id);
      expect(afterPolChange!.in_flight_attempt_id).toBeNull();
      expect(afterPolChange!.provider_batch_ref).toBeNull();
      expect(afterPolChange!.policy_hash).toBe('pol2');

      // 5. Fenced commitExtractionPlan prevents stale worker from clobbering newer watermark or forging Cut C receipt.
      const pWm = await seedPage(engine, { slug: 'c12-wm-fence', body: 'Body V1 initial text.' });
      const clW1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pWm.id, readRevision: pWm.revision, extractableHash: pWm.hash, policyHash: 'pol1', owner: 'w1',
      });
      if (!clW1.claimed) throw new Error('expected clW1');
      const wmOpts = { cap: 8_000, pipeline: 'facts_backstop' as const, emptyTail: 'skip' as const };
      const planV1 = planExtraction('Body V1 initial text.', null, wmOpts);
      const bodyV2 = 'Body V2 much longer updated content here.';
      const { revision: wmRev2, hash: wmHash2 } = await bumpPageRevision(engine, pWm.id, bodyV2);
      await markDerivedPendingSql(engine, { pageId: pWm.id, revision: wmRev2, extractableHash: wmHash2, policyHash: 'pol1' });
      const clW2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pWm.id, readRevision: wmRev2, extractableHash: wmHash2, policyHash: 'pol1', owner: 'w2',
      });
      if (!clW2.claimed) throw new Error('expected clW2');
      const planV2 = planExtraction(bodyV2, null, wmOpts);
      expect(await commitExtractionPlan(engine, pWm.id, planV2, { attemptId: clW2.attemptId, readRevision: wmRev2 })).toBe(true);
      const staleCommit = await commitExtractionPlan(engine, pWm.id, planV1, { attemptId: clW1.attemptId, readRevision: pWm.revision });
      expect(staleCommit).toBe(false);
      const [wmAfter] = await engine.executeRaw<{ watermark_bytes: number; watermark_sha256: string }>(
        `SELECT watermark_bytes, watermark_sha256 FROM page_extraction_state WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [pWm.id],
      );
      expect(Number(wmAfter!.watermark_bytes)).toBe(planV2.next.bytes);
      expect(wmAfter!.watermark_sha256).toBe(planV2.next.sha256);

      // 6. retryMinionJobWithGuard defaults to false, MinionQueue.retryJob uses transient_budget_only (preserving Cut C on retryDeadFactsAbsorb), and explicit operator resetHeldCoverage=true resets all holds.
      const pStrand = await seedPage(engine, { slug: 'c12-stranded-cutc' });
      const queue = new MinionQueue(engine);
      const jDead = await queue.add('facts-absorb', {
        slug: pStrand.slug, sourceId: pStrand.sourceId, page_id: pStrand.id, revision: pStrand.revision,
      }, { queue: 'default', idempotency_key: `facts-absorb:write:${randomUUID()}` });
      const claimedDead = await queue.claim('lock-c12-strand', 60_000, 'default', ['facts-absorb']);
      expect(claimedDead?.id).toBe(jDead.id);
      await engine.logIngest({
        source_id: pStrand.sourceId,
        source_type: 'facts:absorb',
        source_ref: pStrand.slug,
        pages_updated: [],
        summary: `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable (OperationError): busy`,
      });
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', attempts_made = 1, attempts_started = 1,
            error_text = 'The canonical fact writer is busy; extraction has not started.',
            lock_token = NULL, lock_until = NULL, finished_at = now(), updated_at = now()
          WHERE id = $1`,
        [jDead.id],
      );
      const clStrand = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pStrand.id, readRevision: pStrand.revision, policyHash: 'pol1', owner: 'job:999',
      });
      if (!clStrand.claimed) throw new Error('expected clStrand');
      expect(await markDerivedDispatchedSql(engine, pStrand.id, clStrand.attemptId)).toBe(true);
      expect(await attachDerivedProviderBatchRefSql(engine, pStrand.id, clStrand.attemptId, 'batch-cutc-hold')).toBe(true);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pStrand.id, readRevision: pStrand.revision, attemptId: clStrand.attemptId,
        outcome: 'ambiguous_held', errorCode: 'cut_c_ambiguous', policyHash: 'pol1', preserveDispatchedAt: true,
      });
      await recoverStrandedFactsAbsorb(engine, { dryRun: false, sourceId: pStrand.sourceId });
      // Automated stranded retry omits resetHeldCoverage -> Cut C ambiguous_held, batch ref, and dispatched_at stay intact.
      const afterStrand = await readDerivedCoverageRowSql(engine, pStrand.id);
      expect(afterStrand!.outcome).toBe('ambiguous_held');
      expect(afterStrand!.provider_batch_ref).toBe('batch-cutc-hold');
      expect(afterStrand!.dispatched_at).not.toBeNull();
      const claimWhileHeld = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pStrand.id, readRevision: pStrand.revision, policyHash: 'pol1', owner: 'job:1000',
      });
      expect(claimWhileHeld.claimed).toBe(false);
      if (!claimWhileHeld.claimed) expect(claimWhileHeld.reason).toBe('held_ambiguous');
      // Automated retryDeadFactsAbsorb (calling queue.retryJob -> transient_budget_only) NEVER wipes Cut C ambiguous_held or post-dispatch timeout budget_exhausted.
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', error_text = 'aborted: timeout', finished_at = now() WHERE id = $1`,
        [jDead.id],
      );
      await retryDeadFactsAbsorb(engine, { dryRun: false });
      const afterDeadRetry = await readDerivedCoverageRowSql(engine, pStrand.id);
      expect(afterDeadRetry!.outcome).toBe('ambiguous_held');
      expect(afterDeadRetry!.provider_batch_ref).toBe('batch-cutc-hold');
      expect(afterDeadRetry!.dispatched_at).not.toBeNull();
      // Pre-dispatch transient budget_exhausted (dispatched_at IS NULL) IS reset by queue.retryJob ('transient_budget_only').
      const pPreBudget = await seedPage(engine, { slug: 'c12-predispatch-budget' });
      const jPre = await queue.add('facts-absorb', {
        slug: pPreBudget.slug, sourceId: pPreBudget.sourceId, page_id: pPreBudget.id, revision: pPreBudget.revision,
      }, { queue: 'default', idempotency_key: `facts-absorb:write:${randomUUID()}` });
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'dead', error_text = 'provider_error', finished_at = now() WHERE id = $1`, [jPre.id]);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pPreBudget.id, readRevision: pPreBudget.revision, outcome: 'budget_exhausted',
        errorCode: 'provider_error', policyHash: 'pol1', budgetDelta: 5,
      });
      expect(await queue.retryJob(jPre.id)).not.toBeNull();
      expect((await readDerivedCoverageRowSql(engine, pPreBudget.id))!.outcome).toBe('pending');
      // Explicit operator retry (gbrain jobs retry / retry_job -> resetHeldCoverage: true) clears ambiguous_held.
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'dead' WHERE id = $1`, [jDead.id]);
      const retriedOp = await retryMinionJobWithGuard(engine, jDead.id, undefined, { resetHeldCoverage: true });
      expect(retriedOp).not.toBeNull();
      expect((await readDerivedCoverageRowSql(engine, pStrand.id))!.outcome).toBe('pending');
      expect((await readDerivedCoverageRowSql(engine, pStrand.id))!.provider_batch_ref).toBeNull();

      // 7. Unmanaged pending_revision unifies with authority_revision across lease scope, Cut C preservation, and fenced watermarks.
      const pUnm = await seedPage(engine, {
        slug: 'c12-unmanaged-pending-rev',
        body: 'Alice Example joined Acme Example as staff engineer in December 2026.',
      });
      await markUnmanagedInProcessFactsPending(engine, {
        sourceId: pUnm.sourceId, slug: pUnm.slug, compiledTruth: pUnm.body,
        source: 'mcp:put_page', notabilityFilter: 'all', visibility: 'private',
        remote: false, sessionId: `put_page:${pUnm.slug}`, policyHash: 'pol-unm',
      });
      const clUnm = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: pUnm.revision, extractableHash: pUnm.hash, policyHash: 'pol-unm', owner: 'w-unm-1',
      });
      if (!clUnm.claimed) throw new Error('expected clUnm');
      const unmRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [unmRev2, pUnm.id]);
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pUnm.id, readRevision: unmRev2, extractableHash: pUnm.hash,
      })).toBe(true);
      const afterUnmAdv = await readDerivedCoverageRowSql(engine, pUnm.id);
      expect(afterUnmAdv!.write_policy?.pending_revision).toBe(unmRev2);
      expect(afterUnmAdv!.write_policy?.authority_revision).toBeUndefined();
      // Active lease dispatch, batch attach, and fenced watermark commit all accept pending_revision === current knowledge_revision.
      expect(await markDerivedDispatchedSql(engine, pUnm.id, clUnm.attemptId, 'facts_backstop', {
        readRevision: pUnm.revision, policyHash: 'pol-unm',
      })).toBe(true);
      expect(await attachDerivedProviderBatchRefSql(engine, pUnm.id, clUnm.attemptId, 'batch-unm-1', 'facts_backstop', {
        readRevision: pUnm.revision, policyHash: 'pol-unm',
      })).toBe(true);
      const planUnm = planExtraction(pUnm.body, null, { cap: 24_000, pipeline: 'facts_backstop', emptyTail: 'skip' });
      expect(await commitExtractionPlan(engine, pUnm.id, planUnm, {
        attemptId: clUnm.attemptId, readRevision: pUnm.revision,
      })).toBe(true);
      // Expire lease -> next claim at unmRev2 preserves Cut C reconciliation instead of resetting to fresh pending.
      await engine.executeRaw(
        `UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '10 seconds' WHERE page_id = $1`,
        [pUnm.id],
      );
      const clUnm2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: unmRev2, extractableHash: pUnm.hash, policyHash: 'pol-unm', owner: 'w-unm-2',
      });
      expect(clUnm2.claimed).toBe(true);
      if (clUnm2.claimed) {
        expect(clUnm2.row.outcome).toBe('uncertain_reconciling');
        expect(clUnm2.expiredAfterDispatch).not.toBeNull();
        expect(clUnm2.row.provider_batch_ref).toBe('batch-unm-1');
        // Record ambiguous_held -> another non-body write -> hold still survives on unmanaged brain.
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: pUnm.id, readRevision: unmRev2, attemptId: clUnm2.attemptId,
          outcome: 'ambiguous_held', errorCode: 'cut_c_unm', policyHash: 'pol-unm', preserveDispatchedAt: true,
        });
      }
      const unmRev3 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [unmRev3, pUnm.id]);
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pUnm.id, readRevision: unmRev3, extractableHash: pUnm.hash,
      })).toBe(true);
      const clUnmHeld = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: unmRev3, extractableHash: pUnm.hash, policyHash: 'pol-unm', owner: 'w-unm-3',
      });
      expect(clUnmHeld.claimed).toBe(false);
      if (!clUnmHeld.claimed) expect(clUnmHeld.reason).toBe('held_ambiguous');

      // 7b. allowReconcileCutCParking + clearAuthority refuse live leases and allow parking unleased uncertain_reconciling rows.
      const pPark = await seedPage(engine, { slug: 'c12-cutc-park-guard' });
      const clPark = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pPark.id, readRevision: pPark.revision, extractableHash: pPark.hash, policyHash: 'pol-park', owner: 'w-park-1',
      });
      if (!clPark.claimed) throw new Error('expected clPark');
      expect(await markDerivedDispatchedSql(engine, pPark.id, clPark.attemptId)).toBe(true);
      // While lease is live, lease-less Cut C parking MUST refuse lease_active.
      const refusedLive = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pPark.id, readRevision: pPark.revision, outcome: 'ambiguous_held',
        policyHash: 'pol-park', errorCode: 'skipped_cut_c_permission_denied',
        preserveDispatchedAt: true, clearAuthority: true, allowReconcileCutCParking: true,
      });
      expect(refusedLive.applied).toBe(false);
      expect(refusedLive.reason).toBe('lease_active');

      // 8. Non-array result->'refused' in completed minion_jobs does not raise PG 22023 in prepareFactsBackstop.
      const pRefNull = await seedPage(engine, {
        slug: 'c12-refused-null',
        body: 'Alice Example joined Acme Example as chief engineer in December 2026 and shipped durable state.',
      });
      await markDerivedPendingSql(engine, {
        pageId: pRefNull.id, revision: pRefNull.revision, extractableHash: pRefNull.hash, policyHash: 'pol1',
      });
      await engine.executeRaw(
        `INSERT INTO minion_jobs (name, queue, status, data, result, finished_at, submission_authority)
         VALUES ('facts-absorb', 'default', 'completed', $1::text::jsonb, '{"mode":"inline","inserted":1,"refused":null}'::jsonb, now(), '{"kind":"local_cli"}'::jsonb)`,
        [JSON.stringify({ slug: pRefNull.slug, sourceId: pRefNull.sourceId, page_id: pRefNull.id, revision: pRefNull.revision })],
      );
      const snapRefNull = await engine.readPageSnapshot(pRefNull.slug, { sourceId: pRefNull.sourceId });
      const backstopStatus = await prepareFactsBackstop(
        engine,
        {
          id: randomUUID(), request_id: randomUUID(), operation: 'put_page', slug: pRefNull.slug,
          source_id: pRefNull.sourceId, state: 'preparing', authority: { remote: false }, intent: {},
        } as unknown as WriteRequest,
        {
          slug: pRefNull.slug, title: pRefNull.slug, type: 'note', compiled_truth: pRefNull.body,
          timeline: '', frontmatter: {}, tags: [], links: [],
        } as unknown as Parameters<typeof prepareFactsBackstop>[2],
        snapRefNull,
      );
      expect(backstopStatus).toEqual({ skipped: 'body_unchanged' });
    });

    test('C13: Cut C revision_changed preserves dispatch markers, advanceCoverageOnFactsFenceRewriteSql, and doctor durable_facts_coverage branches', async () => {
      // 1. Rejected revision_changed during Cut C settlement preserves dispatched_at + provider_batch_ref (zero double-extract race).
      const pRace = await seedPage(engine, { slug: 'c13-cutc-rev-race' });
      const pastLeaseIso = new Date(Date.now() - 10 * 60_000).toISOString();
      await markDerivedPendingSql(engine, {
        pageId: pRace.id, revision: pRace.revision, extractableHash: pRace.hash, policyHash: 'pol1',
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pRace.revision },
      });
      const cl1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pRace.id, readRevision: pRace.revision, owner: 'w1', leaseMs: 60_000, policyHash: 'pol1',
      });
      if (!cl1.claimed) throw new Error('expected claim 1');
      await markDerivedDispatchedSql(engine, pRace.id, cl1.attemptId, 'facts_backstop', { readRevision: pRace.revision, policyHash: 'pol1' });
      await attachDerivedProviderBatchRefSql(engine, pRace.id, cl1.attemptId, 'batch-cutc-race');
      await engine.executeRaw(
        'UPDATE page_extraction_state SET in_flight_lease_expires_at = $2::timestamptz WHERE page_id = $1',
        [pRace.id, pastLeaseIso],
      );
      const cl2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pRace.id, readRevision: pRace.revision, owner: 'w2', leaseMs: 60_000, policyHash: 'pol1',
      });
      if (!cl2.claimed) throw new Error('expected claim 2');
      expect(cl2.expiredAfterDispatch).not.toBeNull();
      // Concurrent non-body write bumps knowledge_revision rev1 -> rev2 before Worker 2 records Cut C settlement.
      const raceRev2 = randomUUID();
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [pRace.id, raceRev2]);
      await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pRace.id, readRevision: raceRev2, extractableHash: pRace.hash,
      });
      const rej = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pRace.id, attemptId: cl2.attemptId, readRevision: pRace.revision,
        outcome: 'covered_populated', extractableHash: pRace.hash, policyHash: 'pol1',
        clearProviderBatchRef: true,
      });
      expect(rej.applied).toBe(false);
      expect(rej.reason).toBe('revision_changed');
      const afterRej = await readDerivedCoverageRowSql(engine, pRace.id);
      expect(afterRej!.in_flight_attempt_id).toBeNull();
      expect(afterRej!.dispatched_at).not.toBeNull();
      expect(afterRej!.provider_batch_ref).toBe('batch-cutc-race');
      // Worker 3 claiming rev2 still observes Cut C expiredAfterDispatch instead of double-extracting.
      const cl3 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pRace.id, readRevision: raceRev2, extractableHash: pRace.hash, owner: 'w3', leaseMs: 60_000, policyHash: 'pol1',
      });
      if (!cl3.claimed) throw new Error('expected claim 3');
      expect(cl3.expiredAfterDispatch).not.toBeNull();
      expect(cl3.expiredAfterDispatch!.previousProviderBatchRef).toBe('batch-cutc-race');

      // 2. advanceCoverageOnFactsFenceRewriteSql covers inline + segmented withdrawal advances and refuses mismatches / skipped_policy.
      const pInlineW = await seedPage(engine, { slug: 'c13-inline-withdraw' });
      await markDerivedPendingSql(engine, {
        pageId: pInlineW.id, revision: pInlineW.revision, extractableHash: pInlineW.hash, policyHash: 'pol1',
      });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pInlineW.id, readRevision: pInlineW.revision, outcome: 'covered_populated',
        extractableHash: pInlineW.hash, policyHash: 'pol1',
      });
      const wRev2 = randomUUID();
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [pInlineW.id, wRev2]);
      expect(await advanceCoverageOnFactsFenceRewriteSql(engine, {
        pageId: pInlineW.id, readRevision: wRev2, previousRevision: randomUUID(),
      })).toBe(false);
      expect(await advanceCoverageOnFactsFenceRewriteSql(engine, {
        pageId: pInlineW.id, readRevision: wRev2, previousRevision: pInlineW.revision,
      })).toBe(true);
      expect((await readDerivedCoverageRowSql(engine, pInlineW.id))!.covered_revision).toBe(wRev2);
      const pSkipW = await seedPage(engine, { slug: 'c13-skip-withdraw' });
      await markDerivedPendingSql(engine, {
        pageId: pSkipW.id, revision: pSkipW.revision, extractableHash: pSkipW.hash, policyHash: 'pol1',
      });
      await clearStaleFactsAuthorityOnSkipSql(engine, {
        pageId: pSkipW.id, revision: pSkipW.revision, reason: 'opted_out',
      });
      const skipRev2 = randomUUID();
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1', [pSkipW.id, skipRev2]);
      expect(await advanceCoverageOnFactsFenceRewriteSql(engine, {
        pageId: pSkipW.id, readRevision: skipRev2, previousRevision: pSkipW.revision,
      })).toBe(false);
      const pSegW = await seedPage(engine, { slug: 'c13-seg-withdraw' });
      await engine.executeRaw("UPDATE pages SET body_storage = 'segmented', compiled_truth = NULL, timeline = NULL, body_bytes = 128, body_generation = 2 WHERE id = $1", [pSegW.id]);
      const [segWCur] = await engine.executeRaw<{ rev: string }>('SELECT knowledge_revision::text AS rev FROM pages WHERE id = $1', [pSegW.id]);
      const segWRev1 = segWCur!.rev;
      await markDerivedPendingSql(engine, {
        pageId: pSegW.id, revision: segWRev1, policyHash: 'pol1',
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segWRev1, authority_body_generation: 2 },
      });
      const segWRev2 = randomUUID();
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid, body_generation = 3 WHERE id = $1', [pSegW.id, segWRev2]);
      // Pending segmented withdrawal refuses mismatched previousBodyGeneration and advances on exact match.
      expect(await advanceCoverageOnFactsFenceRewriteSql(engine, {
        pageId: pSegW.id, readRevision: segWRev2, previousRevision: segWRev1,
        previousBodyGeneration: 1, bodyGeneration: 3,
      })).toBe(false);
      expect(await advanceCoverageOnFactsFenceRewriteSql(engine, {
        pageId: pSegW.id, readRevision: segWRev2, previousRevision: segWRev1,
        previousBodyGeneration: 2, bodyGeneration: 3,
      })).toBe(true);
      const segWAfterPending = await readDerivedCoverageRowSql(engine, pSegW.id);
      expect(segWAfterPending!.write_policy?.authority_revision).toBe(segWRev2);
      expect(segWAfterPending!.write_policy?.authority_body_generation).toBe(3);
      // Covered segmented withdrawal also advances covered_revision cleanly.
      const segRec = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pSegW.id, readRevision: segWRev2, outcome: 'covered_populated', policyHash: 'pol1',
      });
      expect(segRec.applied).toBe(true);
      const segWRev3 = randomUUID();
      await engine.executeRaw('UPDATE pages SET knowledge_revision = $2::uuid, body_generation = 4 WHERE id = $1', [pSegW.id, segWRev3]);
      expect(await advanceCoverageOnFactsFenceRewriteSql(engine, {
        pageId: pSegW.id, readRevision: segWRev3, previousRevision: segWRev2,
        previousBodyGeneration: 3, bodyGeneration: 4,
      })).toBe(true);
      expect((await readDerivedCoverageRowSql(engine, pSegW.id))!.covered_revision).toBe(segWRev3);

      // 3. Doctor facts_extraction_health durable_facts_coverage: keyed vs keyless filtering + 42501 RLS warning.
      const pDocPend = await seedPage(engine, { slug: 'c13-doc-pending' });
      await markDerivedPendingSql(engine, {
        pageId: pDocPend.id, revision: pDocPend.revision, extractableHash: pDocPend.hash, policyHash: 'pol1',
      });
      await engine.executeRaw(
        "UPDATE page_extraction_state SET first_pending_at = now() - interval '3 hours' WHERE page_id = $1",
        [pDocPend.id],
      );
      const pDocHeld = await seedPage(engine, { slug: 'c13-doc-held' });
      await markDerivedPendingSql(engine, {
        pageId: pDocHeld.id, revision: pDocHeld.revision, extractableHash: pDocHeld.hash, policyHash: 'pol1',
      });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pDocHeld.id, readRevision: pDocHeld.revision, outcome: 'ambiguous_held',
        errorCode: 'ambiguous_provider_state', policyHash: 'pol1',
      });
      try {
        await withEnv({ OPENAI_API_KEY: 'sk-test-c13-keyed' }, async () => {
          __setChatTransportForTests(async () => ({
            text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'openai:gpt-4o-mini', providerId: 'openai',
            usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          }));
          configureGateway({ env: { OPENAI_API_KEY: 'sk-test-c13-keyed' } });
          const keyedChecks = await factsExtractionEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[];
          const keyedHealth = keyedChecks.find(c => c.name === 'facts_extraction_health')!;
          expect(keyedHealth.status).toBe('warn');
          expect(keyedHealth.message).toContain('pending >1h');
          expect(keyedHealth.message).toContain('ambiguous provider held');
          expect((keyedHealth.details as { durable_facts_coverage?: unknown[] })?.durable_facts_coverage?.length).toBeGreaterThan(0);
        });

        await withEnv({ OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, XAI_API_KEY: undefined }, async () => {
          __setChatTransportForTests(null);
          resetGateway();
          const keylessChecks = await factsExtractionEntry.run({ engine, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[];
          const keylessHealth = keylessChecks.find(c => c.name === 'facts_extraction_health')!;
          expect(keylessHealth.status).toBe('warn');
          expect(keylessHealth.message).not.toContain('pending >1h');
          expect(keylessHealth.message).toContain('ambiguous provider held');
        });

        const rlsProxy = Object.assign(Object.create(Object.getPrototypeOf(engine)), engine, {
          executeRaw: async (sql: string, params?: unknown[]) => {
            if (sql.includes('page_extraction_state') && sql.includes('pending_stalled')) {
              const e = new Error('permission denied for table page_extraction_state') as Error & { code?: string };
              e.code = '42501';
              throw e;
            }
            return engine.executeRaw(sql, params);
          },
        });
        const rlsChecks = await factsExtractionEntry.run({ engine: rlsProxy, progress: { heartbeat() {} } } as unknown as DoctorContext) as Check[];
        const rlsHealth = rlsChecks.find(c => c.name === 'facts_extraction_health')!;
        expect(rlsHealth.status).toBe('warn');
        expect(rlsHealth.message).toContain('RLS denies SELECT on page_extraction_state');
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }
    });
  });
}

describe('derived-facts pre-v358 rolling-upgrade 25P02 safety (pglite)', () => {
  let preEngine: PGLiteEngine;

  beforeAll(async () => {
    preEngine = new PGLiteEngine();
    await preEngine.connect({});
    await preEngine.initSchema();
    await preEngine.executeRaw(`ALTER TABLE page_extraction_state DROP COLUMN covered_revision`);
  });

  afterAll(async () => {
    await preEngine.disconnect();
  });

  test('inTransaction coverage SQL skips cleanly on pre-v358 schema without aborting the outer transaction (no 25P02)', async () => {
    const pPre = await seedPage(preEngine, { slug: 'pre-v358-tx-page' });
    const txOk = await preEngine.transaction(async (tx) => {
      const lockedPage = { id: pPre.id, knowledgeRevision: pPre.revision, deletedAt: null };
      const marked = await markDerivedPendingSql(tx, {
        pageId: pPre.id, revision: pPre.revision, extractableHash: pPre.hash, policyHash: 'pol1',
        inTransaction: true, lockedPage,
      });
      expect(marked).toEqual({ noopAdvanced: false, held: false });
      expect(await advanceCoveredRevisionOnNonBodyWriteSql(tx, {
        pageId: pPre.id, readRevision: pPre.revision, extractableHash: pPre.hash, inTransaction: true, lockedPage,
      })).toBe(false);
      expect(await clearStaleFactsAuthorityOnSkipSql(tx, {
        pageId: pPre.id, revision: pPre.revision, reason: 'body_too_short', inTransaction: true, lockedPage,
      })).toBe(false);
      const [probe] = await tx.executeRaw<{ one: number }>('SELECT 1 AS one');
      return Number(probe?.one ?? 0);
    });
    expect(txOk).toBe(1);
  });
});
