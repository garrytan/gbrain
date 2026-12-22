/**
 * Crash-safe work leases, monotonic fencing epochs, and idempotent job effect
 * checkpoints (engine-neutral contract over existing SQL primitives).
 */

export const WORK_LEASE_EPOCH_OP = 'work-lease-epoch';
export const JOB_EFFECT_CHECKPOINT_OP = 'job-effect-checkpoint';

export type WorkFaultPoint =
  | 'before_claim_commit'
  | 'mid_effect_batch'
  | 'after_effect_before_ack'
  | 'after_lease_expiry_before_commit'
  | 'between_child_done_and_parent_resolve';

export interface WorkFaultHook {
  onFaultPoint(point: WorkFaultPoint): Promise<void> | void;
}

export class LeaseFencedError extends Error {
  readonly code = 'lease_fenced' as const;
  readonly leaseKey: string;
  readonly epoch: bigint;

  constructor(leaseKey: string, epoch: bigint, detail?: string) {
    super(
      detail
        ? `lease '${leaseKey}' fenced at epoch ${epoch.toString()}: ${detail}`
        : `lease '${leaseKey}' fenced at epoch ${epoch.toString()} (expired or superseded)`,
    );
    this.name = 'LeaseFencedError';
    this.leaseKey = leaseKey;
    this.epoch = epoch;
  }
}

export class InjectedWorkFaultError extends Error {
  readonly code = 'injected_work_fault' as const;
  readonly point: WorkFaultPoint;

  constructor(point: WorkFaultPoint) {
    super(`injected work fault at '${point}'`);
    this.name = 'InjectedWorkFaultError';
    this.point = point;
  }
}

export interface MonotonicLeaseHandle {
  readonly leaseKey: string;
  readonly holderId: string;
  readonly holderPid: number;
  readonly acquisitionToken: string;
  readonly epoch: bigint;
  readonly acquiredAt: string;
  readonly ttlExpiresAt: string;
}

export type LeaseAcquireResult =
  | { acquired: true; handle: MonotonicLeaseHandle }
  | { acquired: false; currentHolder: string | null; currentEpoch: bigint; ttlExpiresAt: string | null };

export type LeaseRenewResult =
  | { renewed: true; ttlExpiresAt: string; epoch: bigint }
  | { renewed: false; fenced: true; currentEpoch: bigint };

export interface EffectCheckpointState {
  checkpointKey: string;
  completedEffects: Set<string>;
  completed: boolean;
  summary: Record<string, unknown> | null;
  updatedAt: string | null;
}

export interface EffectCommitResult {
  executed: boolean;
  alreadyCommitted: boolean;
  checkpointKey: string;
  effectKey: string;
}
