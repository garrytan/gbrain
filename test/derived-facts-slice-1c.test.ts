/**
 * Dual-engine durable fact extraction follow-up regression & confinement suite (PGLite + PostgreSQL 16).
 *
 * Covers:
 * - Inline-only add_timeline_entry + strictly region-disjoint segmented ## Facts fence-only carry
 * - Quiescent background reconcilers (MinionWorker reconcile timer + PersistenceConsumer upkeep)
 * - Automated stranded-recovery & dead-absorb-retry coverage skip + transient budget reset
 * - Managed segmented multi-window extraction + self-fence convergence
 * - Soft-delete resurrection, held non-body retry, concurrent revision_conflict dispatch clearing,
 *   unmanaged extractable-hash continuity, PostgreSQL RLS probe, pre-v358 rolling-upgrade compaction guard,
 *   and drain/cycle reconcile error surfacing
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { waitFor } from './helpers/wait-for.ts';
import {
  __setChatTransportForTests,
  __setEmbedTransportForTests,
  configureGateway,
  resetGateway,
  type ChatResult,
} from '../src/core/ai/gateway.ts';
import { autopilotPausedMarkerPath } from '../src/core/autopilot-paths.ts';
import {
  advanceCoveredRevisionOnNonBodyWriteSql,
  claimDerivedCoverageLeaseSql,
  discoverDueDerivedPagesSql,
  hasBlockedDerivedCoverageForStrandedRetrySql,
  isDerivedCoverageBlockedForDeadRetrySql,
  isDerivedCoverageRlsHiddenSql,
  markDerivedDispatchedSql,
  markDerivedPendingSql,
  probeCutCFactsReceiptsSql,
  readDerivedCoverageRowSql,
  recordDerivedCoverageOutcomeSql,
  resetHeldDerivedCoverageForRetrySql,
} from '../src/core/engine-sql/derived-coverage.ts';
import {
  claimAndReconcileFactsAttempt,
  computeExtractableContentHash,
  computeFactsPolicyHash,
  markFactsPending,
  reconcileDueFactsPages,
} from '../src/core/facts/durable-coverage.ts';
import { buildJobContext } from '../src/core/minions/job-context.ts';
import { receiptCompactionRepair } from '../src/core/repair/receipt-compaction.ts';
import { prepareManagedFactsMutation } from '../src/core/persistence/facts-prepare.ts';
import { preparePageAdvisories } from '../src/core/persistence/page-advisories.ts';
import { runSegmentedBackstop } from '../src/core/facts/backstop-segments.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { queuePublicationEffects } from '../src/core/persistence/effect-journal.ts';
import { prepareSegmentedTimelineBackstop, readFactsBackstopJobPage } from '../src/core/persistence/effect-facts.ts';
import { compactReceipt, compactWriteReceiptsDetailed } from '../src/core/persistence/journal.ts';
import { housekeepReceipts } from '../src/core/persistence/compaction-pass.ts';
import { PersistenceConsumer } from '../src/core/persistence/consumer.ts';
import { stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { MinionQueue, retryMinionJobWithGuard } from '../src/core/minions/queue.ts';
import { JobDeferredError } from '../src/core/minions/errors.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { __setFactsReconcileIntervalForTests } from '../src/core/minions/facts-reconcile-timer.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { recoverStrandedFactsAbsorb } from '../src/core/facts/stranded-recovery.ts';
import { retryDeadFactsAbsorb, factsAbsorbWriteKey } from '../src/core/facts/dead-absorb-retry.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { runFactsDrain, __resetFactsDrainNoticesForTests } from '../src/core/facts/drain.ts';
import { runPhaseFactsDrain } from '../src/core/cycle/facts-drain.ts';
import { isEngineCapabilityRefusal } from '../src/core/engine-capability-refusal.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { initialEntryState } from '../src/core/page-body/entry-state.ts';
import { segmentString, SEGMENTER_VERSION } from '../src/core/page-body/segmenter.ts';
import { ResumableSha256 } from '../src/core/page-body/sha256-resumable.ts';
import { inspectManagedFactsBatchRefusals, prepareManagedFactsSession } from '../src/core/persistence/facts-maintenance.ts';
import { digest } from '../src/core/persistence/digest.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import { startPersistenceConsumer } from '../src/core/persistence/service.ts';
import { hostIdFor } from '../src/core/persistence/identity.ts';
import { writerStamp } from '../src/core/persistence/writer-versions.ts';

const EXTRACTABLE_BODY =
  'Project architecture note: Alice Example leads durable reliability engineering at Acme Example and shipped queue-loss recovery.';

async function ensureSource(engine: BrainEngine, sourceId = 'default', localPath: string | null = null): Promise<string> {
  const inc = randomUUID();
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, incarnation) VALUES ($1, $1, $2, $3::uuid)
     ON CONFLICT (id) DO UPDATE SET local_path = COALESCE($2, sources.local_path)`,
    [sourceId, localPath, inc],
  );
  const [row] = await engine.executeRaw<{ incarnation: string }>(`SELECT incarnation::text AS incarnation FROM sources WHERE id = $1`, [sourceId]);
  return row!.incarnation;
}

async function insertInlinePage(
  engine: BrainEngine,
  opts: { slug: string; body?: string; sourceId?: string; deletedAt?: string | null },
): Promise<{ id: number; slug: string; sourceId: string; revision: string; body: string; hash: string }> {
  const sourceId = opts.sourceId ?? 'default';
  const body = opts.body ?? EXTRACTABLE_BODY;
  const revision = randomUUID();
  await ensureSource(engine, sourceId);
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, body_storage, knowledge_revision, deleted_at)
     VALUES ($1, $2, 'note', $2, $3, 'inline', $4::uuid, $5::timestamptz)
     RETURNING id`,
    [sourceId, opts.slug, body, revision, opts.deletedAt ?? null],
  );
  return { id: Number(row!.id), slug: opts.slug, sourceId, revision, body, hash: computeExtractableContentHash(body) };
}

async function insertSegmentedPage(
  engine: BrainEngine,
  opts: { slug: string; doc: string; sourceId?: string; bodyGeneration?: number },
): Promise<{ id: number; slug: string; sourceId: string; revision: string; bodyGeneration: number }> {
  const sourceId = opts.sourceId ?? 'default';
  const revision = randomUUID();
  const bodyGeneration = opts.bodyGeneration ?? 2;
  await ensureSource(engine, sourceId);
  const chunks = segmentString(opts.doc, initialEntryState({ region: 'truth' }), {
    byteStart: 0, lineStart: 0, fenceTrust: 'trusted', end: 'eof',
  });
  const totalBytes = chunks.reduce((n, c) => n + c.bytes.length, 0);
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO pages (source_id, slug, type, title, compiled_truth, timeline, body_storage, body_bytes, body_generation, segmenter_version, body_flags, knowledge_revision)
     VALUES ($1, $2, 'note', $2, NULL, NULL, 'segmented', $3, $4, $5, '{"fence_trust":"trusted"}'::jsonb, $6::uuid)
     RETURNING id`,
    [sourceId, opts.slug, totalBytes, bodyGeneration, SEGMENTER_VERSION, revision],
  );
  const pageId = Number(row!.id);
  const hasher = new ResumableSha256();
  for (const [idx, s] of chunks.entries()) {
    hasher.update(s.bytes);
    await engine.executeRaw(
      `INSERT INTO page_segment_texts (source_id, sha256, byte_len, line_count, body)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [sourceId, s.sha256, s.bytes.length, s.lineCount, Buffer.from(s.bytes)],
    );
    await engine.executeRaw(
      `INSERT INTO page_body_manifest (
         page_id, occurrence_id, gen_from, gen_to, seq, region, source_id, sha256,
         byte_start, byte_len, line_start, line_count, cut_kind, entry_state,
         protected_regions, static_proj_bytes, static_proj_lines, hash_state
       ) VALUES (
         $1, $2, $3, NULL, $4, 'truth', $5, $6,
         $7, $8, $9, $10, $11, $12::text::jsonb,
         $13::text::jsonb, $14, $15, $16
       )`,
      [
        pageId, pageId * 100 + idx + 1, bodyGeneration, idx, sourceId, s.sha256,
        s.byteStart, s.bytes.length, s.lineStart, s.lineCount, s.cutKind,
        JSON.stringify(s.entryState), JSON.stringify(s.protectedRegions), s.bytes.length, s.lineCount,
        Buffer.from(hasher.exportState()),
      ],
    );
  }
  return { id: pageId, slug: opts.slug, sourceId, revision, bodyGeneration };
}

async function seedCommittedRequest(
  engine: BrainEngine,
  opts: {
    id?: string;
    slug: string;
    pageId: number;
    revision: string;
    sourceId?: string;
    operation?: string;
    remote?: boolean;
    principalId?: string;
  },
): Promise<{ id: string; sourceIncarnation: string; principalId: string }> {
  const id = opts.id ?? randomUUID();
  const sourceId = opts.sourceId ?? 'default';
  const sourceIncarnation = await ensureSource(engine, sourceId);
  const principalId = opts.principalId ?? randomUUID();
  const authority = {
    version: 1,
    sourceId,
    sourceIncarnation,
    principal: { kind: 'local_cli', id: principalId },
    remote: opts.remote ?? false,
    scopes: ['write'],
    slugPrefixes: null,
    databaseOnlyReason: 'no_repo_configured',
  };
  await engine.executeRaw(
    `INSERT INTO persistence_local_writers (id, lane, credential_hash, grant_ceiling)
     VALUES ($1::uuid, 'cli', $2, '{"scopes":["write"],"sourceIds":["*"]}'::jsonb)
     ON CONFLICT (id) DO NOTHING`,
    [principalId, `hash-${principalId}`],
  );
  const stamp = writerStamp({ engine });
  await engine.executeRaw(
    `INSERT INTO persistence_requests (
       id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
       slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
       admitter_version, admitter_host_id, admitter_segment_reader,
       consumer_version, consumer_host_id, consumer_segment_reader, completed_at
     ) VALUES (
       $1::uuid, $1::uuid, 'local_cli', $2, $3, $4, $5::uuid,
       $6, $7, $1, '{}'::jsonb, $8::text::jsonb, 0, 4096, 'committed', $9::text::jsonb,
       $10, $11::uuid, true, $10, $11::uuid, true, now()
     )`,
    [
      id,
      principalId,
      opts.operation ?? 'put_page',
      sourceId,
      sourceIncarnation,
      opts.slug,
      opts.pageId,
      JSON.stringify(authority),
      JSON.stringify({ revision: opts.revision, page_id: opts.pageId }),
      stamp.version,
      stamp.hostId ?? principalId,
    ],
  );
  return { id, sourceIncarnation, principalId };
}

async function resetTables(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`
    TRUNCATE TABLE
      page_extraction_state,
      page_segment_derivations,
      page_body_manifest,
      page_segment_texts,
      persistence_effects,
      persistence_requests,
      minion_jobs,
      facts,
      ingest_log,
      pages
    RESTART IDENTITY CASCADE
  `);
  await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`).catch(() => undefined);
  await engine.executeRaw(`DELETE FROM config WHERE key IN ('facts.extraction_enabled', 'facts.absorb_retry.state', 'facts.drain_state', 'sync.write_through', 'embedding_disabled')`);
}

function makeFakeJob(id: number, data: Record<string, unknown>, abort?: AbortController): MinionJobContext {
  const controller = abort ?? new AbortController();
  return {
    id,
    name: 'facts-absorb',
    queue: 'default',
    data,
    attempts_made: 0,
    max_attempts: 5,
    signal: controller.signal,
    log: () => {},
    progress: async () => {},
    updateTokens: async () => {},
    heartbeat: async () => {},
    spawn: async () => 0,
  } as unknown as MinionJobContext;
}

for (const backend of testBackends()) {
  describe(`derived-facts Slice 1c (${backend})`, () => {
    let engine: BrainEngine;
    let legacyPglite1: PGLiteEngine | null = null;
    let legacyPglite2: PGLiteEngine | null = null;
    let cleanupPg: (() => Promise<void>) | null = null;
    let adminDatabaseUrl: string | null = null;
    beforeAll(async () => {
      if (backend === 'postgres') {
        adminDatabaseUrl = requirePostgresTestDatabase();
        const iso = await isolatedPersistencePostgres(adminDatabaseUrl);
        engine = iso.engine;
        cleanupPg = iso.close;
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({});
        await pg.initSchema();
        engine = pg;
        const legacy1 = new PGLiteEngine();
        await legacy1.connect({});
        await legacy1.initSchema();
        legacyPglite1 = legacy1;
        const legacy2 = new PGLiteEngine();
        await legacy2.connect({});
        await legacy2.initSchema();
        legacyPglite2 = legacy2;
      }
    }, 120_000);

    beforeEach(async () => {
      await resetTables(engine);
      resetGateway();
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      __setFactsReconcileIntervalForTests(null);
      __resetFactsDrainNoticesForTests();
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'test-key-synthetic' } });
    });

    afterEach(() => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      __setFactsReconcileIntervalForTests(null);
      __resetFactsDrainNoticesForTests();
      resetGateway();
    });

    afterAll(async () => {
      await stopPersistenceConsumer(engine).catch(() => undefined);
      if (legacyPglite1) await legacyPglite1.disconnect().catch(() => undefined);
      if (legacyPglite2) await legacyPglite2.disconnect().catch(() => undefined);
      if (cleanupPg) await cleanupPg();
      else await engine.disconnect();
    });

    test('§1 Mandatory Entry Condition: inline add_timeline_entry advances safely; segmented add_timeline_entry & non-fence ops NEVER carry unconfined authority; segmented fence-only ops carry atomically', async () => {
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });

      // 1a. Inline page: add_timeline_entry keeps compiled_truth unchanged -> advances authority_revision.
      const inlinePage = await insertInlinePage(engine, { slug: 'inline-timeline-ok' });
      const inlineReq = await seedCommittedRequest(engine, { slug: inlinePage.slug, pageId: inlinePage.id, revision: inlinePage.revision, remote: false });
      await markFactsPending(engine, {
        pageId: inlinePage.id,
        revision: inlinePage.revision,
        compiledTruth: inlinePage.body,
        policyHash,
        authorityRequestId: inlineReq.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: inlinePage.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      const inlineRev2 = randomUUID();
      const inlineBefore = await engine.readPageSnapshot(inlinePage.slug, { sourceId: 'default' });
      await engine.executeRaw(`UPDATE pages SET timeline = '2026-12-21: New event', knowledge_revision = $2::uuid WHERE id = $1`, [inlinePage.id, inlineRev2]);
      const inlineAfter = await engine.readPageSnapshot(inlinePage.slug, { sourceId: 'default' });
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: inlineReq.id, source_id: 'default', source_incarnation: inlineReq.sourceIncarnation, worktree_id: null, slug: inlinePage.slug,
          operation: 'add_timeline_entry', authority: { remote: true } as WriteRequest['authority'],
        }, inlineAfter, {}, { observedRevision: inlinePage.revision, embeddingCurrent: true, apply: async () => ({}) }, { beforeSnapshot: inlineBefore });
      });
      const inlineCov = await readDerivedCoverageRowSql(engine, inlinePage.id);
      expect(inlineCov!.write_policy?.authority_revision).toBe(inlineRev2);
      expect(inlineCov!.authority_request_id).toBe(inlineReq.id);

      // 1b. Segmented page confinement proof:
      // Confined add_timeline_entry bumping body_generation MUST NEVER advance pending unconfined authority.
      const segPage = await insertSegmentedPage(engine, { slug: 'seg-timeline-confined', doc: 'Unconfined prose by Alice Example at Acme Example.', bodyGeneration: 2 });
      const segReq = await seedCommittedRequest(engine, { slug: segPage.slug, pageId: segPage.id, revision: segPage.revision, remote: false });
      await markFactsPending(engine, {
        pageId: segPage.id,
        revision: segPage.revision,
        compiledTruth: null,
        segmented: true,
        bodyGeneration: 2,
        policyHash,
        authorityRequestId: segReq.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segPage.revision, authority_body_generation: 2, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      const segBefore = await engine.readPageSnapshot(segPage.slug, { sourceId: 'default' });
      const segRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid, body_generation = 3 WHERE id = $1`, [segPage.id, segRev2]);
      const segAfter = await engine.readPageSnapshot(segPage.slug, { sourceId: 'default' });
      for (const disallowedOp of ['add_timeline_entry', 'put_page', 'edit_page', 'append_page', 'remember']) {
        await engine.transaction(async (tx) => {
          await queuePublicationEffects(tx, {
            id: segReq.id, source_id: 'default', source_incarnation: segReq.sourceIncarnation, worktree_id: null, slug: segPage.slug,
            operation: disallowedOp, authority: { remote: true } as WriteRequest['authority'],
          }, segAfter, {}, { observedRevision: segPage.revision, embeddingCurrent: true, apply: async () => ({}) }, { beforeSnapshot: segBefore });
        });
        const covAfterDisallowed = await readDerivedCoverageRowSql(engine, segPage.id);
        expect(covAfterDisallowed!.write_policy?.authority_revision).toBe(segPage.revision);
        expect(covAfterDisallowed!.write_policy?.authority_body_generation).toBe(2);
      }

      // 1c. Segmented page strictly region-disjoint ## Facts fence-only operations advance atomically.
      let curRev = segPage.revision;
      let curGen = 2;
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid, body_generation = $3 WHERE id = $1`, [segPage.id, curRev, curGen]);
      for (const fenceOp of ['extract_facts', 'forget_fact', 'forget', 'retire_connector_facts', 'relink_facts']) {
        const beforeSnap = await engine.readPageSnapshot(segPage.slug, { sourceId: 'default' });
        const nextRev = randomUUID();
        const nextGen = curGen + 1;
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid, body_generation = $3 WHERE id = $1`, [segPage.id, nextRev, nextGen]);
        const afterSnap = await engine.readPageSnapshot(segPage.slug, { sourceId: 'default' });
        await engine.transaction(async (tx) => {
          await queuePublicationEffects(tx, {
            id: segReq.id, source_id: 'default', source_incarnation: segReq.sourceIncarnation, worktree_id: null, slug: segPage.slug,
            operation: fenceOp, authority: { remote: false } as WriteRequest['authority'],
          }, afterSnap, {}, { observedRevision: curRev, embeddingCurrent: true, apply: async () => ({}) }, { beforeSnapshot: beforeSnap });
        });
        const covAfterFence = await readDerivedCoverageRowSql(engine, segPage.id);
        expect(covAfterFence!.write_policy?.authority_revision).toBe(nextRev);
        expect(covAfterFence!.write_policy?.authority_body_generation).toBe(nextGen);
        curRev = nextRev;
        curGen = nextGen;
      }
    });

    test('§3b Managed segmented multi-window extraction + self-fence convergence without idempotency or revision conflicts', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('sync.write_through', 'false');
      await engine.setConfig('embedding_disabled', 'true');
      await engine.setConfig('pages.segmented_storage', 'on');

      // Build a real >1 MiB segmented document (so extract_facts keeps body_storage='segmented')
      // with >10,000-char extractable text across 2 windows (first 1.06 MiB filler stays in earlier
      // occurrence or one >1.06 MiB segmented page; cap budget per page raised for test).
      await engine.setConfig('facts.page_budget_usd', '5.0');
      const window1Prose = Array.from({ length: 75 }, (_, i) => `Section A paragraph ${i}: Alice Example works at Acme Example on durable sync milestone alpha-${i}.`).join('\n');
      const window2Prose = Array.from({ length: 75 }, (_, i) => `Section B paragraph ${i}: Bob Example builds storage replication at Acme Example milestone beta-${i}.`).join('\n');
      // Place 1.06 MiB inside a protected code block so extractable prose is cleanly 2 windows (>8k chars) while total page stays > PAGE_INLINE_MAX_BYTES (1 MiB).
      const fillerBlock = `\`\`\`text\n${'x'.repeat(1_060_000)}\n\`\`\``;
      const multiWindowDoc = `---\ntype: note\ntitle: Multi Window Entity\n---\n\n# Multi Window Entity\n\n${window1Prose}\n\n${fillerBlock}\n\n${window2Prose}\n`;
      await importFromContent(engine, 'seg-multi-window-self', multiWindowDoc, { sourceId: 'default', noEmbed: true });
      const [imported] = await engine.executeRaw<{ id: number; knowledge_revision: string; body_storage: string; body_generation: number }>(
        `SELECT id, knowledge_revision::text AS knowledge_revision, body_storage, body_generation FROM pages WHERE source_id = 'default' AND slug = 'seg-multi-window-self'`,
      );
      expect(imported!.body_storage).toBe('segmented');
      const segPage = {
        id: Number(imported!.id),
        slug: 'seg-multi-window-self',
        sourceId: 'default',
        revision: imported!.knowledge_revision,
        bodyGeneration: Number(imported!.body_generation),
      };
      const req = await seedCommittedRequest(engine, { slug: segPage.slug, pageId: segPage.id, revision: segPage.revision, remote: false });
      await engine.executeRaw(`INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`);
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: segPage.id,
        revision: segPage.revision,
        compiledTruth: null,
        segmented: true,
        bodyGeneration: segPage.bodyGeneration,
        policyHash,
        authorityRequestId: req.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: segPage.revision, authority_body_generation: segPage.bodyGeneration, notability_filter: 'all', visibility: 'private', remote_write: false },
      });

      const consumer = startPersistenceConsumer(engine, { engine: backend });

      let llmCalls = 0;
      __setChatTransportForTests(async (opts): Promise<ChatResult> => {
        llmCalls++;
        const promptText = JSON.stringify(opts.messages);
        const facts = promptText.includes('Section B')
          ? [{ entity: segPage.slug, fact: 'Bob Example builds storage replication at Acme Example', kind: 'fact', confidence: 0.95, notability: 'high' }]
          : promptText.includes('Section A')
            ? [{ entity: segPage.slug, fact: 'Alice Example works at Acme Example on durable sync', kind: 'fact', confidence: 0.95, notability: 'high' }]
            : [];
        return {
          text: JSON.stringify({ facts }),
          model: 'gpt-4o-mini',
          stopReason: 'end',
          blocks: [],
          providerId: 'test',
          usage: { input_tokens: 100, output_tokens: 30, cache_read_tokens: 0, cache_creation_tokens: 0 },
        };
      });

      try {
        const handler = makeFactsAbsorbHandler(engine);
        const res = await handler(makeFakeJob(701, {
          slug: segPage.slug,
          sourceId: 'default',
          source: 'mcp:put_page',
          sessionId: `put_page:${segPage.slug}`,
          notabilityFilter: 'all',
          visibility: 'private',
          persistence_request_id: req.id,
          page_id: segPage.id,
          revision: segPage.revision,
        })) as Record<string, unknown>;

        expect(llmCalls).toBeGreaterThanOrEqual(2);
        expect(Number(res.inserted ?? 0)).toBe(2);
        expect(res.segmented_stop).toBeUndefined();

        const liveSnap = await engine.readPageSnapshot(segPage.slug, { sourceId: 'default' });
        expect(liveSnap!.revision).not.toBe(segPage.revision);
        expect(liveSnap!.page.body_storage).toBe('segmented');
        expect(liveSnap!.bodyGeneration).toBeGreaterThanOrEqual(segPage.bodyGeneration + 2);

        const cov = await readDerivedCoverageRowSql(engine, segPage.id);
        expect(cov!.outcome).toBe('covered_populated');
        expect(cov!.covered_revision).toBe(liveSnap!.revision);
        expect(cov!.in_flight_attempt_id).toBeNull();

        const storedFacts = await engine.executeRaw<{ fact: string }>(
          `SELECT fact FROM facts WHERE entity_slug = $1 AND expired_at IS NULL ORDER BY id`,
          [segPage.slug],
        );
        expect(storedFacts.length).toBe(2);

        // Negative confinement control: an external body_generation bump not from a fence-only op
        // causes prepareManagedFactsSession to fail closed with revision_conflict.
        const extRev = randomUUID();
        await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid, body_generation = body_generation + 1 WHERE id = $1`, [segPage.id, extRev]);
        await engine.executeRaw(`UPDATE persistence_brain SET enabled = true WHERE singleton = 1`);
        await expect(prepareManagedFactsSession({
          engine,
          sourceId: 'default',
          source: 'mcp:put_page',
          sessionId: `put_page:${segPage.slug}`,
          persistenceRequestId: req.id,
          segmentedWindowKey: 'ext-check:0:deadbeef',
        }, { turnText: 'External uncarried window text', pageSlug: segPage.slug })).rejects.toThrow(/superseded|revision_conflict/i);
      } finally {
        await consumer.stop();
        await stopPersistenceConsumer(engine);
      }
    });

    test('§2 Background reconcile timers (worker.ts + consumer.ts): automatic recovery + pause-marker, non-facts, non-default, and effectsPaused quiescence', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      const isolatedHome = mkdtempSync(join(tmpdir(), 'gbrain-1c-quiesce-'));

      __setFactsReconcileIntervalForTests(35);
      try {
        await withEnv({ GBRAIN_HOME: isolatedHome }, async () => {
          const pPaused = await insertInlinePage(engine, { slug: 'quiesce-paused-page' });
          await markFactsPending(engine, {
            pageId: pPaused.id, revision: pPaused.revision, compiledTruth: pPaused.body, policyHash,
            writePolicy: { origin_kind: 'mcp:put_page', notability_filter: 'all', visibility: 'private', remote_write: false },
          });
          const beforePausedRow = await readDerivedCoverageRowSql(engine, pPaused.id);

          // 2a. Autopilot/migration pause marker: BOTH worker.ts AND consumer.ts enqueue 0 jobs and make 0 coverage mutations.
          const markerPath = autopilotPausedMarkerPath();
          mkdirSync(join(isolatedHome, '.gbrain'), { recursive: true });
          writeFileSync(markerPath, 'migrating\n');

          const pausedWorker = new MinionWorker(engine, { queue: 'default', pollInterval: 40, stalledInterval: 60_000, healthCheckInterval: 0 });
          pausedWorker.register('facts-absorb', makeFactsAbsorbHandler(engine));
          const pausedRun = pausedWorker.start();
          await Bun.sleep(140);
          await pausedWorker.stop();
          await pausedRun;

          const pausedConsumer = new PersistenceConsumer(engine, { engine: backend }, async () => { throw new Error('unused'); }, {
            hostId: randomUUID(), pollMs: 25, idleMaxMs: 50, factsReconcileMs: 10, onError: () => {},
          });
          await pausedConsumer.tick();
          await pausedConsumer.stop();

          const jobsWhilePaused = await engine.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE name = 'facts-absorb'`);
          expect(jobsWhilePaused.length).toBe(0);
          const afterPausedRow = await readDerivedCoverageRowSql(engine, pPaused.id);
          expect(afterPausedRow!.updated_at).toBe(beforePausedRow!.updated_at);
          expect(afterPausedRow!.outcome).toBe('pending');

          // Remove pause marker for remaining checks.
          rmSync(markerPath, { force: true });

          // 2b. Non-facts worker AND non-default queue worker MUST NOT enqueue facts-absorb jobs.
          const nonFactsWorker = new MinionWorker(engine, { queue: 'default', pollInterval: 40, stalledInterval: 60_000, healthCheckInterval: 0 });
          nonFactsWorker.register('sync', async () => ({ ok: true }));
          const nfRun = nonFactsWorker.start();
          await Bun.sleep(120);
          await nonFactsWorker.stop();
          await nfRun;

          const otherQueueWorker = new MinionWorker(engine, { queue: 'custom-queue', pollInterval: 40, stalledInterval: 60_000, healthCheckInterval: 0 });
          otherQueueWorker.register('facts-absorb', makeFactsAbsorbHandler(engine));
          const oqRun = otherQueueWorker.start();
          await Bun.sleep(120);
          await otherQueueWorker.stop();
          await oqRun;

          const jobsAfterIsolation = await engine.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE name = 'facts-absorb'`);
          expect(jobsAfterIsolation.length).toBe(0);

          // 2c. Consumer withBackgroundEffectsPaused stays quiescent, then unpaused consumer enqueues automatically!
          const consumer = new PersistenceConsumer(engine, { engine: backend }, async () => { throw new Error('unused'); }, {
            hostId: randomUUID(), pollMs: 25, idleMaxMs: 50, factsReconcileMs: 10, onError: () => {},
          });
          await consumer.withBackgroundEffectsPaused(async () => {
            await consumer.tick();
          });
          const jobsWhileEffectsPaused = await engine.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE name = 'facts-absorb'`);
          expect(jobsWhileEffectsPaused.length).toBe(0);

          await consumer.tick();
          const maint = (consumer as unknown as { maintenanceWorker?: Promise<unknown> }).maintenanceWorker;
          if (maint) await maint;
          await consumer.stop();

          const jobsAfterConsumer = await engine.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'page_id' = $1`, [String(pPaused.id)]);
          expect(jobsAfterConsumer.length).toBe(1);

          // 2d. Full queue wipe -> MinionWorker background reconcile timer AUTOMATICALLY recovers and converges to covered_populated!
          await engine.executeRaw(`DELETE FROM minion_jobs`);
          await engine.executeRaw(`DELETE FROM persistence_effects`);
          __setChatTransportForTests(async (): Promise<ChatResult> => ({
            text: JSON.stringify({ facts: [{ entity: pPaused.slug, fact: 'Alice Example leads durable reliability engineering at Acme Example', kind: 'fact', confidence: 0.95, notability: 'high' }] }),
            model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test',
            usage: { input_tokens: 40, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 },
          }));

          const liveWorker = new MinionWorker(engine, { queue: 'default', pollInterval: 30, stalledInterval: 60_000, healthCheckInterval: 0 });
          liveWorker.register('facts-absorb', makeFactsAbsorbHandler(engine));
          const liveRun = liveWorker.start();
          try {
            await waitFor(async () => {
              const row = await readDerivedCoverageRowSql(engine, pPaused.id);
              return row?.outcome === 'covered_populated';
            }, { timeoutMs: 8_000 });
          } finally {
            await liveWorker.stop();
            await liveRun;
          }
          const finalCov = await readDerivedCoverageRowSql(engine, pPaused.id);
          expect(finalCov!.outcome).toBe('covered_populated');
          expect(finalCov!.covered_revision).toBe(pPaused.revision);
        });
      } finally {
        __setFactsReconcileIntervalForTests(null);
        rmSync(isolatedHome, { recursive: true, force: true });
      }
    });

    test('§3 Stranded recovery & dead-absorb retry skip ambiguous_held/Cut-C/covered/live-leased while dead-absorb resets transient budget_exhausted', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      const queue = new MinionQueue(engine);

      // 3a. Stranded recovery skips ambiguous_held, uncertain_reconciling, covered_populated, and live-leased.
      const cases = [
        { slug: 'stranded-ambig', state: 'ambiguous_held' },
        { slug: 'stranded-reconcile', state: 'uncertain_reconciling' },
        { slug: 'stranded-covered', state: 'covered_populated' },
        { slug: 'stranded-leased', state: 'live_lease' },
      ] as const;

      for (const c of cases) {
        const p = await insertInlinePage(engine, { slug: c.slug });
        const job = await queue.add('facts-absorb', { slug: p.slug, sourceId: 'default', page_id: p.id, revision: p.revision }, { idempotency_key: `facts-absorb:write:${randomUUID()}`, max_attempts: 1 });
        const lockTok = randomUUID();
        const claimed = await queue.claim(lockTok, 30_000, 'default', ['facts-absorb']);
        expect(claimed?.id).toBe(job.id);
        await queue.failJob(job.id, lockTok, 'writer_lock_unavailable: busy', 'dead');
        await engine.executeRaw(
          `INSERT INTO ingest_log (source_type, source_id, source_ref, summary, created_at)
           VALUES ('facts:absorb', 'default', $1, $2, now() - interval '7 seconds')`,
          [p.slug, `${WRITE_DEFERRED_UNADMITTED}: writer_lock_unavailable`],
        );

        await markFactsPending(engine, { pageId: p.id, revision: p.revision, compiledTruth: p.body, policyHash });
        if (c.state === 'ambiguous_held') {
          await engine.executeRaw(
            `UPDATE page_extraction_state SET outcome = 'ambiguous_held', last_attempted_revision = $2, dispatched_at = now() - interval '2 minutes', provider_batch_ref = 'mb-keep' WHERE page_id = $1`,
            [p.id, p.revision],
          );
        } else if (c.state === 'uncertain_reconciling') {
          await engine.executeRaw(
            `UPDATE page_extraction_state SET outcome = 'uncertain_reconciling', last_attempted_revision = $2, dispatched_at = now() - interval '2 minutes' WHERE page_id = $1`,
            [p.id, p.revision],
          );
        } else if (c.state === 'covered_populated') {
          await engine.executeRaw(
            `UPDATE page_extraction_state SET outcome = 'covered_populated', covered_revision = $2, covered_extractable_hash = $3 WHERE page_id = $1`,
            [p.id, p.revision, p.hash],
          );
        } else {
          await claimDerivedCoverageLeaseSql(engine, { pageId: p.id, readRevision: p.revision, extractableHash: p.hash, policyHash, owner: 'other-worker', leaseMs: 60_000 });
        }
      }

      const strandedReport = await recoverStrandedFactsAbsorb(engine, { dryRun: false });
      expect(strandedReport.actions.requeued).toBe(0);
      expect(strandedReport.items.every(i => i.reason === 'durable_coverage_blocked')).toBe(true);

      const ambigPage = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'stranded-ambig'`);
      const ambigCov = await readDerivedCoverageRowSql(engine, Number(ambigPage[0]!.id));
      expect(ambigCov!.outcome).toBe('ambiguous_held');
      expect(ambigCov!.dispatched_at).not.toBeNull();
      expect(ambigCov!.provider_batch_ref).toBe('mb-keep');

      // 3b. Dead-absorb retry skips ambiguous_held & Cut C rows, while unholding & resubmitting transient budget_exhausted.
      await engine.executeRaw(`DELETE FROM minion_jobs`);
      const pDeadAmbig = await insertInlinePage(engine, { slug: 'dead-retry-ambig' });
      const pDeadCutC = await insertInlinePage(engine, { slug: 'dead-retry-cutc' });
      const pDeadTransient = await insertInlinePage(engine, { slug: 'dead-retry-transient' });

      const jAmbig = await queue.add('facts-absorb', { slug: pDeadAmbig.slug, sourceId: 'default', page_id: pDeadAmbig.id, revision: pDeadAmbig.revision }, { idempotency_key: factsAbsorbWriteKey(randomUUID()) });
      const jCutC = await queue.add('facts-absorb', { slug: pDeadCutC.slug, sourceId: 'default', page_id: pDeadCutC.id, revision: pDeadCutC.revision }, { idempotency_key: factsAbsorbWriteKey(randomUUID()) });
      const jTrans = await queue.add('facts-absorb', { slug: pDeadTransient.slug, sourceId: 'default', page_id: pDeadTransient.id, revision: pDeadTransient.revision }, { idempotency_key: factsAbsorbWriteKey(randomUUID()) });
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', error_text = '[facts-extract] provider_error (model=openai:gpt-4o-mini) (cause=http_5xx 503)', finished_at = now() - interval '2 minutes' WHERE id = ANY($1::int[])`,
        [[jAmbig.id, jCutC.id, jTrans.id]],
      );

      await markFactsPending(engine, { pageId: pDeadAmbig.id, revision: pDeadAmbig.revision, compiledTruth: pDeadAmbig.body, policyHash });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET outcome = 'ambiguous_held', last_attempted_revision = $2, dispatched_at = now() - interval '2 minutes' WHERE page_id = $1`,
        [pDeadAmbig.id, pDeadAmbig.revision],
      );
      await markFactsPending(engine, { pageId: pDeadCutC.id, revision: pDeadCutC.revision, compiledTruth: pDeadCutC.body, policyHash });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET outcome = 'budget_exhausted', last_attempted_revision = $2, failure_budget_spent = 5, dispatched_at = now() - interval '2 minutes', provider_batch_ref = 'mb-cutc-dead' WHERE page_id = $1`,
        [pDeadCutC.id, pDeadCutC.revision],
      );
      await markFactsPending(engine, { pageId: pDeadTransient.id, revision: pDeadTransient.revision, compiledTruth: pDeadTransient.body, policyHash });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET outcome = 'budget_exhausted', last_attempted_revision = $2, failure_budget_spent = 5, last_error_code = 'provider_error', dispatched_at = NULL, provider_batch_ref = NULL WHERE page_id = $1`,
        [pDeadTransient.id, pDeadTransient.revision],
      );

      await engine.setConfig('facts.extraction_model', 'openai:gpt-4o-mini');
      const deadRetryRes = await withEnv({ OPENAI_API_KEY: 'sk-synthetic-test-key' }, () =>
        retryDeadFactsAbsorb(engine, { dryRun: false }),
      );
      expect(deadRetryRes.resubmitted).toBe(1);

      const jobStatuses = await engine.executeRaw<{ id: number; status: string }>(
        `SELECT id, status FROM minion_jobs WHERE id = ANY($1::int[]) ORDER BY id`,
        [[jAmbig.id, jCutC.id, jTrans.id]],
      );
      const statusById = new Map(jobStatuses.map(r => [Number(r.id), r.status]));
      expect(statusById.get(jAmbig.id)).toBe('dead');
      expect(statusById.get(jCutC.id)).toBe('dead');
      expect(statusById.get(jTrans.id)).toBe('waiting');

      expect((await readDerivedCoverageRowSql(engine, pDeadAmbig.id))!.outcome).toBe('ambiguous_held');
      expect((await readDerivedCoverageRowSql(engine, pDeadCutC.id))!.provider_batch_ref).toBe('mb-cutc-dead');
      const transCov = await readDerivedCoverageRowSql(engine, pDeadTransient.id);
      expect(transCov!.outcome).toBe('pending');
      expect(transCov!.failure_budget_spent).toBe(0);
    });

    test('resurrection reset, held non-body retry, concurrent revision_conflict dispatch clear, and unmanaged hash continuity', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });

      // A. #6042 soft-delete resurrection with identical extractable body resets covered_populated AND budget_exhausted.
      for (const priorOutcome of ['covered_populated', 'budget_exhausted'] as const) {
        const p = await insertInlinePage(engine, { slug: `resurrect-${priorOutcome}` });
        await markFactsPending(engine, { pageId: p.id, revision: p.revision, compiledTruth: p.body, policyHash });
        if (priorOutcome === 'covered_populated') {
          await engine.executeRaw(
            `UPDATE page_extraction_state SET outcome = 'covered_populated', covered_revision = $2, covered_extractable_hash = $3 WHERE page_id = $1`,
            [p.id, p.revision, p.hash],
          );
        } else {
          await engine.executeRaw(
            `UPDATE page_extraction_state SET outcome = 'budget_exhausted', last_attempted_revision = $2, failure_budget_spent = 5 WHERE page_id = $1`,
            [p.id, p.revision],
          );
        }
        await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE id = $1`, [p.id]);
        const deletedBefore = await engine.readPageSnapshot(p.slug, { sourceId: 'default', includeDeleted: true });
        const resurrectedRev = randomUUID();
        await engine.executeRaw(`UPDATE pages SET deleted_at = NULL, knowledge_revision = $2::uuid WHERE id = $1`, [p.id, resurrectedRev]);
        const liveAfter = await engine.readPageSnapshot(p.slug, { sourceId: 'default' });
        const req = await seedCommittedRequest(engine, { slug: p.slug, pageId: p.id, revision: resurrectedRev });
        const outcome: Record<string, unknown> = { facts_backstop: { queued: true } };
        await engine.transaction(async (tx) => {
          await queuePublicationEffects(tx, {
            id: req.id, source_id: 'default', source_incarnation: req.sourceIncarnation, worktree_id: null, slug: p.slug,
            operation: 'put_page', authority: { remote: false } as WriteRequest['authority'],
          }, liveAfter, outcome, { observedRevision: p.revision, apply: async () => ({}) }, { beforeSnapshot: deletedBefore });
        });
        expect((outcome.facts_backstop as { queued?: boolean }).queued).toBe(true);
        const cov = await readDerivedCoverageRowSql(engine, p.id);
        expect(cov!.outcome).toBe('pending');
        expect(cov!.covered_revision).toBeNull();
        expect(cov!.failure_budget_spent).toBe(0);
      }

      // B. Held page at R1 + non-body write R1->R2 preserves last_attempted_revision=R1,
      // stays excluded from drift discovery, and gbrain jobs retry unholds + readFactsBackstopJobPage accepts R2.
      await engine.executeRaw(`INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`);
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
      const pHeld = await insertInlinePage(engine, { slug: 'held-nonbody-retry' });
      const heldReq = await seedCommittedRequest(engine, { slug: pHeld.slug, pageId: pHeld.id, revision: pHeld.revision, remote: false });
      await engine.executeRaw(`INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`);
      await markFactsPending(engine, {
        pageId: pHeld.id, revision: pHeld.revision, compiledTruth: pHeld.body, policyHash,
        authorityRequestId: heldReq.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pHeld.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET outcome = 'budget_exhausted', last_attempted_revision = $2, failure_budget_spent = 5 WHERE page_id = $1`,
        [pHeld.id, pHeld.revision],
      );
      const queue = new MinionQueue(engine);
      const deadHeldJob = await queue.add('facts-absorb', {
        slug: pHeld.slug, sourceId: 'default', page_id: pHeld.id, revision: pHeld.revision, persistence_request_id: heldReq.id,
      });
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'dead', error_text = 'provider_error' WHERE id = $1`, [deadHeldJob.id]);

      const heldBefore = await engine.readPageSnapshot(pHeld.slug, { sourceId: 'default' });
      const heldRev2 = randomUUID();
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1`, [pHeld.id, heldRev2]);
      await engine.executeRaw(`INSERT INTO persistence_brain (singleton, enabled) VALUES (1, true) ON CONFLICT (singleton) DO UPDATE SET enabled = true`);
      const heldAfter = await engine.readPageSnapshot(pHeld.slug, { sourceId: 'default' });
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: heldReq.id, source_id: 'default', source_incarnation: heldReq.sourceIncarnation, worktree_id: null, slug: pHeld.slug,
          operation: 'add_tag', authority: { remote: false } as WriteRequest['authority'],
        }, heldAfter, {}, { observedRevision: pHeld.revision, embeddingCurrent: true, apply: async () => ({}) }, { beforeSnapshot: heldBefore });
      });

      const heldAfterTag = await readDerivedCoverageRowSql(engine, pHeld.id);
      expect(heldAfterTag!.outcome).toBe('budget_exhausted');
      expect(heldAfterTag!.last_attempted_revision).toBe(pHeld.revision);
      expect(heldAfterTag!.write_policy?.authority_revision).toBe(heldRev2);

      const driftDue = await discoverDueDerivedPagesSql(engine, { includeRevisionDrift: true });
      expect(driftDue.some(d => d.page_id === pHeld.id)).toBe(false);

      const retriedHeld = await retryMinionJobWithGuard(engine, deadHeldJob.id, undefined, { resetHeldCoverage: true });
      expect(retriedHeld).not.toBeNull();
      const unheldCov = await readDerivedCoverageRowSql(engine, pHeld.id);
      expect(unheldCov!.outcome).toBe('pending');
      expect(unheldCov!.failure_budget_spent).toBe(0);

      const jobPageCheck = await readFactsBackstopJobPage(engine, {
        slug: pHeld.slug, sourceId: 'default', page_id: pHeld.id, revision: pHeld.revision, persistence_request_id: heldReq.id,
      });
      expect('page' in jobPageCheck).toBe(true);
      if ('page' in jobPageCheck) {
        expect((jobPageCheck.page as { knowledge_revision?: string }).knowledge_revision).toBe(heldRev2);
      }
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);

      // C. Concurrent benign non-body write during active LLM call -> revision_conflict clears
      // dispatched_at when provider_batch_ref IS NULL, so next claim at R2 proceeds without false ambiguous_held;
      // refuses to clear dispatched_at if provider_batch_ref IS NOT NULL.
      const pConc = await insertInlinePage(engine, { slug: 'concurrent-nonbody-revconflict' });
      await markFactsPending(engine, {
        pageId: pConc.id, revision: pConc.revision, compiledTruth: pConc.body, policyHash,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: pConc.revision, notability_filter: 'all', visibility: 'private', remote_write: false },
      });
      const claim1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pConc.id, readRevision: pConc.revision, extractableHash: pConc.hash, policyHash, owner: 'w1',
      });
      expect(claim1.claimed).toBe(true);
      if (!claim1.claimed) throw new Error('expected claim1');
      expect(await markDerivedDispatchedSql(engine, pConc.id, claim1.attemptId, 'facts_backstop', { readRevision: pConc.revision, policyHash })).toBe(true);

      const concRev2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1`, [pConc.id, concRev2]);
      const recRes = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pConc.id, readRevision: pConc.revision, attemptId: claim1.attemptId, outcome: 'failed',
        errorCode: 'revision_conflict', policyHash, clearDispatchedOnRevisionConflict: true,
      });
      expect(recRes.applied).toBe(false);
      expect(recRes.reason).toBe('revision_changed');
      const afterConflictCov = await readDerivedCoverageRowSql(engine, pConc.id);
      expect(afterConflictCov!.dispatched_at).toBeNull();
      expect(afterConflictCov!.in_flight_attempt_id).toBeNull();
      expect(afterConflictCov!.outcome).toBe('pending');

      const claim2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pConc.id, readRevision: concRev2, extractableHash: pConc.hash, policyHash, owner: 'w2',
      });
      expect(claim2.claimed).toBe(true);
      if (claim2.claimed) expect(claim2.expiredAfterDispatch).toBeNull();

      // Guard: if provider_batch_ref is set, clearDispatchedOnRevisionConflict MUST NOT wipe dispatched_at.
      if (claim2.claimed) {
        await engine.executeRaw(
          `UPDATE page_extraction_state SET dispatched_at = now(), provider_batch_ref = 'mb-protect' WHERE page_id = $1`,
          [pConc.id],
        );
        const concRev3 = randomUUID();
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1`, [pConc.id, concRev3]);
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: pConc.id, readRevision: concRev2, attemptId: claim2.attemptId, outcome: 'failed',
          errorCode: 'revision_conflict', policyHash, clearDispatchedOnRevisionConflict: true,
        });
        const protectedCov = await readDerivedCoverageRowSql(engine, pConc.id);
        expect(protectedCov!.dispatched_at).not.toBeNull();
        expect(protectedCov!.provider_batch_ref).toBe('mb-protect');
      }

      // D. Unmanaged claim stamps authority_extractable_hash so unmanaged tag edit preserves
      // budget_exhausted AND unmanaged self-fence crash preserves Cut C dispatched_at, while prose edits reset scope.
      const pUnm = await insertInlinePage(engine, { slug: 'unmanaged-scope-continuity' });
      const uClaim1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: pUnm.revision, extractableHash: pUnm.hash, policyHash, owner: 'u1',
      });
      expect(uClaim1.claimed).toBe(true);
      if (!uClaim1.claimed) throw new Error('expected uClaim1');
      expect(uClaim1.row.write_policy?.authority_extractable_hash).toBe(pUnm.hash);
      expect(uClaim1.row.write_policy?.authority_revision).toBeUndefined();

      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pUnm.id, readRevision: pUnm.revision, attemptId: uClaim1.attemptId,
        outcome: 'budget_exhausted', policyHash, errorCode: 'provider_error', budgetDelta: 5,
      });
      const unmTagRev = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1`, [pUnm.id, unmTagRev]);
      const uClaimAfterTag = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: unmTagRev, extractableHash: pUnm.hash, policyHash, owner: 'u2',
      });
      expect(uClaimAfterTag.claimed).toBe(false);
      if (!uClaimAfterTag.claimed) expect(uClaimAfterTag.reason).toBe('held_budget_exhausted');

      // Unmanaged post-dispatch self-fence crash (R -> R_fence, same extractableHash) enters Cut C instead of wiping dispatched_at!
      await resetHeldDerivedCoverageForRetrySql(engine, { pageId: pUnm.id, mode: 'all' });
      const uClaim2 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: unmTagRev, extractableHash: pUnm.hash, policyHash, owner: 'u3', leaseMs: 1_000,
      });
      expect(uClaim2.claimed).toBe(true);
      if (!uClaim2.claimed) throw new Error('expected uClaim2');
      await markDerivedDispatchedSql(engine, pUnm.id, uClaim2.attemptId, 'facts_backstop', { readRevision: unmTagRev, policyHash });
      const unmFenceRev = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $2::uuid WHERE id = $1`, [pUnm.id, unmFenceRev]);
      await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '5 seconds' WHERE page_id = $1`, [pUnm.id]);

      const uClaimCutC = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: unmFenceRev, extractableHash: pUnm.hash, policyHash, owner: 'u4',
      });
      expect(uClaimCutC.claimed).toBe(true);
      if (uClaimCutC.claimed) {
        expect(uClaimCutC.expiredAfterDispatch).not.toBeNull();
        expect(uClaimCutC.row.outcome).toBe('uncertain_reconciling');
      }

      // Real prose edit (new extractableHash) cleanly resets scope!
      const newProse = 'Completely new prose authored by Carol Example at Beta Example.';
      const newProseRev = randomUUID();
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $2, knowledge_revision = $3::uuid WHERE id = $1`, [pUnm.id, newProse, newProseRev]);
      await engine.executeRaw(`UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '5 seconds' WHERE page_id = $1`, [pUnm.id]);
      const uClaimNewProse = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pUnm.id, readRevision: newProseRev, extractableHash: computeExtractableContentHash(newProse), policyHash, owner: 'u5',
      });
      expect(uClaimNewProse.claimed).toBe(true);
      if (uClaimNewProse.claimed) {
        expect(uClaimNewProse.expiredAfterDispatch).toBeNull();
        expect(uClaimNewProse.row.outcome).toBe('pending');
      }
    });

    test('PostgreSQL RLS doctor probe, pre-v358 rolling-upgrade compaction guard, and drain/cycle error surfacing', async () => {
      // Drain and cycle drain surface reconcileDueFactsPages errors & rethrow capability refusals.
      const failingEngine = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'executeRaw') {
            return (sql: string, params?: unknown[]) => {
              if (sql.includes('FROM page_extraction_state s')) {
                return Promise.reject(new Error('synthetic_reconcile_boom'));
              }
              return (target.executeRaw as (s: string, p?: unknown[]) => Promise<unknown>)(sql, params);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      const cycleRes = await runPhaseFactsDrain(failingEngine, { dryRun: false });
      expect(cycleRes.status).toBe('warn');
      expect(String((cycleRes.details as { durable_reconcile?: { error?: string } })?.durable_reconcile?.error ?? '')).toContain('synthetic_reconcile_boom');

      if (backend === 'pglite') {
        const drainRes = await runFactsDrain(failingEngine, { owner: 'cycle' });
        expect(drainRes.outcome).toBe('error');
        expect(drainRes.error?.reason).toBe('reconcile_failed');
      }

      const capErr = Object.assign(new Error('capability missing for test'), { code: 'engine_capability_missing' });
      const capRefusalEngine = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'executeRaw') {
            return (sql: string, params?: unknown[]) => {
              if (sql.includes('FROM page_extraction_state s')) {
                return Promise.reject(capErr);
              }
              return (target.executeRaw as (s: string, p?: unknown[]) => Promise<unknown>)(sql, params);
            };
          }
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      let caughtCap: unknown = null;
      try {
        await runPhaseFactsDrain(capRefusalEngine, { dryRun: false });
      } catch (e) {
        caughtCap = e;
      }
      expect(isEngineCapabilityRefusal(caughtCap)).toBe(true);

      // Pre-v358 rolling-upgrade compaction guard works with 0 42703 / 25P02 errors on missing v358 columns.
      if (backend === 'pglite') {
        const legacyPg = legacyPglite1!;
        const p = await insertInlinePage(legacyPg, { slug: 'legacy-compact-page' });
        const req = await seedCommittedRequest(legacyPg, { slug: p.slug, pageId: p.id, revision: p.revision });
        await legacyPg.executeRaw(
          `UPDATE persistence_requests SET completed_at = now() - interval '60 days' WHERE id = $1::uuid`,
          [req.id],
        );
        await legacyPg.executeRaw(`ALTER TABLE page_extraction_state DROP COLUMN authority_request_id, DROP COLUMN outcome`);
        const compacted = await compactWriteReceiptsDetailed(legacyPg, 1);
        expect(compacted.compacted).toBeGreaterThanOrEqual(1);
        const hk = await housekeepReceipts(legacyPg);
        expect(hk.skipped_by_reason.housekeeping_error ?? 0).toBe(0);
        const single = await compactReceipt(legacyPg, { id: req.id, principal_kind: 'local_cli', principal_id: req.principalId });
        expect('skipped' in single).toBe(true);
      } else {
        // Real PostgreSQL 16 rolling-upgrade compaction test + real PostgreSQL RLS test
        const isoLegacy = await isolatedPersistencePostgres(adminDatabaseUrl!);
        try {
          const p = await insertInlinePage(isoLegacy.engine, { slug: 'pg-legacy-compact' });
          const req = await seedCommittedRequest(isoLegacy.engine, { slug: p.slug, pageId: p.id, revision: p.revision });
          await isoLegacy.engine.executeRaw(
            `UPDATE persistence_requests SET completed_at = now() - interval '60 days' WHERE id = $1::uuid`,
            [req.id],
          );
          await isoLegacy.engine.executeRaw(`ALTER TABLE page_extraction_state DROP COLUMN authority_request_id, DROP COLUMN outcome`);
          const compacted = await compactWriteReceiptsDetailed(isoLegacy.engine, 1);
          expect(compacted.compacted).toBeGreaterThanOrEqual(1);
          const hk = await housekeepReceipts(isoLegacy.engine);
          expect(hk.skipped_by_reason.housekeeping_error ?? 0).toBe(0);
        } finally {
          await isoLegacy.close();
        }

        // Real PostgreSQL 16 RLS-hidden page_extraction_state returns [] without 42501,
        // and isDerivedCoverageRlsHiddenSql + factsExtractionEntry surface a warning!
        const roleName = `gbrain_rls_probe_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const [schemaRow] = await engine.executeRaw<{ s: string }>(`SELECT current_schema() AS s`);
        const schemaName = schemaRow!.s;
        await engine.executeRaw(`CREATE ROLE ${roleName} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
        await engine.executeRaw(`GRANT USAGE ON SCHEMA ${schemaName} TO ${roleName}`);
        await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schemaName} TO ${roleName}`);
        await engine.executeRaw(`ALTER TABLE page_extraction_state ENABLE ROW LEVEL SECURITY`);
        try {
          await engine.transaction(async (tx) => {
            await tx.executeRaw(`SET LOCAL ROLE ${roleName}`);
            const rlsCheck = await isDerivedCoverageRlsHiddenSql(tx);
            expect(rlsCheck.hidden).toBe(true);
            expect(rlsCheck.tables).toContain('page_extraction_state');

            const checks = await factsExtractionEntry.run({
              engine: tx,
              progress: { heartbeat: () => {} },
              remote: false,
              config: { engine: 'postgres' },
            } as unknown as DoctorContext);
            expect(Array.isArray(checks)).toBe(true);
            const factsCheck = (checks as Check[]).find(c => c.name === 'facts_extraction_health');
            expect(factsCheck?.status).toBe('warn');
            expect(factsCheck?.message).toContain('RLS hides SELECT rows on');
            expect(factsCheck?.message).toContain('page_extraction_state');
          });

          // Negative control: once a permissive SELECT policy covers this role, page_extraction_state clears.
          await engine.executeRaw(`CREATE POLICY rls_probe_select ON page_extraction_state FOR SELECT TO ${roleName} USING (true)`);
          await engine.transaction(async (tx) => {
            await tx.executeRaw(`SET LOCAL ROLE ${roleName}`);
            const rlsAfterPolicy = await isDerivedCoverageRlsHiddenSql(tx);
            expect(rlsAfterPolicy.tables).not.toContain('page_extraction_state');
          });
        } finally {
          await engine.executeRaw(`DROP POLICY IF EXISTS rls_probe_select ON page_extraction_state`).catch(() => undefined);
          await engine.executeRaw(`ALTER TABLE page_extraction_state DISABLE ROW LEVEL SECURITY`).catch(() => undefined);
          await engine.executeRaw(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${schemaName} FROM ${roleName}`).catch(() => undefined);
          await engine.executeRaw(`REVOKE USAGE ON SCHEMA ${schemaName} FROM ${roleName}`).catch(() => undefined);
          await engine.executeRaw(`DROP ROLE IF EXISTS ${roleName}`).catch(() => undefined);
        }
      }
    });

    test('13. same-owner retry lease takeover + Cut C managed_facts_completion receipts (queued, committed, failed, segmented exclusion)', async () => {
      const p = await insertInlinePage(engine, { slug: 'notes/cutc-managed' });
      const req = await seedCommittedRequest(engine, { slug: p.slug, pageId: p.id, revision: p.revision });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: p.id,
        revision: p.revision,
        compiledTruth: p.body,
        policyHash,
        authorityRequestId: req.id,
      });

      const first = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug,
        readRevision: p.revision, extractableHash: p.hash, policyHash,
        segmented: false, bodySha256: null, owner: 'job:42', leaseMs: 300_000,
        authorityRequestId: req.id,
      });
      expect(first.action).toBe('proceed');
      const attempt1 = first.action === 'proceed' ? first.attemptId : '';

      // Different owner or non-retry (allowSameOwnerTakeover=false) stays blocked by live lease.
      const foreign = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug,
        readRevision: p.revision, extractableHash: p.hash, policyHash,
        segmented: false, bodySha256: null, owner: 'job:99', leaseMs: 300_000,
        allowSameOwnerTakeover: true, authorityRequestId: req.id,
      });
      expect(foreign.action).toBe('skip_lease_active');

      const nonRetry = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug,
        readRevision: p.revision, extractableHash: p.hash, policyHash,
        segmented: false, bodySha256: null, owner: 'job:42', leaseMs: 300_000,
        allowSameOwnerTakeover: false, authorityRequestId: req.id,
      });
      expect(nonRetry.action).toBe('skip_lease_active');

      // Mark attempt1 dispatched, then simulate crash after admitting __managed_facts_complete__ (still queued).
      expect(await markDerivedDispatchedSql(engine, p.id, attempt1)).toBe(true);
      const stamp = writerStamp({ engine });
      const compId = randomUUID();
      const compReqId = randomUUID();
      const authJson = JSON.stringify({
        version: 1, sourceId: p.sourceId, sourceIncarnation: req.sourceIncarnation,
        principal: { kind: 'local_cli', id: req.principalId }, remote: false, scopes: ['write'], slugPrefixes: null,
      });
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state,
           admitter_version, admitter_host_id, admitter_segment_reader
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'queued',
           $8, $9::uuid, true
         )`,
        [
          compId, compReqId, req.principalId, p.sourceId, req.sourceIncarnation,
          JSON.stringify({
            kind: 'managed_facts_complete',
            batchKey: 'bk-cutc-1',
            inputDigest: 'id-cutc-1',
            origin: { slug: p.slug, pageId: p.id, revision: p.revision },
            originalRequestId: req.id,
            children: [],
          }),
          authJson, stamp.version, stamp.hostId ?? req.principalId,
        ],
      );

      // Same-owner retry takes over the live lease, sees queued completion -> defers (0 budget spent, 5s delay).
      const whileQueued = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug,
        readRevision: p.revision, extractableHash: p.hash, policyHash,
        segmented: false, bodySha256: null, owner: 'job:42', leaseMs: 300_000,
        allowSameOwnerTakeover: true, authorityRequestId: req.id,
      });
      expect(whileQueued.action).toBe('wait_remote_batch');
      if (whileQueued.action === 'wait_remote_batch') expect(whileQueued.retryDelayMs).toBe(5_000);
      // Stale attempt1 is fenced out.
      expect(await markDerivedDispatchedSql(engine, p.id, attempt1)).toBe(false);

      // Consumer drains and commits __managed_facts_complete__.
      await engine.executeRaw(
        `UPDATE persistence_requests SET state = 'committed', outcome = '{"status":"completed","entity_requests":2}'::jsonb, completed_at = now() WHERE id = $1::uuid`,
        [compId],
      );
      const afterCommit = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug,
        readRevision: p.revision, extractableHash: p.hash, policyHash,
        segmented: false, bodySha256: null, owner: 'job:42', leaseMs: 300_000,
        allowSameOwnerTakeover: true, authorityRequestId: req.id,
      });
      expect(afterCommit).toEqual({ action: 'settled_from_receipt', matchedCount: 2 });
      const cov = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(cov?.outcome).toBe('covered_populated');
      expect(cov?.covered_revision).toBe(p.revision);

      // Failed completion row or segmented window completion MUST NOT falsely report landed.
      const pFail = await insertInlinePage(engine, { slug: 'notes/cutc-failed' });
      const reqFail = await seedCommittedRequest(engine, { slug: pFail.slug, pageId: pFail.id, revision: pFail.revision });
      const failDispatchedAt = new Date(Date.now() - 5_000).toISOString();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'failed', 'revision_conflict',
           $8, $9::uuid, true, now()
         )`,
        [
          randomUUID(), randomUUID(), reqFail.principalId, pFail.sourceId, reqFail.sourceIncarnation,
          JSON.stringify({
            kind: 'managed_facts_complete', batchKey: 'bk-fail', inputDigest: 'id-fail',
            origin: { slug: pFail.slug, pageId: pFail.id, revision: pFail.revision },
            originalRequestId: reqFail.id, children: [],
          }),
          authJson, stamp.version, stamp.hostId ?? reqFail.principalId,
        ],
      );
      const failProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: pFail.id, sourceId: pFail.sourceId, slug: pFail.slug,
        readRevision: pFail.revision, dispatchedAt: failDispatchedAt,
        authorityRequestId: reqFail.id, segmented: false,
      });
      expect(failProbe.landed).toBe(false);
      expect(failProbe.inProgress).toBe(false);

      const segWinId = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"completed","entity_requests":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          segWinId, randomUUID(), reqFail.principalId, pFail.sourceId, reqFail.sourceIncarnation,
          JSON.stringify({
            kind: 'managed_facts_complete', batchKey: 'bk-seg-win1', inputDigest: 'id-seg-win1',
            origin: { slug: pFail.slug, pageId: pFail.id, revision: pFail.revision },
            originalRequestId: reqFail.id, segmentedWindowKey: 'win-1', children: [],
          }),
          authJson, stamp.version, stamp.hostId ?? reqFail.principalId,
        ],
      );
      const segProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: pFail.id, sourceId: pFail.sourceId, slug: pFail.slug,
        readRevision: pFail.revision, dispatchedAt: failDispatchedAt,
        authorityRequestId: reqFail.id, segmented: false,
      });
      expect(segProbe.landed).toBe(false);
    });

    test('14. inspectManagedFactsBatchRefusals discovers segmented per-window batches and follow-up retry resolution', async () => {
      const seg = await insertSegmentedPage(engine, { slug: 'notes/seg-doctor-refusal', doc: '## Body\n\nAlice Example and Bob Example collaborated on segmented extraction.\n' });
      const orig = await seedCommittedRequest(engine, { slug: seg.slug, pageId: seg.id, revision: seg.revision });
      const principal = { kind: 'local_cli' as const, id: orig.principalId };
      const stamp = writerStamp({ engine });
      const authJson = JSON.stringify({
        version: 1, sourceId: seg.sourceId, sourceIncarnation: orig.sourceIncarnation,
        principal, remote: false, scopes: ['write'], slugPrefixes: null,
      });
      const reqIdFor = (batchKey: string, slug: string): string => {
        const hex = digest([batchKey, slug]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };
      const insertBatch = async (opts: {
        windowKey: string;
        batchKey: string;
        entitySlug: string;
        entityState: 'committed' | 'failed';
        errorCode?: string | null;
      }) => {
        const entityId = randomUUID();
        const compId = randomUUID();
        const entityReqId = reqIdFor(opts.batchKey, opts.entitySlug);
        const compReqId = reqIdFor(opts.batchKey, '__managed_facts_complete__');
        await engine.executeRaw(
          `INSERT INTO persistence_requests (
             id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
             slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code, error_message,
             admitter_version, admitter_host_id, admitter_segment_reader, completed_at
           ) VALUES (
             $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
             $6, NULL, $1, $7::text::jsonb, $8::text::jsonb, 0, 4096, $9, $10, $11,
             $12, $13::uuid, true, now()
           )`,
          [
            entityId, entityReqId, orig.principalId, seg.sourceId, orig.sourceIncarnation,
            opts.entitySlug,
            JSON.stringify({ kind: 'managed_facts_entity', batchKey: opts.batchKey, inputDigest: `in-${opts.windowKey}`, origin: { slug: seg.slug, pageId: seg.id, revision: seg.revision }, originalRequestId: orig.id, facts: [] }),
            authJson, opts.entityState, opts.errorCode ?? null,
            opts.entityState === 'failed' ? 'The canonical file contains an uncoordinated local edit.' : null,
            stamp.version, stamp.hostId ?? orig.principalId,
          ],
        );
        await engine.executeRaw(
          `INSERT INTO persistence_requests (
             id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
             slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code,
             admitter_version, admitter_host_id, admitter_segment_reader, completed_at
           ) VALUES (
             $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
             '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, $8, $9,
             $10, $11::uuid, true, now()
           )`,
          [
            compId, compReqId, orig.principalId, seg.sourceId, orig.sourceIncarnation,
            JSON.stringify({ kind: 'managed_facts_complete', batchKey: opts.batchKey, inputDigest: `in-${opts.windowKey}`, origin: { slug: seg.slug, pageId: seg.id, revision: seg.revision }, originalRequestId: orig.id, segmentedWindowKey: opts.windowKey, children: [entityId] }),
            authJson, opts.entityState === 'committed' ? 'committed' : 'failed',
            opts.entityState === 'committed' ? null : 'revision_conflict',
            stamp.version, stamp.hostId ?? orig.principalId,
          ],
        );
      };

      const win1Root = digest(['managed-facts-v1', principal, orig.sourceIncarnation, `${orig.id}:window:win-1`]);
      const win2Root = digest(['managed-facts-v1', principal, orig.sourceIncarnation, `${orig.id}:window:win-2`]);
      await insertBatch({ windowKey: 'win-1', batchKey: win1Root, entitySlug: 'people/alice-example', entityState: 'failed', errorCode: 'source_changed' });
      await insertBatch({ windowKey: 'win-2', batchKey: win2Root, entitySlug: 'people/bob-example', entityState: 'committed' });

      const beforeRetry = await inspectManagedFactsBatchRefusals(engine, orig.id);
      expect(beforeRetry).not.toBeNull();
      expect(beforeRetry!.resolved).toBe(false);
      expect(beforeRetry!.destinations.map(d => d.target_slug)).toEqual(['people/alice-example']);

      // Follow-up file-refusal-retry on window 1 commits, but page_extraction_state is NOT terminally covered yet
      // -> fail closed (null) so unattempted/incomplete windows never report resolved.
      const win1FollowUp = digest([win1Root, 'file-refusal-retry', 1]);
      await insertBatch({ windowKey: 'win-1', batchKey: win1FollowUp, entitySlug: 'people/alice-example', entityState: 'committed' });
      expect(await inspectManagedFactsBatchRefusals(engine, orig.id)).toBeNull();

      // Once durable coverage confirms terminal coverage for this write, segmented refusals resolve cleanly.
      await markFactsPending(engine, {
        pageId: seg.id,
        revision: seg.revision,
        compiledTruth: null,
        segmented: true,
        bodyGeneration: seg.bodyGeneration,
        policyHash: computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' }),
        authorityRequestId: orig.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: seg.revision, authority_body_generation: seg.bodyGeneration },
      });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: seg.id,
        pipeline: 'facts_backstop',
        readRevision: seg.revision,
        outcome: 'covered_populated',
        policyHash: computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' }),
      });
      const afterRetry = await inspectManagedFactsBatchRefusals(engine, orig.id);
      expect(afterRetry).toEqual({ resolved: true, destinations: [] });

      // Non-segmented entity-moved-retry completion WITHOUT segmentedWindowKey MUST NOT trigger segmented fallback.
      const pNonSeg = await insertInlinePage(engine, { slug: 'notes/nonseg-retry-only' });
      const origNonSeg = await seedCommittedRequest(engine, { slug: pNonSeg.slug, pageId: pNonSeg.id, revision: pNonSeg.revision });
      const nonSegRootKey = digest(['managed-facts-v1', { kind: 'local_cli', id: origNonSeg.principalId }, origNonSeg.sourceIncarnation, origNonSeg.id]);
      const nonSegMovedKey = digest([nonSegRootKey, 'entity-moved-retry', 1]);
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"completed","entity_requests":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          randomUUID(), reqIdFor(nonSegMovedKey, '__managed_facts_complete__'), origNonSeg.principalId, pNonSeg.sourceId, origNonSeg.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: nonSegMovedKey, inputDigest: 'in-ns', origin: { slug: pNonSeg.slug, pageId: pNonSeg.id, revision: pNonSeg.revision }, originalRequestId: origNonSeg.id, children: [] }),
          authJson, stamp.version, stamp.hostId ?? origNonSeg.principalId,
        ],
      );
      expect(await inspectManagedFactsBatchRefusals(engine, origNonSeg.id)).toBeNull();
    });

    test('15. Cut C real stall/reclaim invariants: attempts_started takeover, stale attempt blocked, foreign owner blocked, committed receipt 0 LLM calls', async () => {
      const p = await insertInlinePage(engine, { slug: 'notes/cutc-stall-invariants' });
      const req = await seedCommittedRequest(engine, { slug: p.slug, pageId: p.id, revision: p.revision });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: p.id, revision: p.revision, compiledTruth: p.body, policyHash,
        authorityRequestId: req.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: p.revision, notability_filter: 'all', visibility: 'private' },
      });

      const queue = new MinionQueue(engine);
      const job = await queue.add('facts-absorb', {
        slug: p.slug, sourceId: p.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${p.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: p.id, revision: p.revision, persistence_request_id: req.id,
      }, { queue: 'default', max_attempts: 5 });

      // Attempt 1 claims job (attempts_started=1, attempts_made=0), claims durable lease, and marks LLM dispatched.
      const claimed1 = await queue.claim('worker-1', 60_000, 'default', ['facts-absorb']);
      expect(claimed1?.id).toBe(job.id);
      expect(claimed1?.attempts_started).toBe(1);
      expect(claimed1?.attempts_made).toBe(0);

      const attempt1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision,
        extractableHash: p.hash, policyHash, owner: `job:${job.id}`, leaseMs: 300_000,
      });
      expect(attempt1.claimed).toBe(true);
      if (!attempt1.claimed) throw new Error('expected claim');
      expect(await markDerivedDispatchedSql(engine, p.id, attempt1.attemptId, 'facts_backstop', { readRevision: p.revision, policyHash })).toBe(true);

      // Invariant B: foreign owner is excluded even with allowSameOwnerTakeover=true while lease is live.
      const foreignClaim = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug, readRevision: p.revision,
        extractableHash: p.hash, policyHash, segmented: false, bodySha256: null,
        owner: `job:${job.id + 999}`, leaseMs: 300_000, allowSameOwnerTakeover: true, authorityRequestId: req.id,
      });
      expect(foreignClaim).toEqual({ action: 'skip_lease_active' });

      // Simulate worker crash + MinionQueue.handleStalled(): job requeues with attempts_made=0!
      await engine.executeRaw(`UPDATE minion_jobs SET lock_until = now() - interval '10 seconds' WHERE id = $1`, [job.id]);
      const stalled = await queue.handleStalled(0);
      expect(stalled.requeued.map(j => j.id)).toContain(job.id);

      // Commit the managed completion receipt before attempt 2 reclaims the job.
      const stamp = writerStamp({ engine });
      const authJson = JSON.stringify({
        version: 1, sourceId: p.sourceId, sourceIncarnation: req.sourceIncarnation,
        principal: { kind: 'local_cli', id: req.principalId }, remote: false, scopes: ['write'], slugPrefixes: null,
      });
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"completed","entity_requests":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          randomUUID(), randomUUID(), req.principalId, p.sourceId, req.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: 'bk-stall-ok', inputDigest: 'in-stall', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: req.id, children: [] }),
          authJson, stamp.version, stamp.hostId ?? req.principalId,
        ],
      );

      // Re-claim job: attempts_made is STILL 0, attempts_started is 2!
      const claimed2 = await queue.claim('worker-2', 60_000, 'default', ['facts-absorb']);
      expect(claimed2?.id).toBe(job.id);
      expect(claimed2?.attempts_made).toBe(0);
      expect(claimed2?.attempts_started).toBe(2);

      let llmCalls = 0;
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'sk-test' } });
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        llmCalls++;
        return {
          text: JSON.stringify({ facts: [] }),
          blocks: [],
          stopReason: 'end',
          usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
          model: 'gpt-4o-mini',
          providerId: 'openai',
        };
      });

      // Invariant C: makeFactsAbsorbHandler detects attempts_started > 1, immediately takes over same-owner lease,
      // settles from committed receipt, and performs 0 LLM calls.
      const ac = new AbortController();
      const ctx2 = buildJobContext(engine, queue, claimed2!, claimed2!.lock_token!, ac.signal, ac.signal);
      const handler = makeFactsAbsorbHandler(engine);
      const res2 = await handler(ctx2);
      expect(res2).toMatchObject({ skipped: 'settled_from_receipt', slug: p.slug });
      expect(llmCalls).toBe(0);

      // Invariant A: stale attempt 1 CANNOT commit or overwrite durable coverage after takeover/settlement.
      const staleCommit = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision,
        attemptId: attempt1.attemptId, outcome: 'failed', errorCode: 'stale_crash',
        policyHash, budgetDelta: 1,
      });
      expect(staleCommit).toEqual({ applied: false, outcome: 'failed', reason: 'attempt_mismatch' });
      const finalCov = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(finalCov?.outcome).toBe('covered_populated');
    });

    test('16. Cut C probe isolates non-origin sweeps and refuses partial entity-moved-retry without full batch resolution', async () => {
      const p = await insertInlinePage(engine, { slug: 'notes/cutc-partial-retry' });
      const orig = await seedCommittedRequest(engine, { slug: p.slug, pageId: p.id, revision: p.revision });
      const principal = { kind: 'local_cli' as const, id: orig.principalId };
      const stamp = writerStamp({ engine });
      const authJson = JSON.stringify({
        version: 1, sourceId: p.sourceId, sourceIncarnation: orig.sourceIncarnation,
        principal, remote: false, scopes: ['write'], slugPrefixes: null,
      });
      const dispatchedAt = new Date(Date.now() - 5_000).toISOString();

      // 1. Unrelated sweep completion (originalRequestId = null) MUST NOT satisfy an authority-bound Cut C probe.
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"completed","entity_requests":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          randomUUID(), randomUUID(), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: 'bk-sweep-unrelated', inputDigest: 'in-sweep', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, children: [] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );
      const isolatedProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug, readRevision: p.revision,
        dispatchedAt, authorityRequestId: orig.id, segmented: false,
      });
      expect(isolatedProbe.landed).toBe(false);

      // 2. Failed root batch (dest A permission_denied, dest B revision_conflict) + committed partial entity-moved-retry (dest B only)
      // MUST NOT settle as landed; claimAndReconcileFactsAttempt verifies via inspectManagedFactsBatchRefusals and parks held_ambiguous.
      const reqIdFor = (batchKey: string, slug: string): string => {
        const hex = digest([batchKey, slug]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };
      const rootKey = digest(['managed-facts-v1', principal, orig.sourceIncarnation, orig.id]);
      const entA = randomUUID();
      const entB = randomUUID();
      const rootComp = randomUUID();
      for (const [id, slug, code] of [[entA, 'people/alice-example', 'permission_denied'], [entB, 'people/bob-example', 'revision_conflict']] as const) {
        await engine.executeRaw(
          `INSERT INTO persistence_requests (
             id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
             slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code,
             admitter_version, admitter_host_id, admitter_segment_reader, completed_at
           ) VALUES (
             $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
             $6, NULL, $1, $7::text::jsonb, $8::text::jsonb, 0, 4096, 'failed', $9,
             $10, $11::uuid, true, now()
           )`,
          [
            id, reqIdFor(rootKey, slug), orig.principalId, p.sourceId, orig.sourceIncarnation, slug,
            JSON.stringify({ kind: 'managed_facts_entity', batchKey: rootKey, inputDigest: 'in-root', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, facts: [] }),
            authJson, code, stamp.version, stamp.hostId ?? orig.principalId,
          ],
        );
      }
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'failed', 'revision_conflict',
           $8, $9::uuid, true, now()
         )`,
        [
          rootComp, reqIdFor(rootKey, '__managed_facts_complete__'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: rootKey, inputDigest: 'in-root', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, children: [entA, entB] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );
      const retryKey = digest([rootKey, 'entity-moved-retry', 1]);
      const retryEntB = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           'people/bob-example', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"inserted":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          retryEntB, reqIdFor(retryKey, 'people/bob-example'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_entity', batchKey: retryKey, inputDigest: 'in-root', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, facts: [] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"completed","entity_requests":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          randomUUID(), reqIdFor(retryKey, '__managed_facts_complete__'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: retryKey, inputDigest: 'in-root', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, children: [retryEntB] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );

      const partialProbe = await probeCutCFactsReceiptsSql(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug, readRevision: p.revision,
        dispatchedAt, authorityRequestId: orig.id, segmented: false,
      });
      expect(partialProbe.landed).toBe(false);
      expect(partialProbe.needsBatchChainVerification).toBe(true);

      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: p.id, revision: p.revision, compiledTruth: p.body, policyHash,
        authorityRequestId: orig.id, writePolicy: { origin_kind: 'mcp:put_page', authority_revision: p.revision },
      });
      const c1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision, extractableHash: p.hash, policyHash, owner: 'job:55', leaseMs: 300_000,
      });
      if (!c1.claimed) throw new Error('expected claim');
      await markDerivedDispatchedSql(engine, p.id, c1.attemptId, 'facts_backstop', { readRevision: p.revision, policyHash });

      const partialAction = await claimAndReconcileFactsAttempt(engine, {
        pageId: p.id, sourceId: p.sourceId, slug: p.slug, readRevision: p.revision,
        extractableHash: p.hash, policyHash, segmented: false, bodySha256: null,
        owner: 'job:55', leaseMs: 300_000, allowSameOwnerTakeover: true, authorityRequestId: orig.id,
      });
      expect(partialAction).toEqual({ action: 'held_ambiguous' });
    });

    test('17. pre-v358 schema guards inside active transactions prevent 25P02 aborts and guard receiptCompactionRepair', async () => {
      const p = await insertInlinePage(engine, { slug: 'notes/pre-v358-tx-safe' });
      // Exercise a genuinely pre-v358 database (page_extraction_state absent) on BOTH PGLite and PostgreSQL 16.
      let legacyEngine: BrainEngine;
      let closeLegacy: () => Promise<void>;
      if (backend === 'pglite') {
        legacyEngine = legacyPglite2!;
        closeLegacy = async () => {};
      } else {
        const iso = await isolatedPersistencePostgres(adminDatabaseUrl!);
        legacyEngine = iso.engine;
        closeLegacy = iso.close;
      }
      try {
        await legacyEngine.executeRaw('DROP TABLE IF EXISTS page_extraction_state');
        const txResult = await legacyEngine.transaction(async (tx) => {
          const b1 = await hasBlockedDerivedCoverageForStrandedRetrySql(tx, p.id, p.revision);
          const b2 = await isDerivedCoverageBlockedForDeadRetrySql(tx, { pageId: p.id }, p.revision);
          const r1 = await resetHeldDerivedCoverageForRetrySql(tx, { pageId: p.id, expectedRevision: p.revision });
          const [alive] = await tx.executeRaw<{ ok: number }>('SELECT 1 AS ok');
          return { b1, b2, r1, ok: alive?.ok };
        });
        expect(txResult).toEqual({ b1: false, b2: false, r1: 0, ok: 1 });
        const plan = await receiptCompactionRepair.plan(legacyEngine, { brain_id: 'b-test', source_ids: [] }, null, { apply: false, olderThan: '1h', force: true });
        expect(Array.isArray(plan.items)).toBe(true);
      } finally {
        await closeLegacy();
      }
    });

    test('17b. unmanaged recovery queues only the text its mark recorded, inline and segmented, and keeps a mark left while it scanned (#13320)', async () => {
      const writePolicy = { origin_kind: 'sync:import', notability_filter: 'all' as const, visibility: 'private', remote_write: false, session_key: 'sync' };
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'sync:import' });
      const jobsFor = async (pageId: number) => Number((await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'facts-absorb' AND data->>'page_id' = $1::text`, [String(pageId)]))[0]!.n);
      const seg = await insertSegmentedPage(engine, { slug: 'notes/marked-segmented', doc: EXTRACTABLE_BODY, bodyGeneration: 2 });
      const segChanged = await insertSegmentedPage(engine, { slug: 'notes/marked-segmented-changed', doc: EXTRACTABLE_BODY, bodyGeneration: 3 });
      for (const page of [seg, segChanged]) {
        await markFactsPending(engine, { pageId: page.id, revision: page.revision, compiledTruth: null, segmented: true, bodyGeneration: 2, policyHash, writePolicy });
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [randomUUID(), page.id]);
      }
      const inline = await insertInlinePage(engine, { slug: 'notes/marked-inline' });
      await markFactsPending(engine, { pageId: inline.id, revision: inline.revision, compiledTruth: inline.body, policyHash, writePolicy });
      // The lost job had already sent the old text when its worker died, so the row also carries an unsettled dispatch.
      await engine.executeRaw(`UPDATE page_extraction_state SET dispatched_at = now() - interval '1 hour', last_attempted_revision = $1 WHERE page_id = $2`, [inline.revision, inline.id]);
      // An older version left this row when its wider scan failed on an imported page.
      const imported = await insertInlinePage(engine, { slug: 'notes/imported-never-marked' });
      await recordDerivedCoverageOutcomeSql(engine, { pageId: imported.id, pipeline: 'facts_backstop', readRevision: imported.revision, outcome: 'deferred', errorCode: 'reconcile_Error', budgetDelta: 0 });
      const r2 = randomUUID();
      const body2 = `${EXTRACTABLE_BODY}\n\nAlice Example now also leads the second team at Acme Example.`;
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid, compiled_truth = $2 WHERE id = $3`, [r2, body2, inline.id]);

      // A sync that has written the new text marks it only after this pass has read the page's old mark.
      const marksLate = new Proxy(engine, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== 'readPageSnapshot') return value.bind(target);
          return async (slug: string, opts: { sourceId?: string }) => {
            const snap = await target.readPageSnapshot(slug, opts);
            if (slug === inline.slug) await markFactsPending(target, { pageId: inline.id, revision: r2, compiledTruth: body2, policyHash, writePolicy });
            return snap;
          };
        },
      }) as BrainEngine;
      expect(await reconcileDueFactsPages(marksLate, { limit: 20 })).toMatchObject({ enqueued: 1, skippedPolicy: 3, errors: 0 });
      expect([await jobsFor(seg.id), await jobsFor(segChanged.id), await jobsFor(inline.id), await jobsFor(imported.id)]).toEqual([1, 0, 0, 0]);
      expect((await readDerivedCoverageRowSql(engine, segChanged.id, 'facts_backstop'))?.outcome).toBe('skipped_policy');
      expect((await readDerivedCoverageRowSql(engine, inline.id, 'facts_backstop'))?.outcome).toBe('pending');

      expect(await reconcileDueFactsPages(engine, { limit: 20 })).toMatchObject({ enqueued: 1, skippedPolicy: 0 });
      expect(await jobsFor(inline.id)).toBe(1);
    });

    test('17c. text swapped in behind an unmanaged recovery is never sent, and a failed check leaves the mark and the old dispatch alone (#13320)', async () => {
      let chats = 0;
      __setChatTransportForTests(async (): Promise<ChatResult> => {
        chats++;
        return { text: '{"facts":[]}', model: 'gpt-4o-mini', stopReason: 'end', blocks: [], providerId: 'test', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
      });
      const writePolicy = { origin_kind: 'sync:import', notability_filter: 'all' as const, visibility: 'private', remote_write: false, session_key: 'sync' };
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'sync:import' });
      const body2 = `${EXTRACTABLE_BODY}\n\nAlice Example now also leads the second team at Acme Example.`;
      const handler = makeFactsAbsorbHandler(engine);
      const jobs = () => engine.executeRaw<{ id: number; data: Record<string, unknown> }>(`SELECT id, data FROM minion_jobs WHERE name = 'facts-absorb' ORDER BY id`);
      const run = async () => {
        const out: unknown[] = [];
        for (const j of await jobs()) {
          const signal = new AbortController().signal;
          out.push(await handler({
            id: Number(j.id), name: 'facts-absorb', data: typeof j.data === 'string' ? JSON.parse(j.data) : j.data, attempts_made: 0, idempotency_key: null,
            signal, deadlineAtMs: null, shutdownSignal: signal, updateProgress: async () => {}, updateTokens: async () => {}, log: async () => {}, isActive: async () => true, readInbox: async () => [],
          }));
        }
        await engine.executeRaw(`DELETE FROM minion_jobs`);
        return out;
      };
      const swap = async (pageId: number) => {
        const revision = randomUUID();
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid, compiled_truth = $2 WHERE id = $3`, [revision, body2, pageId]);
        return revision;
      };

      const swapped = await insertInlinePage(engine, { slug: 'notes/swapped-after-the-check' });
      await markFactsPending(engine, { pageId: swapped.id, revision: swapped.revision, compiledTruth: swapped.body, policyHash, writePolicy });
      const swapsLate = new Proxy(engine, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== 'readPageSnapshot') return value.bind(target);
          return async (slug: string, opts: { sourceId?: string }) => {
            const snap = await target.readPageSnapshot(slug, opts);
            await swap(swapped.id);
            return snap;
          };
        },
      }) as BrainEngine;
      expect(await reconcileDueFactsPages(swapsLate, { limit: 20 })).toMatchObject({ enqueued: 1, errors: 0 });
      expect(await run()).toMatchObject([{ skipped: 'superseded' }]);
      expect(await reconcileDueFactsPages(engine, { limit: 20 })).toMatchObject({ enqueued: 0, skippedPolicy: 1 });
      expect(chats).toBe(0);

      const failed = await insertInlinePage(engine, { slug: 'notes/check-failed-once' });
      await markFactsPending(engine, { pageId: failed.id, revision: failed.revision, compiledTruth: failed.body, policyHash, writePolicy });
      await engine.executeRaw(`UPDATE page_extraction_state SET dispatched_at = now() - interval '1 hour', last_attempted_revision = $1 WHERE page_id = $2`, [failed.revision, failed.id]);
      const r2 = await swap(failed.id);
      const failsOnce = new Proxy(engine, {
        get(target, prop) {
          const value = Reflect.get(target, prop, target);
          if (typeof value !== 'function') return value;
          if (prop !== 'executeRaw') return value.bind(target);
          return async (sql: string, params?: unknown[]) => {
            if (sql.startsWith('SELECT compiled_truth, timeline FROM pages')) throw new Error('connection reset');
            return target.executeRaw(sql, params);
          };
        },
      }) as BrainEngine;
      const before = await readDerivedCoverageRowSql(engine, failed.id, 'facts_backstop');
      expect(await reconcileDueFactsPages(failsOnce, { limit: 20 })).toMatchObject({ enqueued: 0, errors: 1 });
      expect(await readDerivedCoverageRowSql(engine, failed.id, 'facts_backstop')).toEqual(before);
      await markFactsPending(engine, { pageId: failed.id, revision: r2, compiledTruth: body2, policyHash, writePolicy });
      expect(await reconcileDueFactsPages(engine, { limit: 20 })).toMatchObject({ enqueued: 1 });
      await run();
      expect(chats).toBe(1);
    });

    test('18. unmanaged held page after non-body edit R1->R2 avoids drift reconcile loop and unholds via retryMinionJobWithGuard', async () => {
      const p = await insertInlinePage(engine, { slug: 'notes/unmanaged-held-r1-r2' });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      // Unmanaged claim at R1 (authority_request_id = NULL) stamps pending_revision = R1.
      const c1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision,
        extractableHash: p.hash, policyHash, owner: 'job:101', leaseMs: 300_000,
      });
      if (!c1.claimed) throw new Error('expected claim');
      expect(c1.row.write_policy?.pending_revision).toBe(p.revision);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision,
        attemptId: c1.attemptId, outcome: 'ambiguous_held', errorCode: 'post_dispatch_unknown',
        policyHash, budgetDelta: 1, preserveDispatchedAt: true,
      });

      // Non-body edit bumps R1 -> R2 via direct page revision bump (even if non-body advance didn't run yet).
      const r2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r2, p.id]);

      // reconcileDueFactsPages sees extractable body unchanged on the held page, advances pending_revision -> R2, and enqueues 0 looping jobs.
      const rec = await reconcileDueFactsPages(engine, { includeRevisionDrift: true, limit: 20 });
      expect(rec.enqueued).toBe(0);
      const afterRec = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(afterRec?.outcome).toBe('ambiguous_held');
      expect(afterRec?.last_attempted_revision).toBe(p.revision);
      expect(afterRec?.write_policy?.pending_revision).toBe(r2);

      // Second non-body edit R2 -> R3 via direct revision bump, and operator runs retryMinionJobWithGuard on dead R1 job immediately
      // BEFORE reconcile runs -> live inline extractable hash check unholds page_extraction_state cleanly!
      const r3 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r3, p.id]);
      const queue = new MinionQueue(engine);
      const deadJob = await queue.add('facts-absorb', {
        slug: p.slug, sourceId: p.sourceId, page_id: p.id, revision: p.revision,
      }, { queue: 'default', max_attempts: 1 });
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'dead', error_text = 'facts_coverage_ambiguous_held' WHERE id = $1`, [deadJob.id]);

      const retried = await retryMinionJobWithGuard(engine, deadJob.id, undefined, { resetHeldCoverage: true });
      expect(retried).not.toBeNull();
      const unheld = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(unheld?.outcome).toBe('pending');
      expect(unheld?.dispatched_at).toBeNull();
    });

    test('19. capability refusal rethrow in drain, inline hash check in readFactsBackstopJobPage, carried origin in facts-prepare, segmented takes/remember/timeline, and invariant windowKey', async () => {
      // 19a. Fix 6: runFactsDrain rethrows engine_capability_missing instead of swallowing into drain_error.
      const capErr = Object.assign(new Error('capability missing'), { code: 'engine_capability_missing' });
      const brokenEngine = new Proxy(engine, {
        get(target, prop) {
          if (prop === 'kind') return 'pglite';
          if (prop === 'getConfig' || prop === 'executeRaw') {
            return async () => { throw capErr; };
          }
          const v = Reflect.get(target, prop);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
      await expect(runFactsDrain(brokenEngine, { owner: 'serve' })).rejects.toMatchObject({ code: 'engine_capability_missing' });

      // 19b. Fix 7 + Fix 9: inline carried authority verifies live extractable hash in BOTH readFactsBackstopJobPage and prepareManagedFactsMutation.
      const p = await insertInlinePage(engine, { slug: 'notes/inline-carry-hash' });
      const orig = await seedCommittedRequest(engine, { slug: p.slug, pageId: p.id, revision: p.revision });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: p.id, revision: p.revision, compiledTruth: p.body, policyHash,
        authorityRequestId: orig.id, writePolicy: { origin_kind: 'mcp:put_page', authority_revision: p.revision },
      });
      const r2 = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r2, p.id]);
      await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: r2, extractableHash: p.hash,
      });

      // Unchanged inline body at R2 passes readFactsBackstopJobPage AND prepareManagedFactsMutation origin validation.
      const okRead = await readFactsBackstopJobPage(engine, {
        slug: p.slug, sourceId: p.sourceId, page_id: p.id, revision: p.revision, persistence_request_id: orig.id,
      });
      expect('page' in okRead).toBe(true);

      const stamp = writerStamp({ engine });
      const extractRow: WriteRequest = {
        id: randomUUID(),
        request_id: randomUUID(),
        sequence: '1',
        principal_kind: 'local_cli',
        principal_id: orig.principalId,
        operation: 'extract_facts',
        source_id: p.sourceId,
        source_incarnation: orig.sourceIncarnation,
        slug: '__managed_facts_complete__',
        page_id: null,
        digest: 'd-carry',
        intent: {
          kind: 'managed_facts_complete',
          batchKey: 'bk-carry',
          inputDigest: 'in-carry',
          origin: { slug: p.slug, pageId: p.id, revision: p.revision },
          originalRequestId: orig.id,
          children: [],
        },
        authority: {
          version: 1, sourceId: p.sourceId, sourceIncarnation: orig.sourceIncarnation,
          principal: { kind: 'local_cli', id: orig.principalId }, remote: false, scopes: ['write'], operations: null, slugPrefixes: null,
        },
        state: 'queued',
        outcome: null,
        error_code: null,
        error_message: null,
        error_detail: null,
        topology_generation: null,
        execution_token: null,
        claim_expires_at: null,
        recovery: null,
        recovery_bytes: 0,
        worktree_id: null,
        intent_bytes: 0,
        terminal_reservation: 4096,
        blocked_reason: null,
        compacted: false,
        publication_started: false,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        completed_at: null,

      };
      const preparedOk = await prepareManagedFactsMutation(engine, extractRow, { engine: engine.kind });
      expect(preparedOk.noop).toBe(true);

      // Mutating inline compiled_truth while keeping authority_revision = r2 fails CLOSED in BOTH readFactsBackstopJobPage and prepareManagedFactsMutation!
      await engine.executeRaw(`UPDATE pages SET compiled_truth = $1 WHERE id = $2`, ['Different prose body written directly.', p.id]);
      const badRead = await readFactsBackstopJobPage(engine, {
        slug: p.slug, sourceId: p.sourceId, page_id: p.id, revision: p.revision, persistence_request_id: orig.id,
      });
      expect(badRead).toEqual({ skipped: 'superseded' });
      await expect(prepareManagedFactsMutation(engine, extractRow, { engine: engine.kind })).rejects.toMatchObject({ code: 'revision_conflict' });

      // 19c. Fix 10: segmented takes_add & fenced remember advance protected-fence coverage; segmented add_timeline_entry queues under its own authority (or clears when confined).
      const seg = await insertSegmentedPage(engine, { slug: 'notes/seg-protected-fences', doc: '## Notes\n\nAlice Example reviewed the segmented fence rules.\n' });
      const segOrig = await seedCommittedRequest(engine, { slug: seg.slug, pageId: seg.id, revision: seg.revision });
      await markFactsPending(engine, {
        pageId: seg.id, revision: seg.revision, compiledTruth: null, segmented: true, bodyGeneration: seg.bodyGeneration,
        policyHash, authorityRequestId: segOrig.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: seg.revision, authority_body_generation: seg.bodyGeneration },
      });
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: seg.id, pipeline: 'facts_backstop', readRevision: seg.revision, outcome: 'covered_populated', policyHash,
      });

      const beforeTakes = await engine.readPageSnapshot(seg.slug, { sourceId: seg.sourceId });
      const takesRev = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid, body_generation = body_generation + 1 WHERE id = $2`, [takesRev, seg.id]);
      const afterTakes = await engine.readPageSnapshot(seg.slug, { sourceId: seg.sourceId });
      const takesReq = await seedCommittedRequest(engine, { slug: seg.slug, pageId: seg.id, revision: takesRev, operation: 'takes_add' });
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: takesReq.id, source_id: seg.sourceId, source_incarnation: takesReq.sourceIncarnation,
          slug: seg.slug, worktree_id: null, operation: 'takes_add',
        }, afterTakes, {}, { observedRevision: beforeTakes!.revision, noop: false, validate: async () => {}, apply: async () => ({}) }, { beforeSnapshot: beforeTakes });
      });
      const covAfterTakes = await readDerivedCoverageRowSql(engine, seg.id, 'facts_backstop');
      expect(covAfterTakes?.covered_revision).toBe(takesRev);
      expect(covAfterTakes?.write_policy?.authority_body_generation).toBe(afterTakes!.bodyGeneration);

      const remRev = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid, body_generation = body_generation + 1 WHERE id = $2`, [remRev, seg.id]);
      const afterRem = await engine.readPageSnapshot(seg.slug, { sourceId: seg.sourceId });
      const remReq = await seedCommittedRequest(engine, { slug: seg.slug, pageId: seg.id, revision: remRev, operation: 'remember' });
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: remReq.id, source_id: seg.sourceId, source_incarnation: remReq.sourceIncarnation,
          slug: seg.slug, worktree_id: null, operation: 'remember', intent: { fence: true },
        }, afterRem, {}, { observedRevision: afterTakes!.revision, noop: false, validate: async () => {}, apply: async () => ({}) }, { beforeSnapshot: afterTakes });
      });
      const covAfterRem = await readDerivedCoverageRowSql(engine, seg.id, 'facts_backstop');
      expect(covAfterRem?.covered_revision).toBe(remRev);
      expect(covAfterRem?.write_policy?.authority_body_generation).toBe(afterRem!.bodyGeneration);

      // Segmented add_timeline_entry through preparePageAdvisories: unconfined -> queued under its own authority; confined -> skipped (never carries prior authority!).
      const parsedForTl = { title: seg.slug, type: 'note', slug: seg.slug, compiled_truth: EXTRACTABLE_BODY, timeline: '- 2026-12-21: Shipped segmented timeline support.', tags: [], frontmatter: {} };
      const tlUnconfinedRow: WriteRequest = { ...extractRow, id: randomUUID(), operation: 'add_timeline_entry', slug: seg.slug, page_id: seg.id };
      const tlUnconfinedAdv = await preparePageAdvisories(engine, tlUnconfinedRow, parsedForTl, afterRem);
      expect(tlUnconfinedAdv.facts_backstop).toEqual({ queued: true });
      const tlConfinedRow: WriteRequest = {
        ...tlUnconfinedRow, id: randomUUID(),
        authority: { ...tlUnconfinedRow.authority, slugPrefixes: ['notes/'] },
      };
      const tlConfinedAdv = await preparePageAdvisories(engine, tlConfinedRow, parsedForTl, afterRem);
      expect(tlConfinedAdv.facts_backstop).toEqual({ skipped: 'slug_bound_client' });

      // 19d. Fix 11: segmented windowKey is invariant across fence rewrites that change occurrence_id!
      const seenKeys1: string[] = [];
      await runSegmentedBackstop({
        engine, page: { id: seg.id, body_storage: 'segmented' as const }, model: 'gpt-4o-mini',
        observation: 'facts_backstop',
        extract: async (_text, meta) => { seenKeys1.push(meta.windowKey); return { inserted: 0 }; },
      });
      expect(seenKeys1.length).toBeGreaterThan(0);
      // Rewrite manifest occurrence_id (simulating a fence rewrite bumping generation & minting new occurrence_id) and clear derivations.
      await engine.executeRaw(`DELETE FROM page_segment_derivations WHERE page_id = $1`, [seg.id]);
      await engine.executeRaw(`UPDATE page_body_manifest SET occurrence_id = occurrence_id + 5000 WHERE page_id = $1`, [seg.id]);
      const seenKeys2: string[] = [];
      await runSegmentedBackstop({
        engine, page: { id: seg.id, body_storage: 'segmented' as const }, model: 'gpt-4o-mini',
        observation: 'facts_backstop',
        extract: async (_text, meta) => { seenKeys2.push(meta.windowKey); return { inserted: 0 }; },
      });
      expect(seenKeys2).toEqual(seenKeys1);
    });

    test('20. facts-absorb self-fence CAS on failure/deferral, pre-LLM deferral leaves dispatched_at null, segmented revision_conflict clears dispatched_at for resume', async () => {
      // 20a. Pre-LLM BudgetExhausted deferral records outcome='deferred' with dispatched_at=NULL.
      const p1 = await insertInlinePage(engine, { slug: 'notes/pre-llm-budget-defer' });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: p1.id, revision: p1.revision, compiledTruth: p1.body, policyHash,
        writePolicy: { origin_kind: 'mcp:put_page', pending_revision: p1.revision },
      });
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'sk-test' } });
      const queue = new MinionQueue(engine);
      const job1 = await queue.add('facts-absorb', {
        slug: p1.slug, sourceId: p1.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${p1.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: p1.id, revision: p1.revision,
      }, { queue: 'default', max_attempts: 5 });
      const cl1 = await queue.claim('w-defer', 60_000, 'default', ['facts-absorb']);
      const ac1 = new AbortController();
      const handler = makeFactsAbsorbHandler(engine);
      // Note: chat transport runs AFTER onBeforeLlmDispatch, so simulate concurrent non-body edit R1->R2 during chat + BudgetExhausted!
      const r1b = randomUUID();
      __setChatTransportForTests(async () => {
        // Non-body edit bumps revision while extraction is in flight!
        await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r1b, p1.id]);
        throw new BudgetExhausted('post-dispatch budget defer', { reason: 'cost', spent: 5, cap: 5 });
      });
      await expect(handler(buildJobContext(engine, queue, cl1!, cl1!.lock_token!, ac1.signal, ac1.signal))).rejects.toThrow(/BudgetExhausted/);
      const cov1 = await readDerivedCoverageRowSql(engine, p1.id, 'facts_backstop');
      // Self-fence CAS retried on r1b for non-terminal 'deferred' outcome AND cleared dispatched_at so next drain resumes cleanly!
      expect(cov1?.outcome).toBe('deferred');
      expect(cov1?.last_attempted_revision).toBe(r1b);
      expect(cov1?.dispatched_at).toBeNull();
      expect(cov1?.in_flight_attempt_id).toBeNull();

      // 20b. Pre-LLM deferral (keyless / no_key before any chat dispatch) records outcome='deferred' with dispatched_at=NULL.
      const p2 = await insertInlinePage(engine, { slug: 'notes/pre-llm-no-key' });
      await markFactsPending(engine, {
        pageId: p2.id, revision: p2.revision, compiledTruth: p2.body, policyHash,
        writePolicy: { origin_kind: 'mcp:put_page', pending_revision: p2.revision },
      });
      resetGateway();
      const job2 = await queue.add('facts-absorb', {
        slug: p2.slug, sourceId: p2.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${p2.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: p2.id, revision: p2.revision,
      }, { queue: 'default', max_attempts: 5 });
      const cl2 = await queue.claim('w-nokey', 60_000, 'default', ['facts-absorb']);
      const ac2 = new AbortController();
      await withEnv({ OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined }, async () => {
        await expect(handler(buildJobContext(engine, queue, cl2!, cl2!.lock_token!, ac2.signal, ac2.signal))).rejects.toThrow(/no chat provider key/i);
      });
      const cov2 = await readDerivedCoverageRowSql(engine, p2.id, 'facts_backstop');
      expect(cov2?.outcome).toBe('deferred');
      expect(cov2?.dispatched_at).toBeNull();

      // 20c. Segmented page revision_conflict after LLM dispatch clears dispatched_at so Attempt 2 resumes remaining windows instead of deadlocking in ambiguous_held.
      const seg = await insertSegmentedPage(engine, { slug: 'notes/seg-revconflict-cutc', doc: `## Section\n\n${EXTRACTABLE_BODY}\n` });
      await markFactsPending(engine, {
        pageId: seg.id, revision: seg.revision, compiledTruth: null, segmented: true, bodyGeneration: seg.bodyGeneration,
        policyHash, writePolicy: { origin_kind: 'mcp:put_page', pending_revision: seg.revision, authority_body_generation: seg.bodyGeneration },
      });
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'sk-test' } });
      __setChatTransportForTests(async () => {
        const revErr = Object.assign(new Error('segmented window 2 revision conflict'), { code: 'revision_conflict' });
        throw revErr;
      });
      const job3 = await queue.add('facts-absorb', {
        slug: seg.slug, sourceId: seg.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${seg.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: seg.id, revision: seg.revision,
      }, { queue: 'default', max_attempts: 5 });
      const cl3 = await queue.claim('w-seg-rc', 60_000, 'default', ['facts-absorb']);
      const ac3 = new AbortController();
      await expect(handler(buildJobContext(engine, queue, cl3!, cl3!.lock_token!, ac3.signal, ac3.signal))).rejects.toThrow(/revision conflict|provider_error/);
      const cov3 = await readDerivedCoverageRowSql(engine, seg.id, 'facts_backstop');
      expect(cov3?.outcome).toBe('failed');
      expect(cov3?.dispatched_at).toBeNull();
    });

    test('21. self-fenced failure retries preserve failure_budget_spent and allow operator jobs retry on unmanaged claimed_revision without clobbering unrelated revisions', async () => {
      const p = await insertInlinePage(engine, { slug: 'notes/self-fence-budget-preserve' });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      const extractableHash = computeExtractableContentHash(p.body);
      const r1 = p.revision;
      const r2 = randomUUID();

      // Claim attempt A1 at R1 with budget_spent=4 (1 away from budget_exhausted=5).
      const cl1 = await claimDerivedCoverageLeaseSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: r1, extractableHash,
        policyHash, owner: 'job:101', idempotencyKey: 'key-101',
      });
      expect(cl1.claimed).toBe(true);
      if (!cl1.claimed) throw new Error('expected claim');
      await engine.executeRaw(
        `UPDATE page_extraction_state SET failure_budget_spent = 4, consecutive_failures = 4 WHERE page_id = $1 AND pipeline = 'facts_backstop'`,
        [p.id],
      );
      // Concurrent non-body edit advances page R1 -> R2 while A1 is in flight.
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r2, p.id]);

      // Self-fenced failure retry records outcome against R2 using A1's attemptId -> must preserve budget (4 + 1 = 5 -> budget_exhausted) and record claimed_revision = R1.
      const rec = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: r2, outcome: 'failed',
        attemptId: cl1.attemptId, budgetDelta: 1, maxFailureBudget: 5, errorCode: 'provider_error',
      });
      expect(rec.applied).toBe(true);
      expect(rec.outcome).toBe('budget_exhausted');
      const heldRow = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(heldRow?.outcome).toBe('budget_exhausted');
      expect(heldRow?.failure_budget_spent).toBe(5);
      expect(heldRow?.consecutive_failures).toBe(5);
      expect(heldRow?.last_attempted_revision).toBe(r2);
      expect(heldRow?.write_policy?.claimed_revision).toBe(r1);

      // Unrelated stale revision R0 MUST NOT unhold R2.
      const staleReset = await resetHeldDerivedCoverageForRetrySql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', mode: 'all', expectedRevision: randomUUID(),
      });
      expect(staleReset).toBe(0);

      // Operator retry of unmanaged job whose job.data.revision was R1 MUST unhold cleanly via claimed_revision + extractable hash.
      const queue = new MinionQueue(engine);
      const deadJob = await queue.add('facts-absorb', {
        slug: p.slug, sourceId: p.sourceId, page_id: p.id, revision: r1,
      }, { queue: 'default', max_attempts: 1 });
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', error_text = 'facts_coverage_budget_exhausted', finished_at = now() WHERE id = $1`,
        [deadJob.id],
      );
      const retried = await retryMinionJobWithGuard(engine, deadJob.id, undefined, { resetHeldCoverage: true });
      expect(retried).not.toBeNull();
      const unheld = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(unheld?.outcome).toBe('pending');
      expect(unheld?.failure_budget_spent).toBe(0);
    });

    test('22. retryDeadFactsAbsorb avoids head-of-line starvation past 20 blocked/covered rows and retires covered dead keys', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('facts.extraction_model', 'openai:gpt-4o-mini');
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      const queue = new MinionQueue(engine);

      // Seed 15 dead facts-absorb:write:* jobs whose pages are already terminally covered_populated (e.g. via reconcile).
      for (let i = 0; i < 15; i++) {
        const p = await insertInlinePage(engine, { slug: `notes/hol-covered-${i}` });
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision, outcome: 'covered_populated',
          extractableHash: computeExtractableContentHash(p.body), policyHash,
        });
        const reqId = randomUUID();
        const j = await queue.add('facts-absorb', {
          slug: p.slug, sourceId: p.sourceId, page_id: p.id, revision: p.revision, persistence_request_id: reqId,
        }, { queue: 'default', idempotency_key: factsAbsorbWriteKey(reqId), max_attempts: 1 });
        await engine.executeRaw(
          `UPDATE minion_jobs SET status = 'dead', error_text = '[facts-extract] provider_error (cause=http_5xx)', finished_at = now() - interval '2 hours' WHERE id = $1`,
          [j.id],
        );
      }

      // Seed 6 dead facts-absorb:write:* jobs whose pages are held in ambiguous_held (blocked, not covered).
      for (let i = 0; i < 6; i++) {
        const p = await insertInlinePage(engine, { slug: `notes/hol-held-${i}` });
        await recordDerivedCoverageOutcomeSql(engine, {
          pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision, outcome: 'ambiguous_held',
          policyHash, errorCode: 'cut_c_ambiguous', preserveDispatchedAt: true, allowReconcileCutCParking: true,
        });
        const reqId = randomUUID();
        const j = await queue.add('facts-absorb', {
          slug: p.slug, sourceId: p.sourceId, page_id: p.id, revision: p.revision, persistence_request_id: reqId,
        }, { queue: 'default', idempotency_key: factsAbsorbWriteKey(reqId), max_attempts: 1 });
        await engine.executeRaw(
          `UPDATE minion_jobs SET status = 'dead', error_text = '[facts-extract] provider_error (cause=http_5xx)', finished_at = now() - interval '2 hours' WHERE id = $1`,
          [j.id],
        );
      }

      // Seed job #22 (index 21 >= MAX_RESUBMITS_PER_PASS=20): eligible transient budget_exhausted page with no Cut C dispatch!
      const pElig = await insertInlinePage(engine, { slug: 'notes/hol-eligible-22' });
      await markFactsPending(engine, {
        pageId: pElig.id, revision: pElig.revision, compiledTruth: pElig.body, policyHash,
      });
      await engine.executeRaw(
        `UPDATE page_extraction_state SET outcome = 'budget_exhausted', last_attempted_revision = $2, failure_budget_spent = 5, last_error_code = 'provider_error', dispatched_at = NULL, provider_batch_ref = NULL WHERE page_id = $1`,
        [pElig.id, pElig.revision],
      );
      const reqElig = randomUUID();
      const jElig = await queue.add('facts-absorb', {
        slug: pElig.slug, sourceId: pElig.sourceId, page_id: pElig.id, revision: pElig.revision, persistence_request_id: reqElig,
      }, { queue: 'default', idempotency_key: factsAbsorbWriteKey(reqElig), max_attempts: 1 });
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', error_text = '[facts-extract] provider_error (cause=http_5xx)', finished_at = now() - interval '2 hours' WHERE id = $1`,
        [jElig.id],
      );

      const res = await withEnv({ OPENAI_API_KEY: 'sk-synthetic-test-key' }, () =>
        retryDeadFactsAbsorb(engine, { dryRun: false }),
      );
      expect(res.cleared).toBe(15);
      expect(res.resubmitted).toBe(1);
      // Only the 6 held jobs remain pending (15 covered were cleared, 1 eligible was resubmitted).
      expect(res.pending).toBe(6);

      const [eligJobRow] = await engine.executeRaw<{ status: string }>(`SELECT status FROM minion_jobs WHERE id = $1`, [jElig.id]);
      expect(eligJobRow?.status).toBe('waiting');
      const eligCov = await readDerivedCoverageRowSql(engine, pElig.id, 'facts_backstop');
      expect(eligCov?.outcome).toBe('pending');
    });

    test('23. handleTerminalSkipInReconcile resolves Cut C batch-chain follow-up to covered_populated instead of ambiguous_held', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const p = await insertInlinePage(engine, { slug: 'notes/terminal-skip-batch-chain' });
      const orig = await seedCommittedRequest(engine, { slug: p.slug, pageId: p.id, revision: p.revision });
      const principal = { kind: 'local_cli' as const, id: orig.principalId };
      const stamp = writerStamp({ engine });
      const authJson = JSON.stringify({
        version: 1, sourceId: p.sourceId, sourceIncarnation: orig.sourceIncarnation,
        principal, remote: false, scopes: ['write'], slugPrefixes: null,
      });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: p.id, revision: p.revision, compiledTruth: p.body, policyHash, authorityRequestId: orig.id,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: p.revision },
      });
      const cl = await claimDerivedCoverageLeaseSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision,
        extractableHash: computeExtractableContentHash(p.body), policyHash, owner: 'job:23', idempotencyKey: 'key-23',
      });
      expect(cl.claimed).toBe(true);
      if (!cl.claimed) throw new Error('expected claim');
      const markedDisp = await markDerivedDispatchedSql(engine, p.id, cl.attemptId, 'facts_backstop', { readRevision: p.revision });
      expect(markedDisp).toBe(true);
      await engine.executeRaw(
        `UPDATE page_extraction_state SET in_flight_lease_expires_at = now() - interval '10 minutes', next_retry_at = now() - interval '10 minutes' WHERE page_id = $1`,
        [p.id],
      );

      // Seed failed root __managed_facts_complete__ (one moved entity) + committed entity-moved-retry follow-up resolving it.
      const reqIdFor = (batchKey: string, slug: string): string => {
        const hex = digest([batchKey, slug]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };
      const rootKey = digest(['managed-facts-v1', principal, orig.sourceIncarnation, orig.id]);
      const followKey = digest([rootKey, 'file-refusal-retry', 1]);
      const ent1 = randomUUID();
      const ent2 = randomUUID();
      const rootComp = randomUUID();
      const followComp = randomUUID();
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code, error_message,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           'people/alice-example', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'failed', 'source_changed', 'The canonical file contains an uncoordinated local edit.',
           $8, $9::uuid, true, now()
         )`,
        [
          ent1, reqIdFor(rootKey, 'people/alice-example'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_entity', batchKey: rootKey, inputDigest: 'in-23', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, facts: [] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, error_code,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'failed', 'page_not_found',
           $8, $9::uuid, true, now()
         )`,
        [
          rootComp, reqIdFor(rootKey, '__managed_facts_complete__'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: rootKey, inputDigest: 'in-23', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, children: [ent1] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           'people/alice-example', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"ok"}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          ent2, reqIdFor(followKey, 'people/alice-example'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_entity', batchKey: followKey, inputDigest: 'in-23', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, facts: [] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );
      await engine.executeRaw(
        `INSERT INTO persistence_requests (
           id, request_id, principal_kind, principal_id, operation, source_id, source_incarnation,
           slug, page_id, digest, intent, authority, intent_bytes, terminal_reservation, state, outcome,
           admitter_version, admitter_host_id, admitter_segment_reader, completed_at
         ) VALUES (
           $1::uuid, $2::uuid, 'local_cli', $3, 'extract_facts', $4, $5::uuid,
           '__managed_facts_complete__', NULL, $1, $6::text::jsonb, $7::text::jsonb, 0, 4096, 'committed', '{"status":"completed","entity_requests":1}'::jsonb,
           $8, $9::uuid, true, now()
         )`,
        [
          followComp, reqIdFor(followKey, '__managed_facts_complete__'), orig.principalId, p.sourceId, orig.sourceIncarnation,
          JSON.stringify({ kind: 'managed_facts_complete', batchKey: followKey, inputDigest: 'in-23', origin: { slug: p.slug, pageId: p.id, revision: p.revision }, originalRequestId: orig.id, children: [ent2] }),
          authJson, stamp.version, stamp.hostId ?? orig.principalId,
        ],
      );

      // Enable managed mode and revoke remote write scope on the origin request (same page revision!)
      // so validateManagedAuthorityForDuePage hits handleTerminalSkipInReconcile('permission_denied')!
      await engine.executeRaw(
        `UPDATE persistence_requests SET authority = jsonb_set(jsonb_set(authority, '{remote}', 'true'::jsonb), '{scopes}', '["read"]'::jsonb) WHERE id = $1::uuid`,
        [orig.id],
      );
      await engine.executeRaw(`UPDATE persistence_brain SET enabled = true WHERE singleton = 1`);

      await reconcileDueFactsPages(engine, { includeRevisionDrift: true });
      const finalCov = await readDerivedCoverageRowSql(engine, p.id, 'facts_backstop');
      expect(finalCov?.outcome).toBe('covered_populated');
    });

    test('24. prepareSegmentedTimelineBackstop queues facts_backstop when add_timeline_entry promotes an inline page to segmented storage', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const p = await insertInlinePage(engine, { slug: 'notes/inline-to-seg-timeline-promote' });
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      // Mark the inline page already covered at R1 so bodyAlreadyOffered would return true for inline-only writes.
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: p.id, pipeline: 'facts_backstop', readRevision: p.revision, outcome: 'covered_populated',
        extractableHash: computeExtractableContentHash(p.body), policyHash,
      });
      const before = await engine.readPageSnapshot(p.slug, { sourceId: p.sourceId });
      expect(before).not.toBeNull();
      const row: WriteRequest = {
        id: randomUUID(), request_id: randomUUID(), sequence: 1, operation: 'add_timeline_entry',
        source_id: p.sourceId, source_incarnation: 1, slug: p.slug, state: 'claimed',
        intent: { date: '2026-12-21', summary: 'Promoted across 1 MiB threshold' },
        outcome: null, authority: { remote: false }, worktree_id: null,
        principal_kind: null, principal_id: null, created_at: new Date(), updated_at: new Date(),
      } as unknown as WriteRequest;
      const parsed = {
        slug: p.slug, type: 'note', title: 'Inline To Seg', compiled_truth: p.body,
        timeline: '- 2026-12-21: Promoted across 1 MiB threshold', tags: [], frontmatter: {},
      } as any;

      // Without promotion (stays inline): returns undefined (handled by inline non-body advance).
      const staysInline = await prepareSegmentedTimelineBackstop(engine, row, parsed, before, false);
      expect(staysInline).toBeUndefined();

      // With promotion (targetSegmented = true): MUST queue facts_backstop, never skip as body_unchanged!
      const promoted = await prepareSegmentedTimelineBackstop(engine, row, parsed, before, true);
      expect(promoted).toEqual({ queued: true });
    });

    test('25. Step 11 regressions: segmented 503/BudgetExhausted resumes on attempt 2, metadata put_page preserves Cut-C/held/live authority_request_id, and chained non-body writes unhold via claimed_revision', async () => {
      await engine.setConfig('facts.extraction_enabled', 'true');
      const policyHash = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      const queue = new MinionQueue(engine);
      const handler = makeFactsAbsorbHandler(engine);

      const bigWin1 = '## Window One\n\n' + 'Alice Example leads platform reliability at Acme Example with quarterly uptime metrics. '.repeat(220);
      const bigWin2 = '## Window Two\n\n' + 'Bob Example directs infrastructure storage architecture at Acme Example across regions. '.repeat(220);
      const seg503 = await insertSegmentedPage(engine, { slug: 'notes/seg-503-resume', doc: `${bigWin1}\n\n${bigWin2}\n` });
      await markFactsPending(engine, {
        pageId: seg503.id, revision: seg503.revision, compiledTruth: null, segmented: true, bodyGeneration: seg503.bodyGeneration,
        policyHash, writePolicy: { origin_kind: 'mcp:put_page', pending_revision: seg503.revision, authority_body_generation: seg503.bodyGeneration },
      });
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'sk-test' } });
      let callCount503 = 0;
      __setChatTransportForTests(async () => {
        callCount503++;
        if (callCount503 === 2) {
          throw Object.assign(new Error('HTTP 503 Service Unavailable'), { status: 503, code: 'provider_error' });
        }
        return { text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'gpt-4o-mini', providerId: 'openai', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
      });
      const job503 = await queue.add('facts-absorb', {
        slug: seg503.slug, sourceId: seg503.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${seg503.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: seg503.id, revision: seg503.revision,
      }, { queue: 'default', max_attempts: 5 });
      const cl503_1 = await queue.claim('w-503-1', 60_000, 'default', ['facts-absorb']);
      const ac503_1 = new AbortController();
      await expect(handler(buildJobContext(engine, queue, cl503_1!, cl503_1!.lock_token!, ac503_1.signal, ac503_1.signal))).rejects.toThrow(/503|provider_error/);
      const cov503After1 = await readDerivedCoverageRowSql(engine, seg503.id, 'facts_backstop');
      expect(cov503After1?.outcome).toBe('failed');
      expect(cov503After1?.dispatched_at).toBeNull();
      // Attempt 2: make job ready again and clear next_retry_at so claim runs attempt 2 cleanly.
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'waiting', lock_token = NULL, lock_until = NULL, attempts_made = 1 WHERE id = $1`, [job503.id]);
      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = NULL WHERE page_id = $1`, [seg503.id]);
      const cl503_2 = await queue.claim('w-503-2', 60_000, 'default', ['facts-absorb']);
      const ac503_2 = new AbortController();
      const res503_2 = await handler(buildJobContext(engine, queue, cl503_2!, cl503_2!.lock_token!, ac503_2.signal, ac503_2.signal));
      expect((res503_2 as Record<string, unknown>).skipped).toBeUndefined();
      const cov503After2 = await readDerivedCoverageRowSql(engine, seg503.id, 'facts_backstop');
      expect(cov503After2?.outcome).toBe('covered_empty');
      expect(callCount503).toBeGreaterThanOrEqual(3);

      // 25a-ii. Segmented multi-window page hitting BudgetExhausted on window 2 MUST resume on attempt 2 and converge.
      const segBud = await insertSegmentedPage(engine, { slug: 'notes/seg-budget-resume', doc: `${bigWin1}\n\n${bigWin2}\n` });
      await markFactsPending(engine, {
        pageId: segBud.id, revision: segBud.revision, compiledTruth: null, segmented: true, bodyGeneration: segBud.bodyGeneration,
        policyHash, writePolicy: { origin_kind: 'mcp:put_page', pending_revision: segBud.revision, authority_body_generation: segBud.bodyGeneration },
      });
      let callCountBud = 0;
      __setChatTransportForTests(async () => {
        callCountBud++;
        if (callCountBud === 2) {
          throw new BudgetExhausted('mid-page budget stop', { reason: 'cost', spent: 0.01, cap: 0.01 });
        }
        return { text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'gpt-4o-mini', providerId: 'openai', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
      });
      const jobBud = await queue.add('facts-absorb', {
        slug: segBud.slug, sourceId: segBud.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${segBud.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: segBud.id, revision: segBud.revision,
      }, { queue: 'default', max_attempts: 5 });
      const clBud1 = await queue.claim('w-bud-1', 60_000, 'default', ['facts-absorb']);
      const acBud1 = new AbortController();
      await expect(handler(buildJobContext(engine, queue, clBud1!, clBud1!.lock_token!, acBud1.signal, acBud1.signal))).rejects.toThrow(/BudgetExhausted|mid-page budget/);
      const covBud1 = await readDerivedCoverageRowSql(engine, segBud.id, 'facts_backstop');
      expect(covBud1?.outcome).toBe('deferred');
      expect(covBud1?.dispatched_at).toBeNull();
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'waiting', lock_token = NULL, lock_until = NULL WHERE id = $1`, [jobBud.id]);
      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = NULL WHERE page_id = $1`, [segBud.id]);
      const clBud2 = await queue.claim('w-bud-2', 60_000, 'default', ['facts-absorb']);
      const acBud2 = new AbortController();
      await handler(buildJobContext(engine, queue, clBud2!, clBud2!.lock_token!, acBud2.signal, acBud2.signal));
      const covBud2 = await readDerivedCoverageRowSql(engine, segBud.id, 'facts_backstop');
      expect(covBud2?.outcome).toBe('covered_empty');

      // 25b. Metadata-only put_page (req2, identical extractable hash) preserves existing authority_request_id (req1) and claimed_revision on held, live-lease, and Cut-C rows.
      const pMeta = await insertInlinePage(engine, { slug: 'notes/metadata-preserve-auth' });
      const req1 = randomUUID();
      const req2 = randomUUID();
      const r1 = pMeta.revision;
      const r2 = randomUUID();
      const r3 = randomUUID();
      await markFactsPending(engine, {
        pageId: pMeta.id, revision: r1, compiledTruth: pMeta.body, policyHash, authorityRequestId: req1,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: r1 },
      });
      const clMeta = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pMeta.id, pipeline: 'facts_backstop', readRevision: r1,
        extractableHash: computeExtractableContentHash(pMeta.body), policyHash, owner: 'job:25b', idempotencyKey: 'key-25b',
      });
      expect(clMeta.claimed).toBe(true);
      if (!clMeta.claimed) throw new Error('expected claim');
      expect(await markDerivedDispatchedSql(engine, pMeta.id, clMeta.attemptId, 'facts_backstop', { readRevision: r1 })).toBe(true);
      // Metadata-only put_page req2 bumps R1 -> R2 while liveLease + Cut C are active under req1:
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r2, pMeta.id]);
      await markFactsPending(engine, {
        pageId: pMeta.id, revision: r2, compiledTruth: pMeta.body, policyHash, authorityRequestId: req2,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: r2 },
      });
      const afterLiveMeta = await readDerivedCoverageRowSql(engine, pMeta.id, 'facts_backstop');
      expect(afterLiveMeta?.authority_request_id).toBe(req1);
      expect(afterLiveMeta?.write_policy?.authority_revision).toBe(r2);
      expect(afterLiveMeta?.dispatched_at).not.toBeNull();

      // Self-fenced budget_exhausted at R2 stamps claimed_revision = R1; metadata-only put_page req2 at R3 MUST preserve req1 AND claimed_revision = R1!
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pMeta.id, pipeline: 'facts_backstop', readRevision: r2, outcome: 'budget_exhausted',
        attemptId: clMeta.attemptId, budgetDelta: 5, errorCode: 'provider_error',
      });
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r3, pMeta.id]);
      const heldRes = await markFactsPending(engine, {
        pageId: pMeta.id, revision: r3, compiledTruth: pMeta.body, policyHash, authorityRequestId: req2,
        writePolicy: { origin_kind: 'mcp:put_page', authority_revision: r3 },
      });
      expect(heldRes.held).toBe(true);
      const afterHeldMeta = await readDerivedCoverageRowSql(engine, pMeta.id, 'facts_backstop');
      expect(afterHeldMeta?.authority_request_id).toBe(req1);
      expect(afterHeldMeta?.write_policy?.claimed_revision).toBe(r1);
      expect(afterHeldMeta?.write_policy?.authority_revision).toBe(r3);

      // 25c. Chained non-body writes after self-fenced hold (R1 -> R2 self-fence -> R3 non-body advance): unmanaged jobs retry with expectedRevision = R1 MUST unhold cleanly!
      const pChain = await insertInlinePage(engine, { slug: 'notes/chained-nonbody-unhold' });
      const c1 = pChain.revision;
      const c2 = randomUUID();
      const c3 = randomUUID();
      const hashC = computeExtractableContentHash(pChain.body);
      const clChain = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pChain.id, pipeline: 'facts_backstop', readRevision: c1, extractableHash: hashC,
        policyHash, owner: 'job:25c', idempotencyKey: 'key-25c',
      });
      expect(clChain.claimed).toBe(true);
      if (!clChain.claimed) throw new Error('expected claim');
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [c2, pChain.id]);
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pChain.id, pipeline: 'facts_backstop', readRevision: c2, outcome: 'budget_exhausted',
        attemptId: clChain.attemptId, budgetDelta: 5, errorCode: 'provider_error',
      });
      // Second non-body write advances C2 -> C3 while held:
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [c3, pChain.id]);
      await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pChain.id, pipeline: 'facts_backstop', readRevision: c3, extractableHash: hashC,
      });
      const deadChain = await queue.add('facts-absorb', {
        slug: pChain.slug, sourceId: pChain.sourceId, page_id: pChain.id, revision: c1,
      }, { queue: 'default', max_attempts: 1 });
      await engine.executeRaw(
        `UPDATE minion_jobs SET status = 'dead', error_text = 'facts_coverage_budget_exhausted', finished_at = now() WHERE id = $1`,
        [deadChain.id],
      );
      const retriedChain = await retryMinionJobWithGuard(engine, deadChain.id, undefined, { resetHeldCoverage: true });
      expect(retriedChain).not.toBeNull();
      const unheldChain = await readDerivedCoverageRowSql(engine, pChain.id, 'facts_backstop');
      expect(unheldChain?.outcome).toBe('pending');
      expect(unheldChain?.failure_budget_spent).toBe(0);
    });

    test('26. privacy policy_hash & carriedOrigin restriction (visibility:private & readable_by), segmented writer_lock_unavailable & revision_conflict resume, and carried R1->R2 liveRev retry', async () => {
      const queue = new MinionQueue(engine);
      const handler = makeFactsAbsorbHandler(engine);

      // 26a. Privacy hard-blocker #1: metadata-only put_page adding visibility: private MUST invalidate policy_hash, replace authority_request_id, block stale world facts via carriedOrigin, and block stale coverage completion.
      await engine.setConfig('facts.default_visibility', 'world');
      const pVis = await insertInlinePage(engine, { slug: 'notes/privacy-race-vis' });
      const alice = await insertInlinePage(engine, { slug: 'people/alice-example', body: 'Alice Example profile.' });
      const w1 = await seedCommittedRequest(engine, { slug: pVis.slug, pageId: pVis.id, revision: pVis.revision, remote: false });
      const snapR1 = (await engine.readPageSnapshot(pVis.slug, { sourceId: pVis.sourceId }))!;
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: w1.id, operation: 'put_page', source_id: pVis.sourceId,
          source_incarnation: w1.sourceIncarnation, slug: pVis.slug, worktree_id: null,
          principal_kind: 'local_cli', principal_id: w1.principalId,
          intent: {}, authority: {
            version: 1, sourceId: pVis.sourceId, sourceIncarnation: w1.sourceIncarnation,
            principal: { kind: 'local_cli', id: w1.principalId }, remote: false, scopes: ['write'], operations: null, slugPrefixes: null,
          },
        }, snapR1, { facts_backstop: { queued: true } }, { observedRevision: snapR1.revision, embeddingCurrent: true, apply: async () => ({}) });
      });
      const covVis1 = await readDerivedCoverageRowSql(engine, pVis.id, 'facts_backstop');
      expect(covVis1?.authority_request_id).toBe(w1.id);
      const w1PolicyHash = covVis1!.policy_hash!;
      // Simulate W1 in-flight (active lease + Cut C dispatched_at set) before user restricts page via metadata-only put_page W2:
      const clVis = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pVis.id, pipeline: 'facts_backstop', readRevision: pVis.revision,
        extractableHash: computeExtractableContentHash(pVis.body), policyHash: w1PolicyHash, owner: 'job:vis1', idempotencyKey: 'key-vis1',
      });
      expect(clVis.claimed).toBe(true);
      if (!clVis.claimed) throw new Error('expected claim');
      await markDerivedDispatchedSql(engine, pVis.id, clVis.attemptId, 'facts_backstop', { readRevision: pVis.revision });

      const r2Vis = randomUUID();
      await engine.executeRaw(
        `UPDATE pages SET knowledge_revision = $1::uuid, frontmatter = $2::jsonb WHERE id = $3`,
        [r2Vis, JSON.stringify({ visibility: 'private' }), pVis.id],
      );
      const w2 = await seedCommittedRequest(engine, { slug: pVis.slug, pageId: pVis.id, revision: r2Vis, remote: false });
      const snapR2 = (await engine.readPageSnapshot(pVis.slug, { sourceId: pVis.sourceId }))!;
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: w2.id, operation: 'put_page', source_id: pVis.sourceId,
          source_incarnation: w2.sourceIncarnation, slug: pVis.slug, worktree_id: null,
          principal_kind: 'local_cli', principal_id: w2.principalId,
          intent: {}, authority: {
            version: 1, sourceId: pVis.sourceId, sourceIncarnation: w2.sourceIncarnation,
            principal: { kind: 'local_cli', id: w2.principalId }, remote: false, scopes: ['write'], operations: null, slugPrefixes: null,
          },
        }, snapR2, { facts_backstop: { queued: true } }, { observedRevision: snapR2.revision, embeddingCurrent: true, apply: async () => ({}) }, { beforeSnapshot: snapR1 });
      });
      const covVis2 = await readDerivedCoverageRowSql(engine, pVis.id, 'facts_backstop');
      expect(covVis2?.authority_request_id).toBe(w2.id);
      expect(covVis2?.policy_hash).not.toBe(w1PolicyHash);
      expect(covVis2?.dispatched_at).toBeNull();

      // Stale W1 coverage completion with W1's policyHash MUST be refused:
      const staleComplete = await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pVis.id, pipeline: 'facts_backstop', readRevision: r2Vis, outcome: 'covered_populated',
        attemptId: clVis.attemptId, policyHash: w1PolicyHash,
      });
      expect(staleComplete.applied).toBe(false);

      // Defense-in-depth: even if authority_request_id were still W1 and authority_revision = r2Vis, prepareManagedFactsMutation MUST refuse carriedOrigin for stale world facts onto a third-party entity page!
      await engine.executeRaw(
        `UPDATE page_extraction_state SET authority_request_id = $1::uuid, write_policy = jsonb_set(COALESCE(write_policy, '{}'::jsonb), '{authority_revision}', to_jsonb($2::text)) WHERE page_id = $3 AND pipeline = 'facts_backstop'`,
        [w1.id, r2Vis, pVis.id],
      );
      const staleWorldRow: WriteRequest = {
        id: randomUUID(), sequence: '3', request_id: randomUUID(), operation: 'extract_facts',
        source_id: pVis.sourceId, source_incarnation: w1.sourceIncarnation, slug: alice.slug, page_id: alice.id,
        digest: 'd-vis-leak', principal_kind: 'local_cli', principal_id: w1.principalId,
        intent: {
          kind: 'managed_facts_entity', batchKey: 'batch-vis-leak', originalRequestId: w1.id,
          origin: { slug: pVis.slug, pageId: pVis.id, revision: pVis.revision },
          facts: [{
            claim: 'Sensitive private fact from origin page', kind: 'fact', entity_slug: alice.slug,
            visibility: 'world', source_page_id: pVis.id, source_slug: pVis.slug,
          }],
        },
        authority: {
          version: 1, sourceId: pVis.sourceId, sourceIncarnation: w1.sourceIncarnation,
          principal: { kind: 'local_cli', id: w1.principalId }, remote: false, scopes: ['write'], operations: null, slugPrefixes: null,
        },
        state: 'queued', outcome: null, error_code: null, error_message: null, error_detail: null,
        topology_generation: null, execution_token: null, claim_expires_at: null, recovery: null,
        recovery_bytes: 0, worktree_id: null, intent_bytes: 0, terminal_reservation: 4096,
        blocked_reason: null, compacted: false, publication_started: false,
        created_at: new Date().toISOString(), updated_at: new Date().toISOString(), completed_at: null,
      };
      await expect(prepareManagedFactsMutation(engine, staleWorldRow, { engine: engine.kind })).rejects.toMatchObject({ code: 'revision_conflict' });

      // 26b. Privacy hard-blocker #2 (local + remote: true): metadata-only put_page adding readable_by MUST invalidate policy_hash, replace authority_request_id, and defense-in-depth MUST block carriedOrigin targeting a third-party entity page (even with visibility:'private').
      const pRead = await insertInlinePage(engine, { slug: 'notes/privacy-race-readers' });
      const r1Read = await seedCommittedRequest(engine, { slug: pRead.slug, pageId: pRead.id, revision: pRead.revision, remote: false });
      const snapRd1 = (await engine.readPageSnapshot(pRead.slug, { sourceId: pRead.sourceId }))!;
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: r1Read.id, operation: 'put_page', source_id: pRead.sourceId,
          source_incarnation: r1Read.sourceIncarnation, slug: pRead.slug, worktree_id: null,
          principal_kind: 'local_cli', principal_id: r1Read.principalId,
          intent: {}, authority: {
            version: 1, sourceId: pRead.sourceId, sourceIncarnation: r1Read.sourceIncarnation,
            principal: { kind: 'local_cli', id: r1Read.principalId }, remote: false, scopes: ['write'], operations: null, slugPrefixes: null,
          },
        }, snapRd1, { facts_backstop: { queued: true } }, { observedRevision: snapRd1.revision, embeddingCurrent: true, apply: async () => ({}) });
      });
      const covRd1 = await readDerivedCoverageRowSql(engine, pRead.id, 'facts_backstop');
      const r2ReadRev = randomUUID();
      await engine.executeRaw(
        `UPDATE pages SET knowledge_revision = $1::uuid, frontmatter = $2::jsonb WHERE id = $3`,
        [r2ReadRev, JSON.stringify({ readable_by: ['alice-example'] }), pRead.id],
      );
      const r2Read = await seedCommittedRequest(engine, { slug: pRead.slug, pageId: pRead.id, revision: r2ReadRev, remote: true });
      const snapRd2 = (await engine.readPageSnapshot(pRead.slug, { sourceId: pRead.sourceId }))!;
      await engine.transaction(async (tx) => {
        await queuePublicationEffects(tx, {
          id: r2Read.id, operation: 'put_page', source_id: pRead.sourceId,
          source_incarnation: r2Read.sourceIncarnation, slug: pRead.slug, worktree_id: null,
          principal_kind: 'local_cli', principal_id: r2Read.principalId,
          intent: {}, authority: {
            version: 1, sourceId: pRead.sourceId, sourceIncarnation: r2Read.sourceIncarnation,
            principal: { kind: 'local_cli', id: r2Read.principalId }, remote: true, scopes: ['write'], operations: null, slugPrefixes: null,
          },
        }, snapRd2, { facts_backstop: { queued: true } }, { observedRevision: snapRd2.revision, embeddingCurrent: true, apply: async () => ({}) }, { beforeSnapshot: snapRd1 });
      });
      const covRd2 = await readDerivedCoverageRowSql(engine, pRead.id, 'facts_backstop');
      expect(covRd2?.authority_request_id).toBe(r2Read.id);
      expect(covRd2?.policy_hash).not.toBe(covRd1!.policy_hash);
      expect(covRd2?.write_policy?.remote_write).toBe(true);

      // Defense-in-depth check on readable_by for third-party entity page even with visibility:'private' (local & remote: true):
      await engine.executeRaw(
        `UPDATE page_extraction_state SET authority_request_id = $1::uuid, write_policy = jsonb_set(COALESCE(write_policy, '{}'::jsonb), '{authority_revision}', to_jsonb($2::text)) WHERE page_id = $3 AND pipeline = 'facts_backstop'`,
        [r1Read.id, r2ReadRev, pRead.id],
      );
      const staleReaderRow: WriteRequest = {
        ...staleWorldRow,
        id: randomUUID(), request_id: randomUUID(),
        source_incarnation: r1Read.sourceIncarnation, principal_id: r1Read.principalId,
        intent: {
          kind: 'managed_facts_entity', batchKey: 'batch-readers-leak', originalRequestId: r1Read.id,
          origin: { slug: pRead.slug, pageId: pRead.id, revision: pRead.revision },
          facts: [{
            claim: 'Member-restricted claim must not land on third-party page', kind: 'fact', entity_slug: alice.slug,
            visibility: 'private', source_page_id: pRead.id, source_slug: pRead.slug,
          }],
        },
        authority: {
          ...staleWorldRow.authority, sourceIncarnation: r1Read.sourceIncarnation,
          principal: { kind: 'local_cli', id: r1Read.principalId },
        },
      };
      await expect(prepareManagedFactsMutation(engine, staleReaderRow, { engine: engine.kind })).rejects.toMatchObject({ code: 'revision_conflict' });
      const staleReaderRemoteRow: WriteRequest = {
        ...staleReaderRow,
        id: randomUUID(), request_id: randomUUID(),
        authority: { ...staleReaderRow.authority, remote: true },
      };
      await expect(prepareManagedFactsMutation(engine, staleReaderRemoteRow, { engine: engine.kind })).rejects.toMatchObject({
        code: expect.stringMatching(/^(revision_conflict|not_found|permission_denied)$/),
      });
      await engine.setConfig('facts.default_visibility', 'private');

      // 26c. Segmented Window-2 JobDeferredError('writer_lock_unavailable') clears dispatched_at so Attempt 2 resumes Window 2 instead of ambiguous_held.
      const bigBody = Array.from({ length: 400 }, (_, i) => `Section ${i}: Alice Example coordinates durable workstream ${i} with Acme Example.`).join('\n\n');
      const segWl = await insertSegmentedPage(engine, { slug: 'notes/seg-w2-writer-lock', doc: `## Part 1\n\n${bigBody}\n\n## Part 2\n\n${bigBody}\n` });
      const basePol = computeFactsPolicyHash({ notabilityFilter: 'all', visibility: 'private', originKind: 'mcp:put_page' });
      await markFactsPending(engine, {
        pageId: segWl.id, revision: segWl.revision, compiledTruth: null, segmented: true, bodyGeneration: segWl.bodyGeneration,
        policyHash: basePol, writePolicy: { origin_kind: 'mcp:put_page', pending_revision: segWl.revision, authority_body_generation: segWl.bodyGeneration },
      });
      let wlCalls = 0;
      configureGateway({ chat_model: 'openai:gpt-4o-mini', env: { OPENAI_API_KEY: 'sk-test' } });
      __setChatTransportForTests(async () => {
        wlCalls++;
        if (wlCalls === 2) {
          throw new JobDeferredError('writer_lock_unavailable', 'canonical writer busy on window 2', 5_000);
        }
        return { text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'gpt-4o-mini', providerId: 'openai', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
      });
      const jobWl = await queue.add('facts-absorb', {
        slug: segWl.slug, sourceId: segWl.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${segWl.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: segWl.id, revision: segWl.revision,
      }, { queue: 'default', max_attempts: 5 });
      const clWl1 = await queue.claim('w-wl-1', 60_000, 'default', ['facts-absorb']);
      const acWl1 = new AbortController();
      await expect(handler(buildJobContext(engine, queue, clWl1!, clWl1!.lock_token!, acWl1.signal, acWl1.signal))).rejects.toThrow(/writer busy|JobDeferredError/);
      expect(wlCalls).toBe(2);
      const covWl1 = await readDerivedCoverageRowSql(engine, segWl.id, 'facts_backstop');
      expect(covWl1?.outcome).toBe('deferred');
      expect(covWl1?.last_error_code).toBe('writer_lock_unavailable');
      expect(covWl1?.dispatched_at).toBeNull();
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'waiting', lock_token = NULL, lock_until = NULL WHERE id = $1`, [jobWl.id]);
      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = NULL WHERE page_id = $1`, [segWl.id]);
      const clWl2 = await queue.claim('w-wl-2', 60_000, 'default', ['facts-absorb']);
      const acWl2 = new AbortController();
      await handler(buildJobContext(engine, queue, clWl2!, clWl2!.lock_token!, acWl2.signal, acWl2.signal));
      const covWl2 = await readDerivedCoverageRowSql(engine, segWl.id, 'facts_backstop');
      expect(covWl2?.outcome).toBe('covered_empty');

      // 26d. Segmented Window-2 revision_conflict clears dispatched_at so Attempt 2 resumes Window 2 instead of ambiguous_held.
      const segRc = await insertSegmentedPage(engine, { slug: 'notes/seg-w2-rev-conflict', doc: `## Part 1\n\n${bigBody}\n\n## Part 2\n\n${bigBody}\n` });
      await markFactsPending(engine, {
        pageId: segRc.id, revision: segRc.revision, compiledTruth: null, segmented: true, bodyGeneration: segRc.bodyGeneration,
        policyHash: basePol, writePolicy: { origin_kind: 'mcp:put_page', pending_revision: segRc.revision, authority_body_generation: segRc.bodyGeneration },
      });
      let rcCalls = 0;
      __setChatTransportForTests(async () => {
        rcCalls++;
        if (rcCalls === 2) {
          throw Object.assign(new Error('target entity revision_conflict on window 2'), { code: 'revision_conflict' });
        }
        return { text: '{"facts":[]}', blocks: [], stopReason: 'end', model: 'gpt-4o-mini', providerId: 'openai', usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult;
      });
      const jobRc = await queue.add('facts-absorb', {
        slug: segRc.slug, sourceId: segRc.sourceId, source: 'mcp:put_page',
        sessionId: `put_page:${segRc.slug}`, notabilityFilter: 'all', visibility: 'private',
        page_id: segRc.id, revision: segRc.revision,
      }, { queue: 'default', max_attempts: 5 });
      const clRc1 = await queue.claim('w-rc-1', 60_000, 'default', ['facts-absorb']);
      const acRc1 = new AbortController();
      await expect(handler(buildJobContext(engine, queue, clRc1!, clRc1!.lock_token!, acRc1.signal, acRc1.signal))).rejects.toThrow(/revision_conflict|provider_error/);
      expect(rcCalls).toBe(2);
      const covRc1 = await readDerivedCoverageRowSql(engine, segRc.id, 'facts_backstop');
      expect(covRc1?.outcome).toBe('failed');
      expect(covRc1?.dispatched_at).toBeNull();
      await engine.executeRaw(`UPDATE minion_jobs SET status = 'waiting', lock_token = NULL, lock_until = NULL WHERE id = $1`, [jobRc.id]);
      await engine.executeRaw(`UPDATE page_extraction_state SET next_retry_at = NULL WHERE page_id = $1`, [segRc.id]);
      const clRc2 = await queue.claim('w-rc-2', 60_000, 'default', ['facts-absorb']);
      const acRc2 = new AbortController();
      await handler(buildJobContext(engine, queue, clRc2!, clRc2!.lock_token!, acRc2.signal, acRc2.signal));
      const covRc2 = await readDerivedCoverageRowSql(engine, segRc.id, 'facts_backstop');
      expect(covRc2?.outcome).toBe('covered_empty');

      // 26e. resetHeldDerivedCoverageForRetrySql unholds carried R1->R2 held rows when expectedRevision equals liveRev R2 (both transient_budget_only and all).
      const pCarry = await insertInlinePage(engine, { slug: 'notes/carried-r1-r2-liverev-retry' });
      const r1Carry = pCarry.revision;
      const r2Carry = randomUUID();
      const hashCarry = computeExtractableContentHash(pCarry.body);
      const clCarry = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', readRevision: r1Carry, extractableHash: hashCarry,
        policyHash: basePol, owner: 'job:26e', idempotencyKey: 'key-26e',
      });
      expect(clCarry.claimed).toBe(true);
      if (!clCarry.claimed) throw new Error('expected claim');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', readRevision: r1Carry, outcome: 'budget_exhausted',
        attemptId: clCarry.attemptId, budgetDelta: 5, errorCode: 'provider_error',
      });
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r2Carry, pCarry.id]);
      await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', readRevision: r2Carry, extractableHash: hashCarry,
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', mode: 'transient_budget_only', expectedRevision: r2Carry,
      })).toBe(1);
      const afterBudReset = await readDerivedCoverageRowSql(engine, pCarry.id, 'facts_backstop');
      expect(afterBudReset?.outcome).toBe('pending');
      expect(afterBudReset?.failure_budget_spent).toBe(0);

      // Same check for ambiguous_held + mode='all' on expectedRevision = liveRev R2:
      const clAmb = await claimDerivedCoverageLeaseSql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', readRevision: r2Carry, extractableHash: hashCarry,
        policyHash: basePol, owner: 'job:26e-amb', idempotencyKey: 'key-26e-amb',
      });
      if (!clAmb.claimed) throw new Error('expected claim');
      await recordDerivedCoverageOutcomeSql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', readRevision: r2Carry, outcome: 'ambiguous_held',
        attemptId: clAmb.attemptId, budgetDelta: 1, errorCode: 'post_dispatch_unknown',
      });
      const r3Carry = randomUUID();
      await engine.executeRaw(`UPDATE pages SET knowledge_revision = $1::uuid WHERE id = $2`, [r3Carry, pCarry.id]);
      await advanceCoveredRevisionOnNonBodyWriteSql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', readRevision: r3Carry, extractableHash: hashCarry,
      });
      expect(await resetHeldDerivedCoverageForRetrySql(engine, {
        pageId: pCarry.id, pipeline: 'facts_backstop', mode: 'all', expectedRevision: r3Carry,
      })).toBe(1);
      expect((await readDerivedCoverageRowSql(engine, pCarry.id, 'facts_backstop'))?.outcome).toBe('pending');
    });
  });
}
