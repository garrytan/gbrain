/**
 * MonotonicLease — fencing-token lease manager backed by the durable epoch,
 * holder and expiry row it keeps per lease in op_checkpoints('work-lease-epoch').
 */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import {
  acquireMonotonicLeaseTxSql,
  assertLeaseFencedTxSql,
  readLeaseEpochSql,
  releaseMonotonicLeaseTxSql,
  renewMonotonicLeaseTxSql,
  type WorkLeaseSqlExec,
} from '../engine-sql/work-lease.ts';
import { NOOP_WORK_FAULTS, runFaultPoint } from './fault-harness.ts';
import type {
  LeaseAcquireResult,
  LeaseRenewResult,
  MonotonicLeaseHandle,
  WorkFaultHook,
} from './types.ts';

export class MonotonicLease {
  private readonly engine: BrainEngine;

  constructor(engine: BrainEngine) {
    this.engine = engine;
  }

  readCurrentEpoch(leaseKey: string): Promise<bigint> {
    return readLeaseEpochSql(this.engine, leaseKey);
  }

  acquire(
    leaseKey: string,
    holderId: string,
    ttlMs: number,
    opts?: { holderPid?: number; faults?: WorkFaultHook },
  ): Promise<LeaseAcquireResult> {
    const token = randomUUID();
    const holderPid = opts?.holderPid ?? process.pid;
    const faults = opts?.faults ?? NOOP_WORK_FAULTS;
    return this.engine.transaction((tx) =>
      acquireMonotonicLeaseTxSql(tx, {
        leaseKey,
        holderId,
        holderPid,
        ttlMs,
        token,
        faults,
      }),
    );
  }

  renew(handle: MonotonicLeaseHandle, ttlMs: number): Promise<LeaseRenewResult> {
    return this.engine.transaction((tx) => renewMonotonicLeaseTxSql(tx, handle, ttlMs));
  }

  assertFenced(tx: WorkLeaseSqlExec, handle: MonotonicLeaseHandle): Promise<void> {
    return assertLeaseFencedTxSql(tx, handle);
  }

  withFencedTransaction<T>(
    handle: MonotonicLeaseHandle,
    fn: (tx: BrainEngine) => Promise<T>,
    opts?: { faults?: WorkFaultHook },
  ): Promise<T> {
    const faults = opts?.faults ?? NOOP_WORK_FAULTS;
    return this.engine.transaction(async (tx) => {
      await assertLeaseFencedTxSql(tx, handle);
      const out = await fn(tx);
      await runFaultPoint(faults, 'after_lease_expiry_before_commit');
      await assertLeaseFencedTxSql(tx, handle);
      return out;
    });
  }

  release(handle: MonotonicLeaseHandle): Promise<boolean> {
    return this.engine.transaction((tx) => releaseMonotonicLeaseTxSql(tx, handle));
  }
}
