/**
 * SQL primitives for monotonic work leases, crash-safe job effect checkpoints,
 * and deduplicated minion child_done inbox delivery.
 *
 * Reuses existing tables (gbrain_cycle_locks, op_checkpoints, op_checkpoint_paths,
 * minion_inbox, minion_jobs) with zero schema migrations. Every JSONB payload written
 * to op_checkpoints.completed_keys is a JSON array honoring the DB CHECK constraint.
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

interface EpochEntry {
  epoch?: string | number;
  holder_id?: string;
  acquisition_token?: string;
}

interface CheckpointMetaEntry {
  completed?: boolean;
  summary?: Record<string, unknown> | null;
}

function parseEpoch(completedKeys: unknown): bigint {
  if (!Array.isArray(completedKeys) || completedKeys.length === 0) return 0n;
  const first = completedKeys[0] as EpochEntry | undefined;
  const raw = first?.epoch;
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
  // Ensure the epoch row exists and serialize all contenders for this leaseKey on it.
  await tx.executeRaw(
    `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
     VALUES ($1, $2, $3::text::jsonb, now())
     ON CONFLICT (op, fingerprint) DO NOTHING`,
    [WORK_LEASE_EPOCH_OP, args.leaseKey, JSON.stringify([{ epoch: '0' }])],
  );
  const [epochRow] = await tx.executeRaw<{ completed_keys: unknown }>(
    `SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2 FOR UPDATE`,
    [WORK_LEASE_EPOCH_OP, args.leaseKey],
  );
  const prevEpoch = parseEpoch(epochRow?.completed_keys);

  const [existing] = await tx.executeRaw<{
    holder_host: string | null;
    ttl_expires_at: string | null;
    is_active: boolean;
  }>(
    `SELECT holder_host, ttl_expires_at::text AS ttl_expires_at, (ttl_expires_at > clock_timestamp()) AS is_active
     FROM gbrain_cycle_locks
     WHERE id = $1
     FOR UPDATE`,
    [args.leaseKey],
  );
  if (existing && existing.is_active) {
    return {
      acquired: false,
      currentHolder: existing.holder_host ?? null,
      currentEpoch: prevEpoch,
      ttlExpiresAt: existing.ttl_expires_at ?? null,
    };
  }

  await runFaultPoint(args.faults, 'before_claim_commit');

  const nextEpoch = prevEpoch + 1n;
  const [lockRow] = await tx.executeRaw<{ acquired_at: string; ttl_expires_at: string }>(
    `INSERT INTO gbrain_cycle_locks (id, holder_pid, holder_host, acquired_at, ttl_expires_at, last_refreshed_at, acquisition_token)
     VALUES ($1, $2, $3, clock_timestamp(), clock_timestamp() + ($4::double precision * interval '1 millisecond'), clock_timestamp(), $5::uuid)
     ON CONFLICT (id) DO UPDATE
       SET id = EXCLUDED.id,
           acquisition_token = $5::uuid,
           holder_pid = EXCLUDED.holder_pid,
           holder_host = EXCLUDED.holder_host,
           acquired_at = EXCLUDED.acquired_at,
           ttl_expires_at = EXCLUDED.ttl_expires_at,
           last_refreshed_at = EXCLUDED.last_refreshed_at
     RETURNING acquired_at::text AS acquired_at, ttl_expires_at::text AS ttl_expires_at`,
    [args.leaseKey, args.holderPid, args.holderId, ttlMs, args.token],
  );

  await tx.executeRaw(
    `UPDATE op_checkpoints
     SET completed_keys = $3::text::jsonb, updated_at = now()
     WHERE op = $1 AND fingerprint = $2`,
    [
      WORK_LEASE_EPOCH_OP,
      args.leaseKey,
      JSON.stringify([{ epoch: nextEpoch.toString(), holder_id: args.holderId, acquisition_token: args.token }]),
    ],
  );

  return {
    acquired: true,
    handle: {
      leaseKey: args.leaseKey,
      holderId: args.holderId,
      holderPid: args.holderPid,
      acquisitionToken: args.token,
      epoch: nextEpoch,
      acquiredAt: lockRow!.acquired_at,
      ttlExpiresAt: lockRow!.ttl_expires_at,
    },
  };
}

export async function renewMonotonicLeaseTxSql(
  tx: WorkLeaseSqlExec,
  handle: MonotonicLeaseHandle,
  ttlMs: number,
): Promise<LeaseRenewResult> {
  const safeTtlMs = Math.max(100, Math.floor(ttlMs));
  const [epochRow] = await tx.executeRaw<{ completed_keys: unknown }>(
    `SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2 FOR UPDATE`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey],
  );
  const currentEpoch = parseEpoch(epochRow?.completed_keys);
  if (currentEpoch !== handle.epoch) {
    return { renewed: false, fenced: true, currentEpoch };
  }
  const rows = await tx.executeRaw<{ ttl_expires_at: string }>(
    `UPDATE gbrain_cycle_locks
     SET ttl_expires_at = clock_timestamp() + ($3::double precision * interval '1 millisecond'),
         last_refreshed_at = clock_timestamp()
     WHERE id = $1 AND acquisition_token = $2::uuid AND ttl_expires_at > clock_timestamp()
     RETURNING ttl_expires_at::text AS ttl_expires_at`,
    [handle.leaseKey, handle.acquisitionToken, safeTtlMs],
  );
  if (rows.length === 0) {
    return { renewed: false, fenced: true, currentEpoch };
  }
  return { renewed: true, ttlExpiresAt: rows[0]!.ttl_expires_at, epoch: handle.epoch };
}

export async function assertLeaseFencedTxSql(
  tx: WorkLeaseSqlExec,
  handle: MonotonicLeaseHandle,
): Promise<void> {
  const [epochRow] = await tx.executeRaw<{ completed_keys: unknown }>(
    `SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2 FOR SHARE`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey],
  );
  const currentEpoch = parseEpoch(epochRow?.completed_keys);
  if (currentEpoch !== handle.epoch) {
    throw new LeaseFencedError(handle.leaseKey, handle.epoch, `current epoch is ${currentEpoch.toString()}`);
  }
  const lockRows = await tx.executeRaw<{ ok: number }>(
    `SELECT 1 AS ok FROM gbrain_cycle_locks
     WHERE id = $1 AND acquisition_token = $2::uuid AND ttl_expires_at > clock_timestamp()
     FOR KEY SHARE`,
    [handle.leaseKey, handle.acquisitionToken],
  );
  if (lockRows.length === 0) {
    throw new LeaseFencedError(handle.leaseKey, handle.epoch, 'lock row expired, released, or token mismatched');
  }
}

export async function releaseMonotonicLeaseTxSql(
  tx: WorkLeaseSqlExec,
  handle: MonotonicLeaseHandle,
): Promise<boolean> {
  const [epochRow] = await tx.executeRaw<{ completed_keys: unknown }>(
    `SELECT completed_keys FROM op_checkpoints WHERE op = $1 AND fingerprint = $2 FOR UPDATE`,
    [WORK_LEASE_EPOCH_OP, handle.leaseKey],
  );
  const currentEpoch = parseEpoch(epochRow?.completed_keys);
  if (currentEpoch !== handle.epoch) return false;
  const rows = await tx.executeRaw<{ id: string }>(
    `DELETE FROM gbrain_cycle_locks WHERE id = $1 AND acquisition_token = $2::uuid RETURNING id`,
    [handle.leaseKey, handle.acquisitionToken],
  );
  return rows.length > 0;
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
 * Skips silently if the parent is already terminal or an identical child_done for that generation exists.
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
         AND existing.payload->>'type' = 'child_done'
         AND (existing.payload->>'child_id')::bigint = $3::bigint
         AND COALESCE((existing.payload->>'child_claim_generation')::bigint, 0) = $4::bigint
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
