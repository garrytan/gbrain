/**
 * JobEffectCheckpoint — crash-safe per-effect commit journal backed by
 * op_checkpoints('job-effect-checkpoint') + op_checkpoint_paths.
 *
 * Guarantees idempotent crash recovery: each effect runs at most once per
 * (checkpointKey, effectKey) and is optionally fenced by a MonotonicLease.
 */
import type { BrainEngine } from '../engine.ts';
import {
  assertLeaseFencedTxSql,
  hasEffectCommittedSql,
  loadEffectCheckpointSql,
  markEffectCheckpointCompleteTxSql,
  recordEffectCommittedTxSql,
} from '../engine-sql/work-lease.ts';
import { NOOP_WORK_FAULTS, runFaultPoint } from './fault-harness.ts';
import type {
  EffectCheckpointState,
  EffectCommitResult,
  MonotonicLeaseHandle,
  WorkFaultHook,
} from './types.ts';

export interface RunIdempotentEffectOpts {
  checkpointKey: string;
  effectKey: string;
  lease?: MonotonicLeaseHandle;
  faults?: WorkFaultHook;
  run: (tx: BrainEngine) => Promise<void>;
}

export class JobEffectCheckpoint {
  private readonly engine: BrainEngine;

  constructor(engine: BrainEngine) {
    this.engine = engine;
  }

  load(checkpointKey: string): Promise<EffectCheckpointState> {
    return loadEffectCheckpointSql(this.engine, checkpointKey);
  }

  isEffectDone(checkpointKey: string, effectKey: string): Promise<boolean> {
    return hasEffectCommittedSql(this.engine, checkpointKey, effectKey);
  }

  async recordEffect(
    checkpointKey: string,
    effectKey: string,
    lease?: MonotonicLeaseHandle,
  ): Promise<boolean> {
    return this.engine.transaction(async (tx) => {
      if (lease) await assertLeaseFencedTxSql(tx, lease);
      return recordEffectCommittedTxSql(tx, checkpointKey, effectKey);
    });
  }

  async runIdempotentEffect(opts: RunIdempotentEffectOpts): Promise<EffectCommitResult> {
    const faults = opts.faults ?? NOOP_WORK_FAULTS;
    if (await hasEffectCommittedSql(this.engine, opts.checkpointKey, opts.effectKey)) {
      return {
        executed: false,
        alreadyCommitted: true,
        checkpointKey: opts.checkpointKey,
        effectKey: opts.effectKey,
      };
    }

    return this.engine.transaction(async (tx) => {
      if (opts.lease) await assertLeaseFencedTxSql(tx, opts.lease);
      await runFaultPoint(faults, 'mid_effect_batch');
      const inserted = await recordEffectCommittedTxSql(tx, opts.checkpointKey, opts.effectKey);
      if (!inserted) {
        return {
          executed: false,
          alreadyCommitted: true,
          checkpointKey: opts.checkpointKey,
          effectKey: opts.effectKey,
        };
      }
      await opts.run(tx);
      await runFaultPoint(faults, 'after_effect_before_ack');
      if (opts.lease) {
        await runFaultPoint(faults, 'after_lease_expiry_before_commit');
        await assertLeaseFencedTxSql(tx, opts.lease);
      }
      return {
        executed: true,
        alreadyCommitted: false,
        checkpointKey: opts.checkpointKey,
        effectKey: opts.effectKey,
      };
    });
  }

  markComplete(
    checkpointKey: string,
    lease?: MonotonicLeaseHandle,
    summary?: Record<string, unknown>,
  ): Promise<void> {
    return this.engine.transaction(async (tx) => {
      if (lease) await assertLeaseFencedTxSql(tx, lease);
      await markEffectCheckpointCompleteTxSql(tx, checkpointKey, summary);
    });
  }
}
