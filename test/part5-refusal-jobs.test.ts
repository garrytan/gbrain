import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { queueFamilyStats } from '../src/core/minions/queue-families.ts';
import { releaseWatchdogClaim } from '../src/core/minions/watchdog-attribution.ts';
import { partitionCompletedSynthesis, recentSynthesisCompletions } from '../src/core/cycle/synthesize-completion.ts';
import { requirePostgresTestDatabase } from './helpers/test-backends.ts';
import { openRustBrain, removeBrainDir, rustArmRequested, type RustBrainDir } from './engine-parity/rust-arm.ts';

const productRequested = process.env.PART5_REFUSAL_JOBS_PRODUCT === '1';
if (process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1' && !productRequested) {
  throw new Error('Required jobs lane needs PART5_REFUSAL_JOBS_PRODUCT=1; refusing to skip');
}
const postgresUrl = productRequested ? requirePostgresTestDatabase() : null;
if (productRequested && !rustArmRequested()) {
  throw new Error('PART5_REFUSAL_JOBS_PRODUCT=1 requires GBRAIN_TEST_RUST_ARM=1; requested product arms never skip');
}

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

/** The members the Rust engine now serves: its answer must equal the SQL engines' empty-fixture master result. */
const SERVED_ON_RUST = new Set(['readJobStats', 'readQueueFamilyStats']);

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

async function assertRustWritesRefuseBeforeWork(rust: RustBrainDir): Promise<void> {
  const brain = (rust.engine as unknown as { openStore(member: string): { brain: {
    admitJob(spec: object): Promise<{ row: { id: number } }>;
    getJob(id: number): Promise<{ status: string } | null>;
    listJobAttachmentNames(id: number): Promise<string[] | null>;
  } } }).openStore('listJobAttachmentNames').brain;
  const insert = (name: string) => brain.admitJob({ maxSpawnDepth: 5, insert: {
    name, queue: 'default', status: 'waiting', priority: 0, data: {}, max_attempts: 3,
    backoff_type: 'fixed', backoff_delay: 1000, backoff_jitter: 0, on_child_fail: 'fail_parent',
    remove_on_complete: false, remove_on_fail: false, submission_authority: { version: 1, kind: 'application' },
  } });
  const [attachment, deferred, parent, child] = await Promise.all([
    insert('part5-rust-attachment'), insert('part5-rust-defer'), insert('part5-rust-parent'), insert('part5-rust-child'),
  ]);
  const attachmentId = Number(attachment.row.id);
  const deferredId = Number(deferred.row.id);
  const parentId = Number(parent.row.id);
  const childId = Number(child.row.id);
  const queue = new MinionQueue(rust.engine);
  await expect(queue.addAttachment(attachmentId, { filename: 'proof.txt', content_type: 'text/plain', content_base64: 'cHJvb2Y=' })).rejects.toMatchObject({ code: 'engine_capability_missing', reason: 'raw_sql', detail: 'member=listJobAttachmentNames capability=raw_sql outcome=none written=nothing' });
  await expect(queue.deferJob(deferredId, 'missing', 'deferred', 1)).rejects.toMatchObject({ detail: 'member=delayActiveJob capability=raw_sql outcome=none written=nothing' });
  await expect(queue.failParent(parentId, childId, 'failed')).rejects.toMatchObject({ detail: 'member=failParentJob capability=raw_sql outcome=none written=nothing' });
  await expect(queue.handleTimeouts()).rejects.toMatchObject({ detail: 'member=killTimedOutJobs capability=raw_sql outcome=none written=nothing' });
  expect(await brain.listJobAttachmentNames(attachmentId)).toEqual([]);
  await expect(brain.getJob(deferredId)).resolves.toMatchObject({ status: 'waiting' });
  await expect(brain.getJob(parentId)).resolves.toMatchObject({ status: 'waiting' });
}

describe('Part 5 historical jobs product boundaries', () => {
  let pglite: PGLiteEngine;
  let postgres: PostgresEngine;
  let rust: RustBrainDir;

  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    if (productRequested) {
      postgres = new PostgresEngine();
      await postgres.connect({ database_url: postgresUrl! });
      await postgres.initSchema();
    }
    await resetQueueTables(pglite);
    if (postgres) await resetQueueTables(postgres);
    if (productRequested) rust = await openRustBrain();
  }, 120_000);

  afterAll(async () => {
    await pglite?.disconnect();
    await postgres?.disconnect();
    await rust?.engine.disconnect();
    if (rust) removeBrainDir(rust.dir);
  });

  for (const call of calls) {
    const served = SERVED_ON_RUST.has(call.name);
    test(`${call.name}: SQL returns its explicit empty-fixture master result and Rust ${served ? 'returns the same result' : 'names its refusal'}`, async () => {
      await resetQueueTables(pglite);
      if (postgres) await resetQueueTables(postgres);
      if (call.name === 'listJobAttachmentNames') {
        await expect(call.invoke(pglite)).rejects.toThrow('job 999999 not found');
        if (postgres) await expect(call.invoke(postgres)).rejects.toThrow('job 999999 not found');
      } else {
        assertEmptyMasterResult(call.name, await call.invoke(pglite));
        if (postgres) assertEmptyMasterResult(call.name, await call.invoke(postgres));
      }
      if (rust && served) assertEmptyMasterResult(call.name, await call.invoke(rust.engine));
      else if (rust) await expect(call.invoke(rust.engine)).rejects.toMatchObject({
        code: 'engine_capability_missing', reason: 'raw_sql',
        detail: `member=${call.name} capability=raw_sql outcome=none written=nothing`,
      });
    }, 60_000);
  }

  for (const backend of (productRequested ? ['pglite', 'postgres'] : ['pglite']) as Array<'pglite' | 'postgres'>) {
    test(`populated ${backend} attachment, queue, parent, and timeout mutations retain SQL behavior`, async () => {
      const engine = backend === 'pglite' ? pglite : postgres;
      await resetQueueTables(engine);
      await assertRepresentativeSqlWrites(engine);
    }, 60_000);
  }

  if (productRequested) test('populated Rust jobs refuse representative mutations before any write', async () => {
    await assertRustWritesRefuseBeforeWork(rust);
  }, 60_000);
});
