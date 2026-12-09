import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { queueFamilyStats } from '../src/core/minions/queue-families.ts';
import { releaseWatchdogClaim } from '../src/core/minions/watchdog-attribution.ts';
import { partitionCompletedSynthesis, recentSynthesisCompletions } from '../src/core/cycle/synthesize-completion.ts';
import { openRustBrain, removeBrainDir, type RustBrainDir } from './engine-parity/rust-arm.ts';

const POSTGRES_URL = process.env.PART5_REFUSAL_JOBS_DATABASE_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5443/part5_refusal_jobs';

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

async function resultOf(call: Call, engine: BrainEngine): Promise<unknown> {
  try {
    return { result: await call.invoke(engine) };
  } catch (error) {
    return { error: { code: (error as { code?: unknown }).code, message: (error as Error).message } };
  }
}

async function resetQueueTables(engine: BrainEngine): Promise<void> {
  await engine.executeRaw('DELETE FROM minion_inbox');
  await engine.executeRaw('DELETE FROM minion_attachments');
  await engine.executeRaw('DELETE FROM dream_synthesis_completions');
  await engine.executeRaw('DELETE FROM minion_jobs');
}

describe('Part 5 historical jobs product boundaries', () => {
  let pglite: PGLiteEngine;
  let postgres: PostgresEngine;
  let rust: RustBrainDir;

  beforeAll(async () => {
    pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    postgres = new PostgresEngine();
    await postgres.connect({ database_url: POSTGRES_URL });
    await postgres.initSchema();
    await resetQueueTables(pglite);
    await resetQueueTables(postgres);
    rust = await openRustBrain();
  }, 120_000);

  afterAll(async () => {
    await pglite.disconnect();
    await postgres.disconnect();
    await rust.engine.disconnect();
    removeBrainDir(rust.dir);
  });

  for (const call of calls) {
    test(`${call.name}: SQL engines retain their current result and Rust refuses before work`, async () => {
      const pgliteResult = await resultOf(call, pglite);
      const postgresResult = await resultOf(call, postgres);
      expect(postgresResult).toEqual(pgliteResult);

      try {
        await call.invoke(rust.engine);
        throw new Error(`${call.name} unexpectedly ran on Rust`);
      } catch (error) {
        const refusal = error as { code?: unknown; reason?: unknown; detail?: unknown };
        expect(refusal.code).toBe('engine_capability_missing');
        expect(refusal.reason).toBe('raw_sql');
        expect(refusal.detail).toBe(`member=${call.name} capability=raw_sql outcome=none written=nothing`);
      }
    }, 60_000);
  }
});
