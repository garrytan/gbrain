/**
 * SQL primitives for monotonic work leases, crash-safe job effect checkpoints,
 * and deduplicated minion child_done inbox delivery.
 *
 * Self-contained on existing op_checkpoints / op_checkpoint_paths / minion_inbox /
 * minion_jobs tables with zero schema migrations and zero pollution of
 * gbrain_cycle_locks (avoiding any interference with legacy writer-lock checks,
 * managed-persistence activation, or doctor stale_locks).
 */
import type { ChildDoneMessage } from '../minions/types.ts';
import {
  JOB_EFFECT_CHECKPOINT_OP,
  LeaseFencedError,
  WORK_LEASE_EPOCH_OP,
  type EffectCheckpointState,
  type LeaseAcquireResult,
  type LeaseRenewResult,
  type MonotonicLeaseHandle,
  type WorkFaultHook,
} from '../work-lease/types.ts';
import { runFaultPoint } from '../work-lease/fault-harness.ts';

export interface WorkLeaseSqlExec {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

interface EpochLeaseEntry {
  epoch?: string | number;
  active?: boolean;
  holder_id?: string | null;
  holder_pid?: number | null;
  acquisition_token?: string | null;
  acquired_at?: string | null;
  ttl_expires_at?: string | null;
}

interface CheckpointMetaEntry {
  completed?: boolean;
  summary?: Record<string, unknown> | null;
}

function parseEntry(completedKeys: unknown): EpochLeaseEntry {
  if (!Array.isArray(completedKeys) || completedKeys.length === 0) return {};
  const first = completedKeys[0];
  return first && typeof first === 'object' ? (first as EpochLeaseEntry) : {};
}

function parseEpoch(completedKeys: unknown): bigint {
  const raw = parseEntry(completedKeys).epoch;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw);
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return BigInt(raw);
  return 0n;
}

export async function readLeaseEpochSql(exec: WorkLeaseSqlExec, leaseKey: string): Promise<bigint> {
  const [row] = await exec.executeRaw<{ completed_keys: unknown }>(
    `SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`,
    [WORK_LEASE_EPOCH_OP, leaseKey],
  );
  return row ? parseEpoch(row.completed_keys) : 0n;
}

export async function acquireMonotonicLeaseTxSql(
  tx: WorkLeaseSqlExec,
  args: {
    leaseKey: string;
    holderId: string;
    holderPid: number;
    ttlMs: number;
    token: string;
    faults?: WorkFaultHook;
  },
): Promise<LeaseAcquireResult> {
  const ttlMs = Math.max(100, Math.floor(args.ttlMs));
  await tx.executeRaw(
    `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
     VALUES ($1, $2, $3::text::jsonb, clock_timestamp())
     ON CONFLICT (op, fingerprint) DO NOTHING`,
    [WORK_LEASE_EPOCH_OP, args.leaseKey, JSON.stringify([{ epoch: '0', active: false }])],
  );

  const [row] = await tx.executeRaw<{
    completed_keys: unknown;
    is_active: boolean;
    acquired_now: string;
    expires_next: string;
  }>(
    `SELECT completed_keys,
            (
              COALESCE((completed_keys->0->>'active')::boolean, false)
              AND (completed_keys->0->>'ttl_expires_at') IS NOT NULL
              AND (completed_keys->0->>'ttl_expires_at')::timestamptz > clock_timestamp()
            ) AS is_active,
            clock_timestamp()::text AS acquired_now,
            (clock_timestamp() + ($3::double precision * interval '1 millisecond'))::text AS expires_next
     FROM op_checkpoints
     WHERE op = $1 AND fingerprint = $2
     FOR UPDATE`,
    [WORK_LEASE_EPOCH_OP, args.leaseKey, ttlMs],
  );

  const prevEntry = parseEntry(row?.completed_keys);
  const prevEpoch = parseEpoch(row?.completed_keys);
  if (row?.is_active) {
    return {
      acquired: false,
      currentHolder: prevEntry.holder_id ?? null,
      currentEpoch: prevEpoch,
      ttlExpiresAt: prevEntry.ttl_expires_at ?? null,
    };
  }

  await runFaultPoint(args.faults, 'before_claim_commit');

  const nextEpoch = prevEpoch + 1n;
  const acquiredAt = row!.acquired_now;
  const ttlExpiresAt = row!.expires_next;
  const nextPayload: EpochLeaseEntry = {
    epoch: nextEpoch.toString(),
    active: true,
    holder_id: args.holderId,
    holder_pid: args.holderPid,
    acquisition_token: args.token,
    acquired_at: acquiredAt,
    ttl_expires_at: ttlExpiresAt,
  };

  await tx.executeRaw(
    `UPDATE op_checkpoints
     SET completed_keys = $3::text::jsonb, updated_at = clock_timestamp()
     WHERE op = $1 AND fingerprint = $2`,
    [WORK_LEASE_EPOCH_OP, args.leaseKey, JSON.stringify([nextPayload])],
  );

  return {
    acquired: true,
    handle: {
      leaseKey: args.leaseKey,
      holderId: args.holderId,
      holderPid: args.holderPid,
      acquisitionToken: args.token,
      epoch: nextEpoch,
      acquiredAt,
      ttlExpiresAt,
    },
  };
}

export async function renewMonotonicLeaseTxSql(
  tx: WorkLeaseSqlExec,
  handle: MonotonicLeaseHandle,
  ttlMs: number,
): Promise<LeaseRenewResult> {
  const safeTtlMs = Math.max(100, Math.floor(ttlMs));
  const [row] = await tx.executeRaw<{
    completed_keys: unknown;
    is_valid: boolean;
    expires_next: string;
  }>(
    `SELECT completed_keys,
            (
              COALESCE((completed_keys->0->>'active')::boolean, false)
              AND (completed_keys->0->>'acquisition_token') = $3
              AND (completed_keys->0->>'ttl_expires_at') IS NOT NULL
              AND (completed_keys->0->>'ttl_expires_at')::timestamptz > clock_timestamp()
            ) AS is_valid,
            (clock_timestamp() + ($4::double precision * interval '1 millisecond'))::text AS expires_next
     FROM op_checkpoints
     WHERE op = $1 AND fingerprint = $2
     FOR UPDATE`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey, handle.acquisitionToken, safeTtlMs],
  );
  const currentEpoch = parseEpoch(row?.completed_keys);
  if (!row || currentEpoch !== handle.epoch || !row.is_valid) {
    return { renewed: false, fenced: true, currentEpoch };
  }

  const prev = parseEntry(row.completed_keys);
  const updated: EpochLeaseEntry = {
    ...prev,
    epoch: handle.epoch.toString(),
    active: true,
    ttl_expires_at: row.expires_next,
  };
  await tx.executeRaw(
    `UPDATE op_checkpoints
     SET completed_keys = $3::text::jsonb, updated_at = clock_timestamp()
     WHERE op = $1 AND fingerprint = $2`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey, JSON.stringify([updated])],
  );
  return { renewed: true, ttlExpiresAt: row.expires_next, epoch: handle.epoch };
}

export async function assertLeaseFencedTxSql(
  tx: WorkLeaseSqlExec,
  handle: MonotonicLeaseHandle,
): Promise<void> {
  const [row] = await tx.executeRaw<{
    completed_keys: unknown;
    is_valid: boolean;
  }>(
    `SELECT completed_keys,
            (
              COALESCE((completed_keys->0->>'active')::boolean, false)
              AND (completed_keys->0->>'acquisition_token') = $3
              AND (completed_keys->0->>'ttl_expires_at') IS NOT NULL
              AND (completed_keys->0->>'ttl_expires_at')::timestamptz > clock_timestamp()
            ) AS is_valid
     FROM op_checkpoints
     WHERE op = $1 AND fingerprint = $2
     FOR SHARE`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey, handle.acquisitionToken],
  );
  const currentEpoch = parseEpoch(row?.completed_keys);
  if (!row || currentEpoch !== handle.epoch) {
    throw new LeaseFencedError(handle.leaseKey, handle.epoch, `current epoch is ${currentEpoch.toString()}`);
  }
  if (!row.is_valid) {
    throw new LeaseFencedError(handle.leaseKey, handle.epoch, 'lease expired, released, or token mismatched');
  }
}

export async function releaseMonotonicLeaseTxSql(
  tx: WorkLeaseSqlExec,
  handle: MonotonicLeaseHandle,
): Promise<boolean> {
  const [row] = await tx.executeRaw<{ completed_keys: unknown }>(
    `SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2 FOR UPDATE`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey],
  );
  const entry = parseEntry(row?.completed_keys);
  const currentEpoch = parseEpoch(row?.completed_keys);
  if (
    !row ||
    currentEpoch !== handle.epoch ||
    entry.active !== true ||
    entry.acquisition_token !== handle.acquisitionToken
  ) {
    return false;
  }
  const releasedPayload: EpochLeaseEntry = {
    epoch: currentEpoch.toString(),
    active: false,
    holder_id: null,
    holder_pid: null,
    acquisition_token: null,
    acquired_at: null,
    ttl_expires_at: null,
  };
  await tx.executeRaw(
    `UPDATE op_checkpoints
     SET completed_keys = $3::text::jsonb, updated_at = clock_timestamp()
     WHERE op = $1 AND fingerprint = $2`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey, JSON.stringify([releasedPayload])],
  );
  return true;
}

export async function loadEffectCheckpointSql(
  exec: WorkLeaseSqlExec,
  checkpointKey: string,
): Promise<EffectCheckpointState> {
  const [[parent], children] = await Promise.all([
    exec.executeRaw<{ completed_keys: unknown; updated_at: string }>(
      `SELECT completed_keys, updated_at::text AS updated_at FROM op_checkpoints WHERE op = $1 AND fingerprint = $2`,
      [JOB_EFFECT_CHECKPOINT_OP, checkpointKey],
    ),
    exec.executeRaw<{ path: string }>(
      `SELECT path FROM op_checkpoint_paths WHERE op = $1 AND fingerprint = $2 ORDER BY path`,
      [JOB_EFFECT_CHECKPOINT_OP, checkpointKey],
    ),
  ]);
  const meta = Array.isArray(parent?.completed_keys) ? (parent.completed_keys[0] as CheckpointMetaEntry | undefined) : undefined;
  return {
    checkpointKey,
    completedEffects: new Set(children.map((r) => r.path)),
    completed: meta?.completed === true,
    summary: meta?.summary ?? null,
    updatedAt: parent?.updated_at ?? null,
  };
}

export async function hasEffectCommittedSql(
  exec: WorkLeaseSqlExec,
  checkpointKey: string,
  effectKey: string,
): Promise<boolean> {
  const rows = await exec.executeRaw<{ ok: number }>(
    `SELECT 1 AS ok FROM op_checkpoint_paths WHERE op = $1 AND fingerprint = $2 AND path = $3`,
    [JOB_EFFECT_CHECKPOINT_OP, checkpointKey, effectKey],
  );
  return rows.length > 0;
}

export async function ensureEffectCheckpointParentTxSql(
  tx: WorkLeaseSqlExec,
  checkpointKey: string,
): Promise<void> {
  await tx.executeRaw(
    `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
     VALUES ($1, $2, $3::text::jsonb, now())
     ON CONFLICT (op, fingerprint) DO NOTHING`,
    [JOB_EFFECT_CHECKPOINT_OP, checkpointKey, JSON.stringify([{ completed: false, summary: null }])],
  );
}

export async function recordEffectCommittedTxSql(
  tx: WorkLeaseSqlExec,
  checkpointKey: string,
  effectKey: string,
): Promise<boolean> {
  await ensureEffectCheckpointParentTxSql(tx, checkpointKey);
  const rows = await tx.executeRaw<{ path: string }>(
    `INSERT INTO op_checkpoint_paths (op, fingerprint, path)
     VALUES ($1, $2, $3)
     ON CONFLICT (op, fingerprint, path) DO NOTHING
     RETURNING path`,
    [JOB_EFFECT_CHECKPOINT_OP, checkpointKey, effectKey],
  );
  if (rows.length > 0) {
    await tx.executeRaw(
      `UPDATE op_checkpoints SET updated_at = now() WHERE op = $1 AND fingerprint = $2`,
      [JOB_EFFECT_CHECKPOINT_OP, checkpointKey],
    );
  }
  return rows.length > 0;
}

export async function markEffectCheckpointCompleteTxSql(
  tx: WorkLeaseSqlExec,
  checkpointKey: string,
  summary?: Record<string, unknown>,
): Promise<void> {
  await ensureEffectCheckpointParentTxSql(tx, checkpointKey);
  await tx.executeRaw(
    `UPDATE op_checkpoints
     SET completed_keys = $3::text::jsonb, updated_at = now()
     WHERE op = $1 AND fingerprint = $2`,
    [JOB_EFFECT_CHECKPOINT_OP, checkpointKey, JSON.stringify([{ completed: true, summary: summary ?? null }])],
  );
}

/**
 * Deduplicated child_done inbox delivery keyed by (parent_job_id, child_id, child_claim_generation).
 * Filters strictly to sender = 'minions' and compares text directly so untrusted JSON messages
 * written via send_job_message cannot trigger a 22P02 cast failure.
 */
export const CHILD_DONE_DEDUP_SQL = `INSERT INTO minion_inbox (job_id, sender, payload)
     SELECT $1, 'minions', $2::text::jsonb
     WHERE EXISTS (
       SELECT 1 FROM minion_jobs
       WHERE id = $1 AND status NOT IN ('completed','failed','dead','cancelled')
     )
     AND NOT EXISTS (
       SELECT 1 FROM minion_inbox existing
       WHERE existing.job_id = $1
         AND existing.sender = 'minions'
         AND existing.payload->>'type' = 'child_done'
         AND existing.payload->>'child_id' = $3::text
         AND COALESCE(existing.payload->>'child_claim_generation', '0') = $4::text
     )
     RETURNING id`;

export function childDoneDedupParams(parentJobId: number, msg: ChildDoneMessage): [number, string, number, number] {
  const gen = typeof msg.child_claim_generation === 'number' && Number.isFinite(msg.child_claim_generation)
    ? Math.trunc(msg.child_claim_generation)
    : 0;
  const payload: ChildDoneMessage = { ...msg, child_claim_generation: gen };
  return [parentJobId, JSON.stringify(payload), msg.child_id, gen];
}

export async function insertChildDoneDedup(
  exec: WorkLeaseSqlExec,
  parentJobId: number,
  msg: ChildDoneMessage,
): Promise<boolean> {
  const rows = await exec.executeRaw<{ id: number }>(CHILD_DONE_DEDUP_SQL, childDoneDedupParams(parentJobId, msg));
  return rows.length > 0;
}
