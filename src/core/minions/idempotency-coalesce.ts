/**
 * The coalesce rule of `MinionQueue.add` (#5157 / #5114) and the webhook
 * ingest's idempotency-key fast path. The rule applies `coalesceDecision` to the
 * raw row, so SQL NULL authority stays distinguishable from JSONB null; the
 * statements run in engine-sql/jobs.ts `admitJob`. And
 * `releaseCompletedIdempotencyKey`, which frees a completed row's key for a
 * submitter whose key names work that comes back.
 */
import type { BrainEngine } from '../engine.ts';
import { ERROR_CATALOGUE } from '../error-catalogue.ts';
import { OperationError } from '../ops/contract.ts';
import { coalesceOnIdempotencyKey as coalesceOnKey } from '../engine-sql/jobs.ts';
import { coalesceDecision, legacyJobAuthorityError, type SubmissionAuthority } from './submission-authority.ts';
import { rowToMinionJob, type MinionJob } from './types.ts';

/**
 * `coalesceDecision`, with a legacy refusal's hint naming the active job ids
 * to cancel first, so the printed recovery runs verbatim.
 */
export async function decideCoalesce(tx: BrainEngine, row: Record<string, unknown>, authority: SubmissionAuthority): Promise<'coalesce' | 'release'> {
  try {
    return coalesceDecision(row, authority);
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

/**
 * Free the idempotency key a completed job holds, so the next submission with that key queues new work. The key stays
 * in the row's data, as for a dead or cancelled row whose key `add()` frees. For keys that name an intent that comes
 * back, like a `--background` command's content hash (D9): a waiting or active row keeps its key and still coalesces,
 * and so does a failed one. Returns the id of the row it freed, or null.
 */
export async function releaseCompletedIdempotencyKey(engine: BrainEngine, key: string): Promise<number | null> {
  const rows = await engine.executeRaw<{ id: number }>(
    `UPDATE minion_jobs SET idempotency_key = NULL, data = data || $2::text::jsonb
      WHERE idempotency_key = $1 AND status = 'completed'
      RETURNING id`,
    [key, JSON.stringify({ __released_idempotency_key: key })],
  );
  return rows.length > 0 ? Number(rows[0]!.id) : null;
}
