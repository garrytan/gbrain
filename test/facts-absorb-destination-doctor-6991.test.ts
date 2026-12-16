/**
 * GST-6991 (PR 1): truthful doctor `facts_extraction_health`, destination target
 * attribution (`originalRequestId` -> refused destination slug/reason),
 * `skipped`-aware unresolved accounting, pre-fix upgrade discovery, and
 * `remote: true` redaction.
 *
 * 100% generic synthetic fixtures only (R34/R133/R153). Runs on PGLite and
 * Postgres (`testBackends()`), plus a real fresh-install CLI journey.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { MinionWorker } from '../src/core/minions/worker.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { factsAbsorbWriteKey } from '../src/core/facts/dead-absorb-retry.ts';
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
  opts: { remote?: boolean; sourceIds?: string[] } = {},
): Promise<Check> {
  const checks = await factsExtractionEntry.run({
    engine,
    progress: { heartbeat() {} },
    remote: opts.remote,
    sourceIds: opts.sourceIds,
  } as unknown as DoctorContext) as Check[];
  expect(checks).toHaveLength(1);
  return checks[0]!;
}

async function createPage(brain: ManagedBrain, slug: string, type: string, title: string, body: string): Promise<{ requestId: string; rowId: string; pageId: number; revision: string }> {
  const requestId = randomUUID();
  await submitPageMutation(brain.ctx, {
    operation: 'put_page',
    params: {
      slug,
      request_id: requestId,
      content: `---\ntitle: ${title}\ntype: ${type}\n---\n# ${title}\n\n${body}\n`,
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
  }, { queue: 'default', idempotency_key: factsAbsorbWriteKey(origin.rowId), max_attempts: 5, backoff_delay: 1_000 });

  const worker = new MinionWorker(brain.engine, { pollInterval: 25, queue: 'default' });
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
  });
}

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
