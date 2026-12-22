import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { queueFamilyStats } from '../src/core/minions/queue-families.ts';
import { releaseWatchdogClaim } from '../src/core/minions/watchdog-attribution.ts';
import { partitionCompletedSynthesis, recentSynthesisCompletions } from '../src/core/cycle/synthesize-completion.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type Call = {
  name: string;
  invoke: (engine: BrainEngine) => Promise<unknown>;
};

const calls: Call[] = [
  { name: 'delayActiveJob', invoke: engine => new MinionQueue(engine).deferJob(999_999, 'missing', 'deferred', 1) },
  { name: 'deleteJobAttachment', invoke: engine => new MinionQueue(engine).deleteAttachment(999_999, 'missing') },
  { name: 'detachChildJob', invoke: engine => new MinionQueue(engine).removeChildDependency(999_999) },
  { name: 'failParentJob', invoke: engine => new MinionQueue(engine).failParent(999_999, 999_998, 'failed') },
  { name: 'getJobAttachment', invoke: engine => new MinionQueue(engine).getAttachment(999_999, 'missing') },
  { name: 'killTimedOutJobs', invoke: engine => new MinionQueue(engine).handleTimeouts() },
  { name: 'killWallClockJobs', invoke: engine => new MinionQueue(engine).handleWallClockTimeouts(1) },
  { name: 'listJobAttachmentNames', invoke: engine => new MinionQueue(engine).addAttachment(999_999, { filename: 'missing.txt', content_type: 'text/plain', content_base64: '' }) },
  { name: 'listJobAttachments', invoke: engine => new MinionQueue(engine).listAttachments(999_999) },
  { name: 'listOpenJobIdsInQueue', invoke: engine => new MinionQueue(engine).reconcilePrivateQueue('dream-inline-empty', 'test') },
  { name: 'listOwnedPrivateQueues', invoke: engine => new MinionQueue(engine).reconcileOrphanedPrivateQueues() },
  { name: 'listRecentSynthesisCompletions', invoke: engine => recentSynthesisCompletions(engine, 'default', 1) },
  { name: 'listStaleWaitingJobIds', invoke: engine => new MinionQueue(engine).handleWaitingTTL() },
  { name: 'listSynthesisCompletionKeys', invoke: engine => partitionCompletedSynthesis(engine, [], 'default', null, false) },
  { name: 'pruneJobs', invoke: engine => new MinionQueue(engine).prune({ dryRun: true }) },
  { name: 'readJobInbox', invoke: engine => new MinionQueue(engine).readInbox(999_999, 'missing') },
  { name: 'readJobStats', invoke: engine => new MinionQueue(engine).getStats({ since: new Date(0) }) },
  { name: 'readPrivateQueueState', invoke: engine => new MinionQueue(engine).classifyPrivateQueueForRecovery('dream-inline-empty') },
  { name: 'readQueueFamilyStats', invoke: engine => queueFamilyStats(engine, new Date(0)) },
  { name: 'releaseWatchdogClaim', invoke: engine => releaseWatchdogClaim(engine, 999_999, 'missing', 'released') },
  { name: 'resolveParentJob', invoke: engine => new MinionQueue(engine).resolveParent(999_999) },
  { name: 'resolveStrandedParents', invoke: engine => new MinionQueue(engine).handleStalled() },
];

function assertEmptyMasterResult(name: string, result: unknown): void {
  switch (name) {
    case 'delayActiveJob': case 'failParentJob': case 'getJobAttachment': case 'resolveParentJob':
      expect(result).toBeNull(); return;
    case 'deleteJobAttachment': case 'releaseWatchdogClaim':
      expect(result).toBe(false); return;
    case 'detachChildJob':
      expect(result).toBeUndefined(); return;
    case 'killTimedOutJobs': case 'killWallClockJobs': case 'listJobAttachments':
    case 'listRecentSynthesisCompletions': case 'readJobInbox': case 'readQueueFamilyStats':
      expect(result).toEqual([]); return;
    case 'listOpenJobIdsInQueue':
      expect(result).toEqual([]); return;
    case 'listOwnedPrivateQueues':
      expect(result).toEqual({ scanned_queues: 0, cancelled_queues: 0, cancelled_jobs: 0, skipped_live_queues: 0, skipped_unowned_queues: 0, skipped_non_orphan_queues: 0 }); return;
    case 'listStaleWaitingJobIds':
      expect(result).toEqual({ cancelled: 0, by_name: {} }); return;
    case 'listSynthesisCompletionKeys': {
      const partitioned = result as { completed: Set<string>; retainedSkips: Map<string, string>; successfulV2Keys: string[]; synthesisIdentity: string };
      expect(partitioned.completed).toEqual(new Set());
      expect(partitioned.retainedSkips).toEqual(new Map());
      expect(partitioned.successfulV2Keys).toEqual([]);
      expect(partitioned.synthesisIdentity).toBe('default'); return;
    }
    case 'pruneJobs':
      expect(result).toBe(0); return;
    case 'readJobStats': {
      const stats = result as { by_status: object; by_type: unknown[]; queue_health: object; by_queue: unknown[]; wedge: object };
      expect(stats.by_status).toEqual({});
      expect(stats.by_type).toEqual([]);
      expect(stats.queue_health).toEqual({ waiting: 0, active: 0, stalled: 0 });
      expect(stats.by_queue).toEqual([]);
      expect(stats.wedge).toEqual({ queue: 'default', active_healthy: 0, waiting: 0, last_completed_at: null, minutes_since_completion: null }); return;
    }
    case 'readPrivateQueueState':
      expect(result).toBe('unowned'); return;
    case 'resolveStrandedParents':
      expect(result).toEqual({ requeued: [], dead: [] }); return;
    default:
      throw new Error(`missing expected master result assertion for ${name}`);
  }
}

async function resetQueueTables(engine: BrainEngine): Promise<void> {
  await engine.executeRaw('DELETE FROM minion_inbox');
  await engine.executeRaw('DELETE FROM minion_attachments');
  await engine.executeRaw('DELETE FROM dream_synthesis_completions');
  await engine.executeRaw('DELETE FROM minion_jobs');
}

async function assertRepresentativeSqlWrites(engine: BrainEngine): Promise<void> {
  const queue = new MinionQueue(engine);
  const attachmentJob = await queue.add('part5-attachment', {});
  const attachment = await queue.addAttachment(attachmentJob.id, { filename: 'proof.txt', content_type: 'text/plain', content_base64: 'cHJvb2Y=' });
  expect(attachment.filename).toBe('proof.txt');
  expect((await queue.getAttachment(attachmentJob.id, 'proof.txt'))?.bytes.toString()).toBe('proof');
  expect((await queue.listAttachments(attachmentJob.id)).map(row => row.filename)).toEqual(['proof.txt']);
  expect(await queue.deleteAttachment(attachmentJob.id, 'proof.txt')).toBe(true);

  const active = await queue.add('part5-defer', {});
  const claimed = await queue.claim('part5-defer-lock', 60_000, 'default', ['part5-defer']);
  expect(claimed?.id).toBe(active.id);
  expect((await queue.deferJob(active.id, 'part5-defer-lock', 'deferred', 1))?.status).toBe('delayed');

  const parent = await queue.add('part5-parent', {});
  const child = await queue.add('part5-child', {}, { parent_job_id: parent.id });
  expect((await queue.failParent(parent.id, child.id, 'child failed'))?.status).toBe('failed');

  const timeout = await queue.add('part5-timeout', {});
  const timeoutClaim = await queue.claim('part5-timeout-lock', 60_000, 'default', ['part5-timeout']);
  expect(timeoutClaim?.id).toBe(timeout.id);
  await engine.executeRaw(`UPDATE minion_jobs SET timeout_at = now() - interval '1 second' WHERE id = $1`, [timeout.id]);
  expect((await queue.handleTimeouts()).map(job => job.id)).toEqual([timeout.id]);
  expect((await queue.getJob(timeout.id))?.status).toBe('dead');
}

for (const backend of testBackends()) describe(`Part 5 historical jobs product boundaries (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    engine = backend === 'pglite' ? new PGLiteEngine() : new PostgresEngine();
    await engine.connect(backend === 'pglite' ? {} : { database_url: requirePostgresTestDatabase() });
    await engine.initSchema();
  }, 120_000);

  beforeEach(() => resetQueueTables(engine));

  afterAll(async () => { await engine?.disconnect(); });

  for (const call of calls) {
    test(`${call.name}: SQL returns its explicit empty-fixture master result`, async () => {
      if (call.name === 'listJobAttachmentNames') await expect(call.invoke(engine)).rejects.toThrow('job 999999 not found');
      else assertEmptyMasterResult(call.name, await call.invoke(engine));
    }, 60_000);
  }

  test('populated attachment, queue, parent, and timeout mutations retain SQL behavior', async () => {
    await assertRepresentativeSqlWrites(engine);
  }, 60_000);
});
