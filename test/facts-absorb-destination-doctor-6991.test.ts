/**
 * GST-6991 (PR 1): truthful doctor `facts_extraction_health`, destination target
 * attribution (`originalRequestId` -> refused destination slug/reason),
 * `skipped`-aware unresolved accounting, pre-fix upgrade discovery, and
 * `remote: true` redaction.
 *
 * 100% generic synthetic fixtures only (R34/R133/R153). Runs on PGLite and
 * Postgres (`testBackends()`), plus a real fresh-install CLI journey.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { __resetFactsDrainNoticesForTests, runFactsDrain, takeFactsDrainNotice } from '../src/core/facts/drain.ts';
import { JobRefusedError, UnrecoverableError } from '../src/core/minions/errors.ts';
import { jobRefusal } from '../src/core/minions/refusal.ts';
import { stripFactsAttributionSuffix } from '../src/core/minions/error-classify.ts';
import { _resetLlmHaltCooldownsForTests, llmHaltCooldownRemainingMs, withFactsAbsorbHaltCooldown } from '../src/core/minions/llm-halt-cooldown.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { classifyDeadFactsAbsorb, factsAbsorbWriteKey, FACTS_ABSORB_RETRY_STATE_KEY, readDeadFactsAbsorbRetry, updateDeadFactsAbsorbKeys } from '../src/core/facts/dead-absorb-retry.ts';
import { classifyJobError } from '../src/core/minions/error-classify.ts';
import { writeFactsAbsorbFailure } from '../src/core/facts/absorb-log.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { inspectManagedFactsBatchRefusals } from '../src/core/persistence/facts-maintenance.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import type { ManagedBrain } from './helpers/managed-brain.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { waitFor } from './helpers/wait-for.ts';
import { gb, oneDocument } from './helpers/agent-journey.ts';
import { withEnv } from './helpers/with-env.ts';

const USAGE = { input_tokens: 12, output_tokens: 12, cache_read_tokens: 0, cache_creation_tokens: 0 };
const CHAT_MODEL = 'anthropic:claude-sonnet-4-6';

async function runDoctorCheck(
  engine: ManagedBrain['engine'],
  opts: { remote?: boolean; sourceIds?: string[]; entryDeadlineAt?: number } = {},
): Promise<Check> {
  const checks = await factsExtractionEntry.run({
    engine,
    progress: { heartbeat() {} },
    remote: opts.remote,
    sourceIds: opts.sourceIds,
    entryDeadlineAt: opts.entryDeadlineAt,
  } as unknown as DoctorContext) as Check[];
  expect(checks).toHaveLength(1);
  return checks[0]!;
}

async function createPage(brain: ManagedBrain, slug: string, type: string, title: string, body: string, extraFm = ''): Promise<{ requestId: string; rowId: string; pageId: number; revision: string }> {
  const requestId = randomUUID();
  await submitPageMutation(brain.ctx, {
    operation: 'put_page',
    params: {
      slug,
      request_id: requestId,
      content: `---\ntitle: ${title}\ntype: ${type}${extraFm ? `\n${extraFm}` : ''}\n---\n# ${title}\n\n${body}\n`,
    },
  });
  const [req] = await brain.engine.executeRaw<{ id: string }>('SELECT id::text FROM persistence_requests WHERE request_id=$1::uuid', [requestId]);
  const snap = (await brain.engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
  return { requestId, rowId: req!.id, pageId: snap.page.id, revision: snap.revision };
}

async function runDeadFactsAbsorbJob(
  brain: ManagedBrain,
  origin: { slug: string; rowId: string; pageId: number; revision: string },
  extracted: { fact: string; entity: string },
) {
  configureGateway({
    chat_model: CHAT_MODEL,
    embedding_model: 'openai:text-embedding-3-large',
    embedding_dimensions: 1536,
    env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' },
  });
  __setChatTransportForTests(async (): Promise<ChatResult> => ({
    text: JSON.stringify({
      facts: [{ fact: extracted.fact, kind: 'fact', entity: extracted.entity, confidence: 0.95, notability: 'high' }],
    }),
    blocks: [],
    stopReason: 'end',
    usage: USAGE,
    model: CHAT_MODEL,
    providerId: 'anthropic',
  }));
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array(1536).fill(0.01)) })) as never);

  // The page's own facts effect queues a job under this key too; once the consumer is stopped, none can appear between the delete and the add.
  await disposePersistenceConsumer(brain.engine);
  await brain.engine.executeRaw("DELETE FROM minion_jobs WHERE name='facts-absorb' AND status='waiting'");
  const queue = new MinionQueue(brain.engine);
  const job = await queue.add('facts-absorb', {
    slug: origin.slug,
    sourceId: 'default',
    source: 'mcp:put_page',
    sessionId: `put_page:${origin.slug}`,
    notabilityFilter: 'all',
    visibility: 'private',
    persistence_request_id: origin.rowId,
    page_id: origin.pageId,
    revision: origin.revision,
  }, { queue: 'gst-6991-test', idempotency_key: factsAbsorbWriteKey(origin.rowId), max_attempts: 5, backoff_delay: 1_000 });

  const worker = new MinionWorker(brain.engine, { pollInterval: 25, queue: 'gst-6991-test' });
  worker.register('facts-absorb', makeFactsAbsorbHandler(brain.engine));
  const loop = worker.start();
  try {
    await waitFor(async () => (await queue.getJob(job.id))?.status === 'dead', { timeoutMs: 20_000, label: 'facts-absorb job dead' });
    return (await queue.getJob(job.id))!;
  } finally {
    worker.stop();
    await loop;
    __setChatTransportForTests(null);
    __setEmbedTransportForTests(null);
    resetGateway();
  }
}

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`GST-6991 PR 1 [${backend}]: destination attribution & truthful facts_extraction_health`, () => {
    test('canonical_file_missing on destination B with clean origin A: warns volume/age-independently, names destination B, survives skipped jobs', () => managedBrain(async brain => {
      const { engine, root } = brain;
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('embedding_disabled', 'true');
      const originSlug = 'notes/origin-alpha';
      const destSlug = 'companies/acme-example';
      await createPage(brain, destSlug, 'company', 'Acme Example', 'Acme Example builds synthetic widgets.');
      const origin = await createPage(brain, originSlug, 'note', 'Origin Alpha',
        'Acme Example ships weekly synthetic release kits for partner teams across the region. '.repeat(4));

      // Remove destination canonical file outside coordinated publication; origin stays untouched.
      const destFile = join(root, `${destSlug}.md`);
      unlinkSync(destFile);

      const deadJob = await runDeadFactsAbsorbJob(brain, { slug: originSlug, ...origin }, {
        fact: 'Acme Example ships weekly synthetic release kits.',
        entity: destSlug,
      });

      expect(deadJob.attempts_made).toBe(1);
      expect(deadJob.error_text).toContain('The canonical file was removed outside coordinated publication.');
      expect(deadJob.error_text).toContain(destSlug);
      expect(deadJob.error_text).toContain('canonical_file_missing');
      expect(deadJob.error_text).toContain(origin.rowId);

      const refusal = (deadJob.result as Record<string, any>)?.refusal;
      expect(refusal).toMatchObject({
        code: 'source_changed',
        reason: 'canonical_file_missing',
        origin_slug: originSlug,
        original_request_id: origin.rowId,
        target_slug: destSlug,
      });
      expect(typeof refusal.target_request_id).toBe('string');

      // ingest_log row attributes destination + reason + originalRequestId while preserving origin source_ref
      const [logRow] = await engine.executeRaw<{ source_ref: string; summary: string }>(
        "SELECT source_ref, summary FROM ingest_log WHERE source_type='facts:absorb' ORDER BY id DESC LIMIT 1",
      );
      expect(logRow?.source_ref).toBe(originSlug);
      expect(logRow?.summary).toContain('write_refused:');
      expect(logRow?.summary).toContain(destSlug);
      expect(logRow?.summary).toContain('canonical_file_missing');

      // Doctor warns even with 1 incident (< threshold 10) and names destination + reason
      const freshWarn = await runDoctorCheck(engine);
      expect(freshWarn.status).toBe('warn');
      expect(freshWarn.message).toContain(destSlug);
      expect(freshWarn.message).toContain('canonical_file_missing');
      expect((freshWarn.details as Record<string, any>).facts_absorb).toMatchObject({
        jobs_still_dead: 1,
        dead_jobs: [expect.objectContaining({
          id: deadJob.id,
          slug: originSlug,
          original_request_id: origin.rowId,
          destinations: [expect.objectContaining({
            target_slug: destSlug,
            error_code: 'source_changed',
            reason: 'canonical_file_missing',
            original_request_id: origin.rowId,
          })],
        })],
      });

      // Age > 24h: backdate ingest_log + minion_jobs to 48h ago so 24h incident rows = 0
      await engine.executeRaw("UPDATE ingest_log SET created_at = now() - INTERVAL '48 hours' WHERE source_type='facts:absorb'");
      await engine.executeRaw("UPDATE minion_jobs SET finished_at = now() - INTERVAL '48 hours', updated_at = now() - INTERVAL '48 hours' WHERE id=$1", [deadJob.id]);
      const agedWarn = await runDoctorCheck(engine);
      expect(agedWarn.status).toBe('warn');
      expect(agedWarn.message).toContain(destSlug);
      expect((agedWarn.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(1);

      // A newer completed job with { skipped: 'superseded' } MUST NOT clear the dead job
      const queue = new MinionQueue(engine);
      const skippedJob = await queue.add('facts-absorb', { slug: originSlug, sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', finished_at=now(), result=$2::jsonb WHERE id=$1",
        [skippedJob.id, { skipped: 'superseded', slug: originSlug, sourceId: 'default' }],
      );
      const afterSkip = await runDoctorCheck(engine);
      expect(afterSkip.status).toBe('warn');
      expect((afterSkip.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(1);

      // A newer completed job with non-empty refused[] MUST NOT clear the dead job
      const partialRefusedJob = await queue.add('facts-absorb', { slug: originSlug, sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', finished_at=now(), result=$2::jsonb WHERE id=$1",
        [partialRefusedJob.id, { inserted: 1, refused: [{ slug: destSlug, code: 'revision_conflict', request_id: randomUUID() }] }],
      );
      const afterPartial = await runDoctorCheck(engine);
      expect(afterPartial.status).toBe('warn');
      expect((afterPartial.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(1);

      // A genuine non-skipped completed extraction with 0 refusals clears the dead job
      const cleanJob = await queue.add('facts-absorb', { slug: originSlug, sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', finished_at=now(), result=$2::jsonb WHERE id=$1",
        [cleanJob.id, { inserted: 1, duplicate: 0, superseded: 0, fact_ids: [1], entity_slugs: [destSlug] }],
      );
      const afterClean = await runDoctorCheck(engine);
      expect(afterClean.status).toBe('ok');
      expect((afterClean.details as Record<string, any>)?.facts_absorb?.jobs_still_dead ?? 0).toBe(0);
    }, { databaseUrl }), 120_000);

    test('file_database_drift on destination B: local names destination; remote: true warns while redacting all slugs/paths and enforcing source scope', () => managedBrain(async brain => {
      const { engine, root } = brain;
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('embedding_disabled', 'true');
      const originSlug = 'notes/origin-beta';
      const destSlug = 'people/alice-example';
      await createPage(brain, destSlug, 'person', 'Alice Example', 'Alice Example leads synthetic platform ops.');
      const origin = await createPage(brain, originSlug, 'note', 'Origin Beta',
        'Alice Example coordinates quarterly synthetic drills for the operations crew. '.repeat(4));

      // Uncoordinated local edit on destination; origin remains clean.
      appendFileSync(join(root, `${destSlug}.md`), '\nUncoordinated local edit on destination.\n');

      const deadJob = await runDeadFactsAbsorbJob(brain, { slug: originSlug, ...origin }, {
        fact: 'Alice Example coordinates quarterly synthetic drills.',
        entity: destSlug,
      });

      expect(deadJob.error_text).toContain('The canonical file contains an uncoordinated local edit.');
      expect(deadJob.error_text).toContain(destSlug);
      expect(deadJob.error_text).toContain('file_database_drift');

      const localCheck = await runDoctorCheck(engine, { remote: false });
      expect(localCheck.status).toBe('warn');
      expect(localCheck.message).toContain(destSlug);
      expect(localCheck.message).toContain('file_database_drift');

      // Remote caller still sees status: 'warn' + count + reason, with ZERO origin/destination slugs or local paths
      const remoteCheck = await runDoctorCheck(engine, { remote: true });
      expect(remoteCheck.status).toBe('warn');
      const remoteJson = JSON.stringify(remoteCheck);
      expect(remoteJson).not.toContain(originSlug);
      expect(remoteJson).not.toContain(destSlug);
      expect(remoteJson).not.toContain(root);
      const remoteDead = (remoteCheck.details as Record<string, any>).facts_absorb;
      expect(remoteDead.jobs_still_dead).toBe(1);
      expect(remoteDead.dead_jobs).toHaveLength(1);
      expect(remoteDead.dead_jobs[0]).toMatchObject({
        id: deadJob.id,
        source_id: 'default',
        destinations: [{
          error_code: 'source_changed',
          reason: 'file_database_drift',
        }],
      });
      expect(remoteDead.dead_jobs[0].slug).toBeUndefined();
      expect(remoteDead.dead_jobs[0].destinations[0].target_slug).toBeUndefined();
      expect(remoteDead.dead_jobs[0].destinations[0].origin_slug).toBeUndefined();
      expect(remoteDead.dead_jobs[0].destinations[0].error_message).toBeUndefined();

      // Remote caller scoped to a different source sees ok and 0 dead jobs
      const otherSourceCheck = await runDoctorCheck(engine, { remote: true, sourceIds: ['other-source'] });
      expect(otherSourceCheck.status).toBe('ok');
      expect(JSON.stringify(otherSourceCheck)).not.toContain(originSlug);
      expect(JSON.stringify(otherSourceCheck)).not.toContain(destSlug);
    }, { databaseUrl }), 120_000);

    test('pre-fix upgrade proof: pre-existing <24h and >24h dead jobs with bare error_text & NULL result retroactively resolve destinations and drop once follow-up commits', () => managedBrain(async brain => {
      const { engine, root } = brain;
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('embedding_disabled', 'true');
      const destMissing = 'companies/acme-example';
      const destDrift = 'people/alice-example';
      const originA = 'notes/origin-upgrade-a';
      const originB = 'notes/origin-upgrade-b';

      await createPage(brain, destMissing, 'company', 'Acme Example', 'Acme Example synthetic baseline.');
      await createPage(brain, destDrift, 'person', 'Alice Example', 'Alice Example synthetic baseline.');
      const pageA = await createPage(brain, originA, 'note', 'Upgrade Origin A', 'Acme Example runs synthetic nightlies every Tuesday. '.repeat(4));
      const pageB = await createPage(brain, originB, 'note', 'Upgrade Origin B', 'Alice Example maintains the synthetic runbook daily. '.repeat(4));

      const driftFile = join(root, `${destDrift}.md`);
      const driftPristine = readFileSync(driftFile, 'utf8');
      unlinkSync(join(root, `${destMissing}.md`));
      appendFileSync(driftFile, '\nUncoordinated local edit before upgrade.\n');

      const jobA = await runDeadFactsAbsorbJob(brain, { slug: originA, ...pageA }, { fact: 'Acme Example runs synthetic nightlies.', entity: destMissing });
      const jobB = await runDeadFactsAbsorbJob(brain, { slug: originB, ...pageB }, { fact: 'Alice Example maintains the synthetic runbook.', entity: destDrift });

      // Simulate pre-fix v0.60.851.0 rows: bare verbatim error_text, result = NULL, jobA >24h old (72h) with no 24h ingest_log, jobB <24h old
      await engine.executeRaw(
        "UPDATE minion_jobs SET error_text='The canonical file was removed outside coordinated publication.', result=NULL, finished_at=now()-INTERVAL '72 hours', updated_at=now()-INTERVAL '72 hours' WHERE id=$1",
        [jobA.id],
      );
      await engine.executeRaw(
        "UPDATE minion_jobs SET error_text='The canonical file contains an uncoordinated local edit.', result=NULL WHERE id=$1",
        [jobB.id],
      );
      await engine.executeRaw("DELETE FROM ingest_log WHERE source_type='facts:absorb' AND source_ref=$1", [originA]);

      // Add a falsely-skipped newer job on originA
      const skippedA = await new MinionQueue(engine).add('facts-absorb', { slug: originA, sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', finished_at=now(), result=$2::jsonb WHERE id=$1",
        [skippedA.id, { skipped: 'superseded', slug: originA, sourceId: 'default' }],
      );

      // Upgraded doctor retroactively discovers BOTH destinations from persistence_requests via originalRequestId
      const upgraded = await runDoctorCheck(engine);
      expect(upgraded.status).toBe('warn');
      const factsAbsorb = (upgraded.details as Record<string, any>).facts_absorb;
      expect(factsAbsorb.jobs_still_dead).toBe(2);
      const allDests = factsAbsorb.dead_jobs.flatMap((j: any) => j.destinations ?? []);
      expect(allDests).toEqual(expect.arrayContaining([
        expect.objectContaining({ target_slug: destMissing, reason: 'canonical_file_missing', original_request_id: pageA.rowId }),
        expect.objectContaining({ target_slug: destDrift, reason: 'file_database_drift', original_request_id: pageB.rowId }),
      ]));

      // Clean destDrift and replay jobB's handler directly (leaving jobB status='dead' in minion_jobs) with 0 LLM calls -> follow-up batch commits -> jobB drops out while jobA remains warned
      writeFileSync(driftFile, driftPristine);
      configureGateway({
        chat_model: CHAT_MODEL,
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
        env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' },
      });
      __setChatTransportForTests(async () => { throw new Error('follow-up replay must not call LLM'); });
      try {
        const replayed = await makeFactsAbsorbHandler(engine)({ ...jobB, signal: new AbortController().signal } as never) as Record<string, any>;
        expect(replayed?.facts_inserted ?? replayed?.inserted).toBe(1);
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }

      const afterSettleB = await runDoctorCheck(engine);
      expect(afterSettleB.status).toBe('warn');
      expect((afterSettleB.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(1);
      expect((afterSettleB.details as Record<string, any>).facts_absorb.dead_jobs[0].id).toBe(jobA.id);
    }, { databaseUrl }), 120_000);

    test('Pass 1 regressions: skipped_reason/fence_refused non-supersession, exhausted retry clear, conversation sourceIds isolation, retryJob clears stale result, and entryDeadlineAt truncation', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const queue = new MinionQueue(engine);

      // (a) skipped_reason and fence_refused completions do NOT supersede an earlier dead job.
      const deadJob = await queue.add('facts-absorb', { slug: 'notes/origin-skip-reason', sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='dead', error_text='source_changed', result=$2::jsonb, finished_at=now()-INTERVAL '30 hours', updated_at=now()-INTERVAL '30 hours' WHERE id=$1",
        [deadJob.id, {
          job_outcome: 'refused',
          refusal: {
            code: 'source_changed',
            origin_slug: 'notes/origin-skip-reason',
            target_slug: 'entities/stale-target',
            target_request_id: randomUUID(),
            reason: 'canonical_file_missing',
          },
        }],
      );
      const skippedReasonJob = await queue.add('facts-absorb', { slug: 'notes/origin-skip-reason', sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', result=$2::jsonb, finished_at=now(), updated_at=now() WHERE id=$1",
        [skippedReasonJob.id, { mode: 'inline', inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], skipped_reason: 'malformed_output' }],
      );
      const fenceRefusedJob = await queue.add('facts-absorb', { slug: 'notes/origin-skip-reason', sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', result=$2::jsonb, finished_at=now(), updated_at=now() WHERE id=$1",
        [fenceRefusedJob.id, { mode: 'inline', inserted: 0, fence_refused: 1 }],
      );
      const afterNonClean = await runDoctorCheck(engine);
      expect(afterNonClean.status).toBe('warn');
      expect((afterNonClean.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(1);

      // (b) entryDeadlineAt already elapsed -> fail-closed truncated: true and status='warn'.
      const timedOut = await runDoctorCheck(engine, { entryDeadlineAt: Date.now() - 1000 });
      expect(timedOut.status).toBe('warn');
      expect((timedOut.details as Record<string, any>).facts_absorb.truncated).toBe(true);

      // (c) retryJob clears stale result so a later non-refusal failure does not inherit stale target attribution.
      const retried = await queue.retryJob(deadJob.id);
      expect(retried?.status).toBe('waiting');
      expect(retried?.result).toBeNull();
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='dead', error_text='transient failure without refusal', finished_at=now(), updated_at=now() WHERE id=$1",
        [deadJob.id],
      );
      const afterNonRefusal = await runDoctorCheck(engine);
      expect((afterNonRefusal.details as Record<string, any>).facts_absorb.dead_jobs[0].destinations).toBeUndefined();

      // (d) Exhausted retry entry cleared when a newer clean completed job lands.
      const reqId = randomUUID();
      const exKey = factsAbsorbWriteKey(reqId);
      const exJob = await queue.add('facts-absorb', { slug: 'notes/exhausted-origin', sourceId: 'default', persistence_request_id: reqId }, { queue: 'default', idempotency_key: exKey });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='dead', error_text='[facts-extract] provider_error (model=test) (cause=network)', finished_at=now()-INTERVAL '48 hours', updated_at=now()-INTERVAL '48 hours' WHERE id=$1",
        [exJob.id],
      );
      await engine.setConfig(FACTS_ABSORB_RETRY_STATE_KEY, JSON.stringify({
        version: 1,
        keys: {
          [exKey]: {
            job_id: exJob.id, slug: 'notes/exhausted-origin', source_id: 'default',
            class: 'provider', first_dead_at: new Date(Date.now() - 48 * 3600_000).toISOString(),
            resubmits: 3, last_resubmit_at: new Date(Date.now() - 2 * 3600_000).toISOString(), cleared_at: null,
          },
        },
      }));
      // Resolve both deadJob and exJob with newer clean completed jobs.
      const clean1 = await queue.add('facts-absorb', { slug: 'notes/origin-skip-reason', sourceId: 'default' }, { queue: 'default' });
      const clean2 = await queue.add('facts-absorb', { slug: 'notes/exhausted-origin', sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='completed', result=$2::jsonb, finished_at=now(), updated_at=now() WHERE id=ANY($1::int[])",
        [[clean1.id, clean2.id], { mode: 'inline', inserted: 1, duplicate: 0, superseded: 0, fact_ids: [] }],
      );
      const afterExhaustedResolved = await runDoctorCheck(engine);
      expect(afterExhaustedResolved.status).toBe('ok');
      expect((afterExhaustedResolved.details as Record<string, any>)?.facts_absorb_retry?.exhausted ?? []).toHaveLength(0);

      // (e) conversationPipelineNote enforces sourceIds confinement for remote callers.
      await createPage(brain, 'conversations/private-default-chat', 'conversation', 'Private Default Chat', 'Conversation text.');
      const localCheck = await runDoctorCheck(engine, { remote: false });
      expect((localCheck.details as Record<string, any>)?.conversation_pipeline?.pages).toBe(1);
      const scopedOther = await runDoctorCheck(engine, { remote: true, sourceIds: ['other-source'] });
      expect(scopedOther.message).not.toContain('conversation_pipeline');
      expect((scopedOther.details as Record<string, any>)?.conversation_pipeline).toBeUndefined();
      const scopedEmpty = await runDoctorCheck(engine, { remote: true, sourceIds: [] });
      expect((scopedEmpty.details as Record<string, any>)?.conversation_pipeline).toBeUndefined();
    }, { databaseUrl }), 120_000);

    test('Pass 1 regressions: compacted multi-entity batch fails closed, partial entity-moved-retry preserves unfollowed multi-part refusal, and 101-row scan cap sets truncated', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const { digest } = await import('../src/core/persistence/digest.ts');
      const reqIdOf = (batchKey: string, slug: string, part = 1): string => {
        const hex = digest(part === 1 ? [batchKey, slug] : [batchKey, slug, part]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };

      const destA = 'entities/entity-alpha';
      const destB = 'entities/entity-beta';
      for (const [slug, title] of [[destA, 'Alpha'], [destB, 'Beta']]) {
        await createPage(brain, slug, 'entity', title, 'Entity page.');
      }
      const origRes = await createPage(brain, 'notes/compacted-origin', 'note', 'Compacted Origin', 'Mentions Alpha and Beta.');
      const origReqId = origRes.rowId;
      const [origRow] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [origReqId]);
      const principal = { kind: origRow.principal_kind, id: origRow.principal_id };
      const rootBatchKey = digest(['managed-facts-v1', principal, origRow.source_incarnation, origRow.id]);

      // (a) Compacted multi-entity batch: entity A committed (outcome.batch_key set), entity B failed (outcome={}),
      // completion compacted (intent=NULL, compacted=true, state='conflict').
      const entAId = randomUUID();
      const entBId = randomUUID();
      const compId = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, state, intent, outcome, compacted, error_code)
           VALUES
             ($1::uuid, $2::uuid, 'd-a', $14::jsonb, 0, 0, 'extract_facts', $8, $9::uuid, $10, $11, $12, 'committed', NULL, $3::jsonb, true, NULL),
             ($4::uuid, $5::uuid, 'd-b', $14::jsonb, 0, 0, 'extract_facts', $8, $9::uuid, $10, $11, $13, 'conflict', NULL, '{}'::jsonb, true, 'source_changed'),
             ($6::uuid, $7::uuid, 'd-c', $14::jsonb, 0, 0, 'extract_facts', $8, $9::uuid, $10, $11, '__managed_facts_complete__', 'conflict', NULL, '{}'::jsonb, true, 'source_changed')`,
          [
            entAId, reqIdOf(rootBatchKey, destA), { kind: 'managed_facts_entity', batch_key: rootBatchKey },
            entBId, reqIdOf(rootBatchKey, destB),
            compId, reqIdOf(rootBatchKey, '__managed_facts_complete__'),
            origRow.source_id, origRow.source_incarnation, origRow.principal_kind, origRow.principal_id, destA, destB, origRow.authority,
          ],
        );
      });
      // Must fail closed (return null, NEVER { resolved: true }) and perform zero unindexed TOAST scan!
      const compactedCheck = await inspectManagedFactsBatchRefusals(engine, origReqId);
      expect(compactedCheck).toBeNull();

      // (b) Multi-part entity: root has part 1 (revision_conflict) + part 2 (source_changed);
      // entity-moved-retry commits ONLY part 1 -> must remain unresolved with part 2!
      const origRes2 = await createPage(brain, 'notes/multipart-origin', 'note', 'Multipart Origin', 'Content.');
      const origReqId2 = origRes2.rowId;
      const [origRow2] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [origReqId2]);
      const rootKey2 = digest(['managed-facts-v1', principal, origRow2.source_incarnation, origRow2.id]);
      const followKey2 = digest([rootKey2, 'entity-moved-retry', 1]);
      const p1Id = randomUUID();
      const p2Id = randomUUID();
      const rCompId = randomUUID();
      const f1Id = randomUUID();
      const fCompId = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, state, intent, outcome, error_code, error_detail)
           VALUES
             ($1::uuid, $2::uuid, 'd-p1', $16::jsonb, 0, 0, 'extract_facts', $11, $12::uuid, $13, $14, $15, 'conflict', $3::jsonb, '{}'::jsonb, 'revision_conflict', '{}'::jsonb),
             ($4::uuid, $5::uuid, 'd-p2', $16::jsonb, 0, 0, 'extract_facts', $11, $12::uuid, $13, $14, $15, 'conflict', $6::jsonb, '{}'::jsonb, 'source_changed', $7::jsonb),
             ($8::uuid, $9::uuid, 'd-rc', $16::jsonb, 0, 0, 'extract_facts', $11, $12::uuid, $13, $14, '__managed_facts_complete__', 'conflict', $10::jsonb, '{}'::jsonb, 'source_changed', '{}'::jsonb)`,
          [
            p1Id, reqIdOf(rootKey2, destA, 1), { kind: 'managed_facts_entity', batchKey: rootKey2, part: { index: 1, of: 2, deferred_facts: 1, follow_up: [reqIdOf(rootKey2, destA, 2)] }, facts: [{ claim: 'p1' }] },
            p2Id, reqIdOf(rootKey2, destA, 2), { kind: 'managed_facts_entity', batchKey: rootKey2, part: { index: 2, of: 2, deferred_facts: 0, follow_up: [] }, facts: [{ claim: 'p2' }] },
            { reason: 'canonical_file_missing' },
            rCompId, reqIdOf(rootKey2, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey2, children: [p1Id, p2Id] },
            origRow2.source_id, origRow2.source_incarnation, origRow2.principal_kind, origRow2.principal_id, destA, origRow2.authority,
          ],
        );
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, state, intent, outcome)
           VALUES
             ($1::uuid, $2::uuid, 'd-f1', $14::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, $11, 'committed', $3::jsonb, $4::jsonb),
             ($5::uuid, $6::uuid, 'd-fc', $14::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, '__managed_facts_complete__', 'committed', $12::jsonb, $13::jsonb)`,
          [
            f1Id, reqIdOf(followKey2, destA), { kind: 'managed_facts_entity', batchKey: followKey2, facts: [{ claim: 'p1' }] }, { kind: 'managed_facts_entity', batch_key: followKey2 },
            fCompId, reqIdOf(followKey2, '__managed_facts_complete__'),
            origRow2.source_id, origRow2.source_incarnation, origRow2.principal_kind, origRow2.principal_id, destA,
            { kind: 'managed_facts_complete', batchKey: followKey2, children: [f1Id] }, { kind: 'managed_facts_complete', batch_key: followKey2, entity_requests: 1 }, origRow2.authority,
          ],
        );
      });
      const multipartCheck = await inspectManagedFactsBatchRefusals(engine, origReqId2);
      expect(multipartCheck).not.toBeNull();
      expect(multipartCheck!.resolved).toBe(false);
      expect(multipartCheck!.destinations).toHaveLength(1);
      expect(multipartCheck!.destinations[0]!.target_slug).toBe(destA);
      expect(multipartCheck!.destinations[0]!.target_request_id).toBe(reqIdOf(rootKey2, destA, 2));
      expect(multipartCheck!.destinations[0]!.reason).toBe('canonical_file_missing');

      // (c) 101 dead rows hitting DEAD_FACTS_ABSORB_SCAN_LIMIT (100) surfaces truncated: true and status='warn'
      // even when every scanned row resolved via a committed follow-up batch.
      const resolvedOrig = await createPage(brain, 'notes/resolved-cap-origin', 'note', 'Resolved Cap', 'Resolved Cap body.');
      const resolvedOrigId = resolvedOrig.rowId;
      const [resOrigRow] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [resolvedOrigId]);
      const resRootKey = digest(['managed-facts-v1', principal, resOrigRow.source_incarnation, resOrigRow.id]);
      const resEntId = randomUUID();
      const resCompId = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, state, intent, outcome)
           VALUES
             ($1::uuid, $2::uuid, 'd-r1', $14::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, $11, 'committed', $3::jsonb, $4::jsonb),
             ($5::uuid, $6::uuid, 'd-rc', $14::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, '__managed_facts_complete__', 'committed', $12::jsonb, $13::jsonb)`,
          [
            resEntId, reqIdOf(resRootKey, destA), { kind: 'managed_facts_entity', batchKey: resRootKey, facts: [{ claim: 'ok' }] }, { kind: 'managed_facts_entity', batch_key: resRootKey },
            resCompId, reqIdOf(resRootKey, '__managed_facts_complete__'),
            resOrigRow.source_id, resOrigRow.source_incarnation, resOrigRow.principal_kind, resOrigRow.principal_id, destA,
            { kind: 'managed_facts_complete', batchKey: resRootKey, children: [resEntId] }, { kind: 'managed_facts_complete', batch_key: resRootKey, entity_requests: 1 }, resOrigRow.authority,
          ],
        );
      });
      const queue = new MinionQueue(engine);
      // Oldest row (#1): genuinely unresolved dead job (falls past the 100-row cap).
      const oldestUnresolved = await queue.add('facts-absorb', { slug: 'notes/oldest-unresolved', sourceId: 'default' }, { queue: 'default' });
      await engine.executeRaw("UPDATE minion_jobs SET status='dead', error_text='oldest unresolved', finished_at=now()-INTERVAL '48 hours' WHERE id=$1", [oldestUnresolved.id]);
      // Newest 100 rows: dead jobs whose managed-facts batch already committed (all 100 resolve during scan).
      for (let i = 0; i < 100; i++) {
        const j = await queue.add('facts-absorb', { slug: `notes/resolved-cap-${i}`, sourceId: 'default', persistence_request_id: resolvedOrigId }, { queue: 'default' });
        await engine.executeRaw("UPDATE minion_jobs SET status='dead', error_text='resolved later', finished_at=now()-INTERVAL '48 hours' WHERE id=$1", [j.id]);
      }
      const capCheck = await runDoctorCheck(engine);
      expect(capCheck.status).toBe('warn');
      expect((capCheck.details as Record<string, any>).facts_absorb.truncated).toBe(true);
      expect(capCheck.message).toContain('cap');
    }, { databaseUrl }), 120_000);

    test('Pass 1 regressions: get_ingest_log blocks remote leak of restricted destination slug & write_refused preserves long attribution', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const originSlug = 'notes/public-origin-log';
      const secretDest = 'entities/private-restricted-destination-entity-with-long-name-0123456789';
      await createPage(brain, originSlug, 'note', 'Public Origin', 'Public origin content.');
      await createPage(brain, secretDest, 'entity', 'Private Secret Dest', 'Secret destination content.', 'visibility: private');
      const targetReqId = randomUUID();
      const origReqId = randomUUID();
      const err = new OperationError('source_changed', 'The canonical file was modified externally outside coordinated publication.');
      (err as unknown as Record<symbol, unknown>)[Symbol.for('gbrain.factsRefusalAttribution')] = {
        target_slug: secretDest,
        target_request_id: targetReqId,
        original_request_id: origReqId,
        reason: 'file_database_drift',
      };
      await writeFactsAbsorbFailure(engine, originSlug, err, 'default');

      // Local caller sees full attribution without 240-char truncation clipping original_request_id or message.
      const localRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 10 }, { remote: false });
      const localLog = JSON.parse(localRes.content[0]!.text) as Array<Record<string, any>>;
      const localRow = localLog.find(r => r.source_ref === originSlug && r.source_type === 'facts:absorb');
      expect(localRow).toBeDefined();
      expect(localRow!.pages_updated).toEqual([secretDest]);
      expect(localRow!.summary).toContain(`target=${secretDest}`);
      expect(localRow!.summary).toContain(`request_id=${targetReqId}`);
      expect(localRow!.summary).toContain(`original_request_id=${origReqId}`);
      expect(localRow!.summary).toContain('modified externally');

      // Remote world-only reader (no private-pages grant) can read originSlug but NOT private secretDest -> row MUST be hidden!
      const remoteRes = await dispatchToolCall(engine, 'get_ingest_log', { limit: 10 }, {
        remote: true,
        sourceId: 'default',
      });
      const remoteLog = JSON.parse(remoteRes.content[0]!.text) as Array<Record<string, any>>;
      expect(remoteLog.some(r => r.source_ref === originSlug || String(r.summary ?? '').includes(secretDest))).toBe(false);

      // Reverse case (p2/specialist-batched#2): private origin (source_ref) + public destination (pages_updated) -> row MUST ALSO be hidden!
      const privateOrigin = 'notes/private-origin-log';
      const publicDest = 'entities/public-destination-entity';
      await createPage(brain, privateOrigin, 'note', 'Private Origin', 'Private content.', 'visibility: private');
      await createPage(brain, publicDest, 'entity', 'Public Dest', 'Public entity.');
      const err2 = new OperationError('source_changed', 'The canonical file was removed outside coordinated publication.');
      (err2 as unknown as Record<symbol, unknown>)[Symbol.for('gbrain.factsRefusalAttribution')] = {
        target_slug: publicDest,
        target_request_id: randomUUID(),
        original_request_id: randomUUID(),
        reason: 'canonical_file_missing',
      };
      await writeFactsAbsorbFailure(engine, privateOrigin, err2, 'default');
      const remoteRes2 = await dispatchToolCall(engine, 'get_ingest_log', { limit: 20 }, {
        remote: true,
        sourceId: 'default',
      });
      const remoteLog2 = JSON.parse(remoteRes2.content[0]!.text) as Array<Record<string, any>>;
      expect(remoteLog2.some(r => r.source_ref === privateOrigin)).toBe(false);
    }, { databaseUrl }), 120_000);

    test('Pass 2 regressions: compacted failed child inside uncompacted completion stays unresolved, missing child fails closed, and updateDeadFactsAbsorbKeys preserves not_retryable class from job.result', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const { digest } = await import('../src/core/persistence/digest.ts');
      const reqIdOf = (batchKey: string, slug: string, part = 1): string => {
        const hex = digest(part === 1 ? [batchKey, slug] : [batchKey, slug, part]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };

      const destA = 'entities/p2-alpha';
      const destB = 'entities/p2-beta';
      await createPage(brain, destA, 'entity', 'P2 Alpha', 'Alpha body.');
      await createPage(brain, destB, 'entity', 'P2 Beta', 'Beta body.');

      // (a) Uncompacted completion with children=[entA (committed), entB (compacted failed: intent=NULL, outcome={})]
      const orig1 = await createPage(brain, 'notes/p2-compacted-child', 'note', 'P2 Compacted Child', 'Body.');
      const [origRow1] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [orig1.rowId]);
      const principal = { kind: origRow1.principal_kind, id: origRow1.principal_id };
      const rootKey1 = digest(['managed-facts-v1', principal, origRow1.source_incarnation, origRow1.id]);
      const entAId = randomUUID();
      const entBId = randomUUID();
      const compId1 = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, state, intent, outcome, compacted, error_code)
           VALUES
             ($1::uuid, $2::uuid, 'd-p2a', $13::jsonb, 0, 0, 'extract_facts', $8, $9::uuid, $10, $11, $12, 'committed', $3::jsonb, $4::jsonb, false, NULL),
             ($5::uuid, $6::uuid, 'd-p2b', $13::jsonb, 0, 0, 'extract_facts', $8, $9::uuid, $10, $11, $14, 'failed', NULL, '{}'::jsonb, true, 'purged_content'),
             ($7::uuid, $15::uuid, 'd-p2c', $13::jsonb, 0, 0, 'extract_facts', $8, $9::uuid, $10, $11, '__managed_facts_complete__', 'failed', $16::jsonb, '{}'::jsonb, false, 'purged_content')`,
          [
            entAId, reqIdOf(rootKey1, destA), { kind: 'managed_facts_entity', batchKey: rootKey1, facts: [{ claim: 'a' }] }, { kind: 'managed_facts_entity', batch_key: rootKey1 },
            entBId, reqIdOf(rootKey1, destB),
            compId1, origRow1.source_id, origRow1.source_incarnation, origRow1.principal_kind, origRow1.principal_id, destA, origRow1.authority, destB,
            reqIdOf(rootKey1, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey1, children: [entAId, entBId] },
          ],
        );
      });
      const res1 = await inspectManagedFactsBatchRefusals(engine, orig1.rowId);
      expect(res1).not.toBeNull();
      expect(res1!.resolved).toBe(false);
      expect(res1!.destinations).toHaveLength(1);
      expect(res1!.destinations[0]!.target_slug).toBe(destB);

      // (b) Missing child UUID on non-committed completion fails closed (returns null, NEVER { resolved: true })
      const orig2 = await createPage(brain, 'notes/p2-missing-child', 'note', 'P2 Missing Child', 'Body.');
      const [origRow2] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [orig2.rowId]);
      const rootKey2 = digest(['managed-facts-v1', principal, origRow2.source_incarnation, origRow2.id]);
      const entA2 = randomUUID();
      const missingChild = randomUUID();
      const compId2 = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, state, intent, outcome, compacted, error_code)
           VALUES
             ($1::uuid, $2::uuid, 'd-m1', $11::jsonb, 0, 0, 'extract_facts', $6, $7::uuid, $8, $9, $10, 'committed', $3::jsonb, $4::jsonb, false, NULL),
             ($5::uuid, $12::uuid, 'd-mc', $11::jsonb, 0, 0, 'extract_facts', $6, $7::uuid, $8, $9, '__managed_facts_complete__', 'conflict', $13::jsonb, '{}'::jsonb, false, 'source_changed')`,
          [
            entA2, reqIdOf(rootKey2, destA), { kind: 'managed_facts_entity', batchKey: rootKey2, facts: [{ claim: 'a' }] }, { kind: 'managed_facts_entity', batch_key: rootKey2 },
            compId2, origRow2.source_id, origRow2.source_incarnation, origRow2.principal_kind, origRow2.principal_id, destA, origRow2.authority,
            reqIdOf(rootKey2, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey2, children: [entA2, missingChild] },
          ],
        );
      });
      expect(await inspectManagedFactsBatchRefusals(engine, orig2.rowId)).toBeNull();

      // (c) updateDeadFactsAbsorbKeys preserves not_retryable class from job.result across reconcile
      const reqId3 = randomUUID();
      const key3 = factsAbsorbWriteKey(reqId3);
      const queue = new MinionQueue(engine);
      const job3 = await queue.add('facts-absorb', { slug: 'notes/p2-reset-refused', sourceId: 'default', persistence_request_id: reqId3 }, { queue: 'default', idempotency_key: key3 });
      await engine.executeRaw(
        "UPDATE minion_jobs SET status='dead', error_text='429 too many requests', result=$2::jsonb, finished_at=now()-INTERVAL '2 hours' WHERE id=$1",
        [job3.id, { job_outcome: 'refused', refusal: { code: 'source_changed' } }],
      );
      await updateDeadFactsAbsorbKeys(engine, 'reset', [key3]);
      const retryAfterReset = await readDeadFactsAbsorbRetry(engine);
      expect(retryAfterReset.pending).toBe(1);
      expect(retryAfterReset.not_retryable.some(n => n.job_id === job3.id)).toBe(false);

      // (d) Truncated 0-found scan over 24h incident threshold never claims "nothing needs retrying"
      for (let i = 0; i < 6; i++) {
        await engine.logIngest({ source_id: 'default', source_type: 'facts:absorb', source_ref: `notes/p2-inc-${i}`, pages_updated: [], summary: 'write_refused: source_changed' });
      }
      const truncCheck = await runDoctorCheck(engine, { entryDeadlineAt: Date.now() - 1000 });
      expect(truncCheck.status).toBe('warn');
      expect((truncCheck.details as Record<string, any>).facts_absorb.truncated).toBe(true);
      expect(truncCheck.message).not.toContain('nothing needs retrying');
    }, { databaseUrl }), 120_000);

    test('Pass 3 red-team#1: housekeeping-compacted committed follow-ups (single-part and renumbered multi-part entity-moved-retry) resolve prior failures while compacted uncommitted follow-ups fail closed', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const { digest } = await import('../src/core/persistence/digest.ts');
      const reqIdOf = (batchKey: string, slug: string, part = 1): string => {
        const hex = digest(part === 1 ? [batchKey, slug] : [batchKey, slug, part]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };

      const destA = 'entities/p3-alpha';
      const destB = 'entities/p3-beta';
      const destC = 'entities/p3-gamma';
      const pageA = await createPage(brain, destA, 'entity', 'P3 Alpha', 'Alpha body.');
      const pageB = await createPage(brain, destB, 'entity', 'P3 Beta', 'Beta body.');
      const pageC = await createPage(brain, destC, 'entity', 'P3 Gamma', 'Gamma body.');

      // (a) Single-part failed root + housekeeping-compacted committed file-refusal-retry #1 -> resolved: true
      const orig1 = await createPage(brain, 'notes/p3-compacted-followup', 'note', 'P3 Compacted Followup', 'Body.');
      const [origRow1] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [orig1.rowId]);
      const principal = { kind: origRow1.principal_kind, id: origRow1.principal_id };
      const rootKey1 = digest(['managed-facts-v1', principal, origRow1.source_incarnation, origRow1.id]);
      const followKey1 = digest([rootKey1, 'file-refusal-retry', 1]);
      const rootEnt1 = randomUUID();
      const rootComp1 = randomUUID();
      const followEnt1 = randomUUID();
      const followComp1 = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, page_id, state, intent, outcome, compacted, error_code)
           VALUES
             ($1::uuid, $2::uuid, 'd-p3-r1', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, $11, $13, 'conflict', $3::jsonb, '{}'::jsonb, false, 'source_changed'),
             ($4::uuid, $5::uuid, 'd-p3-rc1', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, '__managed_facts_complete__', NULL, 'conflict', $6::jsonb, '{}'::jsonb, false, 'source_changed'),
             ($14::uuid, $15::uuid, 'd-p3-f1', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, $11, $13, 'committed', NULL, $16::jsonb, true, NULL),
             ($17::uuid, $18::uuid, 'd-p3-fc1', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, '__managed_facts_complete__', NULL, 'committed', NULL, $19::jsonb, true, NULL)`,
          [
            rootEnt1, reqIdOf(rootKey1, destA), { kind: 'managed_facts_entity', batchKey: rootKey1, facts: [{ claim: 'a' }] },
            rootComp1, reqIdOf(rootKey1, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey1, children: [rootEnt1] },
            origRow1.source_id, origRow1.source_incarnation, origRow1.principal_kind, origRow1.principal_id, destA, origRow1.authority, pageA.pageId,
            followEnt1, reqIdOf(followKey1, destA), { kind: 'managed_facts_entity', batch_key: followKey1, inserted: 1 },
            followComp1, reqIdOf(followKey1, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batch_key: followKey1, entity_requests: 1 },
          ],
        );
      });
      const res1 = await inspectManagedFactsBatchRefusals(engine, orig1.rowId);
      expect(res1).toEqual({ resolved: true, destinations: [] });

      // (b) Multi-part root (part 1 committed, parts 2 & 3 entity-moved revision_conflict) + compacted committed entity-moved-retry #1 (renumbered parts 1..2, intent=NULL) -> resolved: true
      const { FACTS_ENTITY_CHANGED_MESSAGE } = await import('../src/core/persistence/verb-errors.ts');
      const orig2 = await createPage(brain, 'notes/p3-compacted-multipart', 'note', 'P3 Compacted Multipart', 'Body.');
      const [origRow2] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [orig2.rowId]);
      const rootKey2 = digest(['managed-facts-v1', principal, origRow2.source_incarnation, origRow2.id]);
      const followKey2 = digest([rootKey2, 'entity-moved-retry', 1]);
      const r2p1 = randomUUID();
      const r2p2 = randomUUID();
      const r2p3 = randomUUID();
      const r2c = randomUUID();
      const f2p1 = randomUUID();
      const f2p2 = randomUUID();
      const f2c = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, page_id, state, intent, outcome, compacted, error_code, error_message)
           VALUES
             ($1::uuid, $2::uuid, 'd-mp-r1', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, $14, $16, 'committed', $3::jsonb, $4::jsonb, false, NULL, NULL),
             ($5::uuid, $6::uuid, 'd-mp-r2', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, $14, $16, 'conflict', $7::jsonb, '{}'::jsonb, false, 'revision_conflict', $30),
             ($8::uuid, $9::uuid, 'd-mp-r3', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, $14, $16, 'conflict', $17::jsonb, '{}'::jsonb, false, 'revision_conflict', $30),
             ($18::uuid, $19::uuid, 'd-mp-rc', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, '__managed_facts_complete__', NULL, 'conflict', $20::jsonb, '{}'::jsonb, false, 'revision_conflict', $30),
             ($21::uuid, $22::uuid, 'd-mp-f1', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, $14, $16, 'committed', NULL, $23::jsonb, true, NULL, NULL),
             ($24::uuid, $25::uuid, 'd-mp-f2', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, $14, $16, 'committed', NULL, $26::jsonb, true, NULL, NULL),
             ($27::uuid, $28::uuid, 'd-mp-fc', $15::jsonb, 0, 0, 'extract_facts', $10, $11::uuid, $12, $13, '__managed_facts_complete__', NULL, 'committed', NULL, $29::jsonb, true, NULL, NULL)`,
          [
            r2p1, reqIdOf(rootKey2, destB, 1), { kind: 'managed_facts_entity', batchKey: rootKey2, part: { index: 1, of: 3 }, facts: [{ claim: 'p1' }] }, { kind: 'managed_facts_entity', batch_key: rootKey2, part: { index: 1, of: 3 } },
            r2p2, reqIdOf(rootKey2, destB, 2), { kind: 'managed_facts_entity', batchKey: rootKey2, part: { index: 2, of: 3 }, facts: [{ claim: 'p2' }] },
            r2p3, reqIdOf(rootKey2, destB, 3),
            origRow2.source_id, origRow2.source_incarnation, origRow2.principal_kind, origRow2.principal_id, destB, origRow2.authority, pageB.pageId,
            { kind: 'managed_facts_entity', batchKey: rootKey2, part: { index: 3, of: 3 }, facts: [{ claim: 'p3' }] },
            r2c, reqIdOf(rootKey2, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey2, children: [r2p1, r2p2, r2p3] },
            f2p1, reqIdOf(followKey2, destB, 1), { kind: 'managed_facts_entity', batch_key: followKey2, part: { index: 1, of: 2 } },
            f2p2, reqIdOf(followKey2, destB, 2), { kind: 'managed_facts_entity', batch_key: followKey2, part: { index: 2, of: 2 } },
            f2c, reqIdOf(followKey2, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batch_key: followKey2, entity_requests: 2 },
            FACTS_ENTITY_CHANGED_MESSAGE,
          ],
        );
      });
      const res2 = await inspectManagedFactsBatchRefusals(engine, orig2.rowId);
      expect(res2).toEqual({ resolved: true, destinations: [] });

      // (c) Compacted uncommitted follow-up completion still fails closed (never clears unresolved root)
      const orig3 = await createPage(brain, 'notes/p3-compacted-uncommitted', 'note', 'P3 Compacted Uncommitted', 'Body.');
      const [origRow3] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [orig3.rowId]);
      const rootKey3 = digest(['managed-facts-v1', principal, origRow3.source_incarnation, origRow3.id]);
      const followKey3 = digest([rootKey3, 'file-refusal-retry', 1]);
      const r3e = randomUUID();
      const r3c = randomUUID();
      const f3c = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, page_id, state, intent, outcome, compacted, error_code)
           VALUES
             ($1::uuid, $2::uuid, 'd-cu-r1', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, $11, $13, 'conflict', $3::jsonb, '{}'::jsonb, false, 'source_changed'),
             ($4::uuid, $5::uuid, 'd-cu-rc', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, '__managed_facts_complete__', NULL, 'conflict', $6::jsonb, '{}'::jsonb, false, 'source_changed'),
             ($14::uuid, $15::uuid, 'd-cu-fc', $12::jsonb, 0, 0, 'extract_facts', $7, $8::uuid, $9, $10, '__managed_facts_complete__', NULL, 'conflict', NULL, $16::jsonb, true, 'source_changed')`,
          [
            r3e, reqIdOf(rootKey3, destC), { kind: 'managed_facts_entity', batchKey: rootKey3, facts: [{ claim: 'c' }] },
            r3c, reqIdOf(rootKey3, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey3, children: [r3e] },
            origRow3.source_id, origRow3.source_incarnation, origRow3.principal_kind, origRow3.principal_id, destC, origRow3.authority, pageC.pageId,
            f3c, reqIdOf(followKey3, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batch_key: followKey3, entity_requests: 1 },
          ],
        );
      });
      const res3 = await inspectManagedFactsBatchRefusals(engine, orig3.rowId);
      expect(res3).not.toBeNull();
      expect(res3!.resolved).toBe(false);
      expect(res3!.destinations[0]!.target_slug).toBe(destC);
    }, { databaseUrl }), 120_000);

    test('Pass 3 red-team#4: exact 100 resolved dead jobs do not false-warn truncated; 101st row sets truncated with read-only fix locally and remotely', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const { digest } = await import('../src/core/persistence/digest.ts');
      const reqIdOf = (batchKey: string, slug: string): string => {
        const hex = digest([batchKey, slug]);
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
      };
      const orig = await createPage(brain, 'notes/p3-cap-origin', 'note', 'P3 Cap Origin', 'Origin body.');
      const dest = await createPage(brain, 'entities/p3-cap-dest', 'entity', 'P3 Cap Dest', 'Dest body.');
      const [origRow] = await engine.executeRaw<Record<string, any>>('SELECT * FROM persistence_requests WHERE id=$1::uuid', [orig.rowId]);
      const principal = { kind: origRow.principal_kind, id: origRow.principal_id };
      const rootKey = digest(['managed-facts-v1', principal, origRow.source_incarnation, origRow.id]);
      const entId = randomUUID();
      const compId = randomUUID();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `INSERT INTO persistence_requests (id, request_id, digest, authority, intent_bytes, terminal_reservation, operation, source_id, source_incarnation, principal_kind, principal_id, slug, page_id, state, intent, outcome, compacted)
           VALUES
             ($1::uuid, $2::uuid, 'd-cap-e', $10::jsonb, 0, 0, 'extract_facts', $5, $6::uuid, $7, $8, $9, $11, 'committed', $3::jsonb, $4::jsonb, false),
             ($12::uuid, $13::uuid, 'd-cap-c', $10::jsonb, 0, 0, 'extract_facts', $5, $6::uuid, $7, $8, '__managed_facts_complete__', NULL, 'committed', $14::jsonb, $15::jsonb, false)`,
          [
            entId, reqIdOf(rootKey, 'entities/p3-cap-dest'), { kind: 'managed_facts_entity', batchKey: rootKey, facts: [{ claim: 'x' }] }, { kind: 'managed_facts_entity', batch_key: rootKey },
            origRow.source_id, origRow.source_incarnation, origRow.principal_kind, origRow.principal_id, 'entities/p3-cap-dest', origRow.authority, dest.pageId,
            compId, reqIdOf(rootKey, '__managed_facts_complete__'), { kind: 'managed_facts_complete', batchKey: rootKey, children: [entId] }, { kind: 'managed_facts_complete', batch_key: rootKey, entity_requests: 1 },
          ],
        );
      });
      await engine.executeRaw("DELETE FROM minion_jobs WHERE name='facts-absorb'");
      const capQueue = new MinionQueue(engine);
      // Seed exactly 100 dead rows pointing at the resolved originalRequestId
      for (let i = 0; i < 100; i++) {
        await capQueue.add('facts-absorb', { slug: `notes/p3-cap-${i}`, sourceId: 'default', persistence_request_id: orig.rowId }, { queue: 'default' });
      }
      await engine.executeRaw("UPDATE minion_jobs SET status='dead', error_text='resolved', finished_at=now() WHERE name='facts-absorb'");
      const exact100 = await runDoctorCheck(engine);
      expect(exact100.status).toBe('ok');
      expect((exact100.details as Record<string, any> | undefined)?.facts_absorb?.truncated).toBeUndefined();

      // Add the 101st candidate dead row -> truncated MUST flip true AND attach a read-only inspection fix
      const extraJob = await capQueue.add('facts-absorb', { slug: 'notes/p3-cap-100', sourceId: 'default', persistence_request_id: orig.rowId }, { queue: 'default' });
      await engine.executeRaw("UPDATE minion_jobs SET status='dead', error_text='resolved', finished_at=now() WHERE id=$1", [extraJob.id]);
      const local101 = await runDoctorCheck(engine);
      expect(local101.status).toBe('warn');
      expect((local101.details as Record<string, any>).facts_absorb.truncated).toBe(true);
      expect((local101.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(0);
      expect(local101.fix?.argv).toEqual(['gbrain', 'jobs', 'list', '--status', 'dead', '--name', 'facts-absorb', '--json']);

      const remote101 = await runDoctorCheck(engine, { remote: true });
      expect(remote101.status).toBe('warn');
      expect(remote101.fix?.argv).toEqual(['gbrain', 'doctor', '--only', 'facts_extraction_health', '--json']);
      expect(remote101.fix?.actor).toBe('user');
    }, { databaseUrl }), 120_000);

    test('Pass 3 red-team#5: DETERMINISTIC_WRITE_REFUSALS (permission_denied/invalid_params) with destination attribution preserve trailing suffix and structured JobRefusedError', () => managedBrain(async (brain) => {
      const { engine } = brain;
      const originSlug = 'notes/p3-det-origin';
      const destSlug = 'entities/p3-det-dest';
      const origin = await createPage(brain, originSlug, 'note', 'P3 Det Origin',
        'P3 Det Dest handles strict deterministic refusal attribution checks for facts absorb. '.repeat(4));
      await createPage(brain, destSlug, 'entity', 'P3 Det Dest', 'Destination entity.');

      // Exercise the real stored-batch replay path: trigger a managed destination refusal, switch its stored
      // entity refusal code to permission_denied (in DETERMINISTIC_WRITE_REFUSALS), and re-run the handler.
      await engine.setConfig('facts.extraction_enabled', 'true');
      await engine.setConfig('embedding_disabled', 'true');
      unlinkSync(join(brain.root, `${destSlug}.md`));
      await runDeadFactsAbsorbJob(brain, { slug: originSlug, ...origin }, {
        fact: 'P3 Det Dest handles strict deterministic refusal attribution checks.',
        entity: destSlug,
      });
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.persistence_protocol','2',true)");
        await tx.executeRaw(
          `UPDATE persistence_requests SET error_code='permission_denied', error_message='The write grant does not cover this destination.'
           WHERE operation='extract_facts' AND slug=$1 AND state<>'committed'`,
          [destSlug],
        );
      });

      configureGateway({
        chat_model: CHAT_MODEL,
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
        env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' },
      });
      __setChatTransportForTests(async (): Promise<ChatResult> => ({
        text: JSON.stringify({
          facts: [{ fact: 'P3 Det Dest handles strict deterministic refusal attribution checks.', kind: 'fact', entity: destSlug, confidence: 0.95, notability: 'high' }],
        }),
        blocks: [],
        stopReason: 'end',
        usage: USAGE,
        model: CHAT_MODEL,
        providerId: 'anthropic',
      }));
      try {
        const handler = makeFactsAbsorbHandler(engine);
        const err = await handler({
          id: 9901,
          name: 'facts-absorb',
          signal: new AbortController().signal,
          data: {
            slug: originSlug,
            sourceId: 'default',
            source: 'mcp:put_page',
            sessionId: `put_page:${originSlug}`,
            notabilityFilter: 'all',
            visibility: 'private',
            persistence_request_id: origin.rowId,
            page_id: origin.pageId,
            revision: origin.revision,
          },
        } as never).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(UnrecoverableError);
        expect(err).toBeInstanceOf(JobRefusedError);
        const msg = (err as Error).message;
        expect(msg).toContain('facts_absorb_write_refused (permission_denied)');
        expect(msg).toContain(`target=${destSlug}`);
        expect(msg).toContain(`original_request_id=${origin.rowId}`);
        // Attribution suffix MUST sit at the very end so stripFactsAttributionSuffix strips it cleanly
        expect(stripFactsAttributionSuffix(msg)).not.toContain(`target=${destSlug}`);
        const refusal = jobRefusal(err);
        expect(refusal).not.toBeNull();
        expect(refusal!.code).toBe('permission_denied');
        expect(refusal!.target_slug).toBe(destSlug);
        expect(refusal!.original_request_id).toBe(origin.rowId);
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
      }
    }, { databaseUrl }), 120_000);
  });
}

describe('GST-6991 Pass 3 PGLite-specific regressions (red-team#2 & red-team#3)', () => {
  afterEach(() => { __resetFactsDrainNoticesForTests(); });
  afterAll(() => { __resetFactsDrainNoticesForTests(); });
  test('red-team#2: PGLite runFactsDrain dead-letters destination refusals on attempt 1 with structured job.result.refusal', () => managedBrain(async (brain) => {
    const { engine, root } = brain;
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('embedding_disabled', 'true');
    const originSlug = 'notes/p3-drain-origin';
    const destSlug = 'companies/p3-drain-dest';
    await createPage(brain, destSlug, 'company', 'P3 Drain Dest', 'P3 Drain Dest builds synthetic tools.');
    const origin = await createPage(brain, originSlug, 'note', 'P3 Drain Origin',
      'P3 Drain Dest ships weekly synthetic releases for PGLite drain parity checks. '.repeat(4));
    unlinkSync(join(root, `${destSlug}.md`));

    await disposePersistenceConsumer(engine);
    await engine.executeRaw("DELETE FROM minion_jobs WHERE name='facts-absorb'");
    const queue = new MinionQueue(engine);
    const job = await queue.add('facts-absorb', {
      slug: originSlug,
      sourceId: 'default',
      source: 'mcp:put_page',
      sessionId: `put_page:${originSlug}`,
      notabilityFilter: 'all',
      visibility: 'private',
      persistence_request_id: origin.rowId,
      page_id: origin.pageId,
      revision: origin.revision,
    }, { queue: 'default', idempotency_key: factsAbsorbWriteKey(origin.rowId), max_attempts: 5, backoff_delay: 1_000 });

    await withEnv({ ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' }, async () => {
      configureGateway({
        chat_model: CHAT_MODEL,
        embedding_model: 'openai:text-embedding-3-large',
        embedding_dimensions: 1536,
        env: { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test' },
      });
      __setChatTransportForTests(async (): Promise<ChatResult> => ({
        text: JSON.stringify({
          facts: [{ fact: 'P3 Drain Dest ships weekly synthetic releases.', kind: 'fact', entity: destSlug, confidence: 0.95, notability: 'high' }],
        }),
        blocks: [],
        stopReason: 'end',
        usage: USAGE,
        model: CHAT_MODEL,
        providerId: 'anthropic',
      }));
      try {
        const drainRes = await runFactsDrain(engine, { owner: 'cycle', log: () => {} });
        expect(drainRes.failed).toBe(1);
        expect(drainRes.error?.reason).toBe('dead');
      } finally {
        __setChatTransportForTests(null);
        resetGateway();
        __resetFactsDrainNoticesForTests();
      }
    });
    expect(takeFactsDrainNotice()).toBeNull();

    const after = (await queue.getJob(job.id))!;
    expect(after.status).toBe('dead');
    expect(after.attempts_made).toBe(1);
    const jobResult = after.result as Record<string, any> | null;
    expect(jobResult?.job_outcome).toBe('refused');
    expect(jobResult?.refusal?.code).toBe('source_changed');
    expect(jobResult?.refusal?.target_slug).toBe(destSlug);
    expect(jobResult?.refusal?.original_request_id).toBe(origin.rowId);

    const check = await runDoctorCheck(engine);
    expect(check.status).toBe('warn');
    expect((check.details as Record<string, any>).facts_absorb.jobs_still_dead).toBe(1);
    expect(check.message).toContain(destSlug);
  }), 120_000);

});

describe('GST-6991 Pass 3 red-team#3: missing persistence_requests table per-row fallback', () => {
  let db: PGLiteEngine;
  beforeAll(async () => {
    db = new PGLiteEngine();
    await db.connect({});
    await db.initSchema();
  }, 60_000);
  afterAll(async () => {
    if (db) await db.disconnect();
  });

  test('falls back per-row to destinationsFromJobResult instead of suppressing dead jobs', async () => {
    const origReqId = randomUUID();
    const targetReqId = randomUUID();
    const queue = new MinionQueue(db);
    const j1 = await queue.add('facts-absorb', { slug: 'notes/no-pr-table-1', sourceId: 'default', persistence_request_id: origReqId }, { queue: 'default' });
    const j2 = await queue.add('facts-absorb', { slug: 'notes/no-pr-table-2', sourceId: 'default' }, { queue: 'default' });
    await db.executeRaw(
      "UPDATE minion_jobs SET status='dead', error_text='file missing', result=$2::jsonb, finished_at=now() WHERE id=$1",
      [j1.id, { job_outcome: 'refused', refusal: { code: 'source_changed', reason: 'canonical_file_missing', target_slug: 'entities/fallback-dest', target_request_id: targetReqId, original_request_id: origReqId, message: 'file missing' } }],
    );
    await db.executeRaw(
      "UPDATE minion_jobs SET status='dead', error_text='other dead failure', finished_at=now() WHERE id=$1",
      [j2.id],
    );
    // Drop persistence_requests to simulate a legacy v5 DB that has minion_jobs without persistence_requests.
    await db.executeRaw('DROP TABLE IF EXISTS persistence_requests CASCADE');

    const check = await runDoctorCheck(db);
    expect(check.status).toBe('warn');
    const details = (check.details as Record<string, any>).facts_absorb;
    expect(details.jobs_still_dead).toBe(2);
    const row1 = (details.dead_jobs as Array<Record<string, any>>).find(j => j.id === j1.id);
    expect(row1?.destinations?.[0]?.target_slug).toBe('entities/fallback-dest');
  }, 60_000);
});

describe('GST-6991 Pass 1 & Pass 2 unit regressions: attribution suffix never causes error misclassification', () => {
  test('classifyDeadFactsAbsorb and classifyJobError ignore destination slug keywords, parens in slugs, and 401/429/500 UUID fragments', () => {
    const errWithCreditSlugAnd401Uuid =
      'The canonical file was removed outside coordinated publication. ' +
      '(target=companies/credit-billing-500-timeout, reason=canonical_file_missing, ' +
      'request_id=40100000-4290-4012-8000-500000000503, original_request_id=42900000-4010-4000-8000-000000000401)';
    expect(classifyJobError(errWithCreditSlugAnd401Uuid)).toBe('unknown');
    expect(classifyDeadFactsAbsorb(errWithCreditSlugAnd401Uuid)).toBe('not_retryable');
    const errWithParensInSlug =
      'The canonical file contains an uncoordinated local edit. ' +
      '(target=companies/acme-(us)-credit-500, reason=file_database_drift, ' +
      'request_id=12344290-0000-4000-8000-000000000000, original_request_id=40100000-0000-4000-8000-000000000000)';
    expect(classifyJobError(errWithParensInSlug)).toBe('unknown');
    expect(classifyDeadFactsAbsorb(errWithParensInSlug)).toBe('not_retryable');
    expect(classifyDeadFactsAbsorb('429 too many requests', { job_outcome: 'refused', refusal: { code: 'source_changed' } })).toBe('not_retryable');
    // Genuine provider/config errors (including messages with non-attribution (target=...) clauses) still classify accurately.
    expect(classifyJobError('HTTP 429 rate limit exceeded')).toBe('rate_limit');
    expect(classifyJobError('API error (target=chat) failed with HTTP 401 (unauthorized)')).toBe('auth');
    expect(classifyDeadFactsAbsorb('[facts-extract] provider_error (model=x) (cause=rate_limit)')).toBe('provider');
  });

  test('Capy R1 regression: destination attribution containing auth/billing/rate-limit keywords never triggers provider halt cooldown', async () => {
    _resetLlmHaltCooldownsForTests();
    try {
      const refusalErr = new OperationError(
        'source_changed',
        'The canonical file was removed outside coordinated publication. (target=companies/unauthorized, reason=canonical_file_missing, request_id=40100000-0000-4000-8000-000000000001)',
      );
      const plainAttributedErr = new Error(
        'destination refusal (target=companies/unauthorized-credit-balance-is-too-low, reason=canonical_file_missing, request_id=40100000-0000-4000-8000-000000000002)',
      );

      let calls = 0;
      const wrapped = withFactsAbsorbHaltCooldown(async (job) => {
        calls++;
        if (job.data.slug === 'notes/refused-origin') throw refusalErr;
        if (job.data.slug === 'notes/plain-attributed-origin') throw plainAttributedErr;
        return { ok: true };
      });
      const fakeJob = (slug: string) => ({ id: calls + 1, name: 'facts-absorb', data: { slug, model: 'anthropic:claude-sonnet-4-6' } }) as never;

      await expect(wrapped(fakeJob('notes/refused-origin'))).rejects.toBe(refusalErr);
      expect(llmHaltCooldownRemainingMs('anthropic')).toBe(0);

      await expect(wrapped(fakeJob('notes/plain-attributed-origin'))).rejects.toBe(plainAttributedErr);
      expect(llmHaltCooldownRemainingMs('anthropic')).toBe(0);

      // An unrelated facts-absorb job for the same provider MUST NOT be deferred by a false cooldown.
      expect(await wrapped(fakeJob('notes/unrelated-origin'))).toEqual({ ok: true });
      expect(calls).toBe(3);

      // A genuine provider error carrying structured status still arms cooldown even if its message ends with (target=...).
      const providerErr = Object.assign(new Error('provider rejected (target=chat)'), { status: 401 });
      const wrappedProvider = withFactsAbsorbHaltCooldown(async () => { throw providerErr; });
      await expect(wrappedProvider(fakeJob('notes/provider-401'))).rejects.toBe(providerErr);
      expect(llmHaltCooldownRemainingMs('anthropic')).toBeGreaterThan(0);
    } finally {
      _resetLlmHaltCooldownsForTests();
    }
  });
});

describe('GST-6991 PR 1 fresh-install CLI journey: aged dead job warns and retry clears', () => {
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-6991-fresh-'));
    expect((await gb(home, ['init', '--pglite', '--no-embedding', '--json'])).exitCode).toBe(0);
  }, 180_000);
  afterAll(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  test('fresh install is ok/hygiene, aged >24h dead job warns, and retry clears back to ok', async () => {
    const cleanDoc = oneDocument(await gb(home, ['doctor', '--only', 'facts_extraction_health', '--json']), 'fresh doctor');
    const cleanCheck = (cleanDoc.checks as Array<Record<string, any>>).find(c => c.name === 'facts_extraction_health')!;
    expect(cleanCheck.status).toBe('ok');
    expect(cleanCheck.priority).toBe('hygiene');

    let deadId = 0;
    await withEnv({ HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const db = new PGLiteEngine();
      await db.connect({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
      try {
        const j = await new MinionQueue(db).add('facts-absorb', { slug: 'notes/fresh-origin', sourceId: 'default' }, { queue: 'default' });
        await db.executeRaw(
          "UPDATE minion_jobs SET status='dead', error_text='The canonical file was removed outside coordinated publication.', finished_at=now()-INTERVAL '48 hours', updated_at=now()-INTERVAL '48 hours' WHERE id=$1",
          [j.id],
        );
        deadId = j.id;
      } finally { await db.disconnect(); }
    });

    const warnDoc = oneDocument(await gb(home, ['doctor', '--only', 'facts_extraction_health', '--json']), 'aged dead doctor');
    const warnCheck = (warnDoc.checks as Array<Record<string, any>>).find(c => c.name === 'facts_extraction_health')!;
    expect(warnCheck.status).toBe('warn');
    expect(warnCheck.details.facts_absorb.jobs_still_dead).toBe(1);
    expect(warnCheck.fix.argv.slice(0, 4)).toEqual(['gbrain', 'jobs', 'retry', String(deadId)]);

    expect((await gb(home, warnCheck.fix.argv.slice(1))).exitCode).toBe(0);
    const verifiedDoc = oneDocument(await gb(home, warnCheck.fix.verify.argv.slice(1)), 'verified doctor');
    const cleared = (verifiedDoc.checks as Array<Record<string, any>>).find(c => c.name === 'facts_extraction_health')!;
    expect(cleared.status).toBe('ok');
    expect(cleared.details?.facts_absorb?.jobs_still_dead ?? 0).toBe(0);
  }, 300_000);
});
