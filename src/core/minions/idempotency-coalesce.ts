/**
 * The coalesce rule of `MinionQueue.add` (#5157 / #5114) and the webhook
 * ingest's idempotency-key fast path. The rule applies `coalesceDecision` to the
 * raw row, so SQL NULL authority stays distinguishable from JSONB null; the
 * statements run in engine-sql/jobs.ts `admitJob`.
 */
import type { BrainEngine } from '../engine.ts';
import { ERROR_CATALOGUE } from '../error-catalogue.ts';
import { OperationError } from '../ops/contract.ts';
import { coalesceOnIdempotencyKey as coalesceOnKey } from '../engine-sql/jobs.ts';
import { coalesceDecision, legacyJobAuthorityError, type SubmissionAuthority } from './submission-authority.ts';
import { rowToMinionJob, type MinionJob } from './types.ts';

/**
 * `coalesceDecision`, with a legacy refusal's hint naming the active job ids
 * to cancel first, so the printed recovery runs verbatim. `rerunCompleted`
 * releases the key a completed row holds, unless it finished after this submission's
 * transaction began: an identical racing submission queued it, and it did this one's work.
 */
export async function decideCoalesce(tx: BrainEngine, row: Record<string, unknown>, authority: SubmissionAuthority, rerunCompleted = false): Promise<'coalesce' | 'release'> {
  try {
    const decision = coalesceDecision(row, authority);
    return rerunCompleted && row.status === 'completed' && row.finished_during_submit !== true ? 'release' : decision;
  } catch (error) {
    if (!(error instanceof OperationError) || error.docs !== ERROR_CATALOGUE.legacy_job_authority.docs) throw error;
    const active = await tx.executeRaw<{ id: number }>("SELECT id FROM minion_jobs WHERE status = 'active' ORDER BY id LIMIT 10");
    throw legacyJobAuthorityError(row, active.map(job => Number(job.id)));
  }
}

/** Fast path: the row already holding `key`, coalesced, or null once a releasable key was freed (or none exists). The statements are engine-sql/jobs.ts's. */
export async function coalesceOnIdempotencyKey(tx: BrainEngine, key: string, authority: SubmissionAuthority): Promise<MinionJob | null> {
  const existing = await coalesceOnKey(tx, key, (t, row) => decideCoalesce(t, row, authority));
  if (!existing) return null;
  const job = rowToMinionJob(existing);
  job.coalesced = true;
  return job;
}
