/**
 * Shared MinionJobContext builder (issue #5 — per-job process isolation).
 *
 * Extracted verbatim from MinionWorker.executeJob so the same DB-backed
 * context wiring serves BOTH execution modes:
 *
 *   inline  — the worker builds it against its own engine/queue;
 *   process — `gbrain jobs run-child` builds it against the CHILD's engine
 *             (child-owns-engine design: every write below is token-fenced,
 *             so a reclaimed job's orphan child degrades to a no-op writer).
 *
 * Behavioral no-op for the inline path.
 */

import type { BrainEngine } from '../engine.ts';
import type { MinionQueue } from './queue.ts';
import type { MinionJob, MinionJobContext, TokenUpdate } from './types.ts';

const LOCK_TOKEN_SYMBOL = Symbol.for('gbrain.minionJob.lockToken');
const ATTEMPTS_STARTED_SYMBOL = Symbol.for('gbrain.minionJob.attemptsStarted');
export function lockTokenForJob(job: MinionJobContext): string | undefined {
  const token = (job as unknown as Record<symbol, unknown>)[LOCK_TOKEN_SYMBOL];
  return typeof token === 'string' ? token : undefined;
}
export function attemptsStartedForJob(job: MinionJobContext): number | undefined {
  const started = (job as unknown as Record<symbol, unknown>)[ATTEMPTS_STARTED_SYMBOL];
  return typeof started === 'number' && Number.isFinite(started) ? started : undefined;
}

export function buildJobContext(
  engine: BrainEngine,
  queue: MinionQueue,
  job: MinionJob,
  lockToken: string,
  signal: AbortSignal,
  shutdownSignal: AbortSignal,
): MinionJobContext {
  const ctx: MinionJobContext = {
    id: job.id,
    name: job.name,
    data: job.data,
    submission_authority: job.submission_authority,
    attempts_made: job.attempts_made,
    idempotency_key: job.idempotency_key,
    created_at: job.created_at,
    signal,
    deadlineAtMs: job.timeout_at != null ? job.timeout_at.getTime() : null,
    shutdownSignal,
    updateProgress: async (progress: unknown) => {
      await queue.updateProgress(job.id, lockToken, progress);
    },
    updateTokens: async (tokens: TokenUpdate) => {
      await queue.updateTokens(job.id, lockToken, tokens);
    },
    log: async (message: string | Record<string, unknown>) => {
      const value = typeof message === 'string' ? message : JSON.stringify(message);
      await engine.executeRaw(
        `UPDATE minion_jobs SET stacktrace = COALESCE(stacktrace, '[]'::jsonb) || to_jsonb($1::text),
          updated_at = now()
         WHERE id = $2 AND status = 'active' AND lock_token = $3`,
        [value, job.id, lockToken]
      );
    },
    isActive: async () => {
      const rows = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM minion_jobs WHERE id = $1 AND status = 'active' AND lock_token = $2`,
        [job.id, lockToken]
      );
      return rows.length > 0;
    },
    readInbox: async () => {
      return queue.readInbox(job.id, lockToken);
    },
  };
  Object.defineProperty(ctx, LOCK_TOKEN_SYMBOL, { value: lockToken, enumerable: true });
  Object.defineProperty(ctx, ATTEMPTS_STARTED_SYMBOL, { value: job.attempts_started, enumerable: false });
  return ctx;
}
