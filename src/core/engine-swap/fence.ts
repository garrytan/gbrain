/**
 * State 2 of a swap run: the database-enforced write fence on the primary, through graduation custody
 * (graduation-schema.ts). The primary records a `persistence_graduation` source row for the run, and the
 * `gbrain_graduation_fence` statement trigger goes on every table, `ENABLE ALWAYS`: every write is refused unless its
 * transaction carries the run (`SET LOCAL gbrain.graduation_run`). The fence stays after cutover and across restarts;
 * only the run (and later the reverse follower) writes through it.
 *
 * Before the fence, the graduation drain finishes this host's admitted requests, so nothing already acknowledged is
 * left behind it.
 */
import type { BrainEngine } from '../engine.ts';
import { installFenceTriggers } from '../engine-sql/graduation-fence.ts';
import type { GBrainConfig } from '../config.ts';
import { swapRefusal } from './refusals.ts';
import type { ManagedRunGate } from './plan.ts';
import { drainForGraduation } from '../persistence/graduation-drain.ts';
import {
  graduationFenceStatus, readGraduationRow, setSourceState, withGraduationRun,
} from '../persistence/graduation-schema.ts';
import type { GraduationBlocker } from '../persistence/engine-graduation.types.ts';

export interface FenceResult {
  drained: readonly string[];
  tables: number;
}

/**
 * `engine_swap_refused` / `unsupported_partition_layout` for a leaf the fence cannot cover that the install finds inside the fence
 * transaction (attached after the run's gate read the layout). The transaction rolls back, so nothing is fenced or recorded.
 */
function partitionLayoutRefusal(leaves: string[]): Error {
  return swapRefusal('unsupported_partition_layout',
    `a partitioned table of this brain has a partition leaf that the write fence cannot cover (${leaves.length} partition leaf(s) that are foreign tables or in another schema (names only): ${leaves.join(', ')}).`,
    'The leaf was attached after the run checked the layout. The write fence covers the ordinary and partitioned tables of the current schema only, so that leaf could take writes the fence does not refuse; nothing was fenced. Detach the leaf (ALTER TABLE ... DETACH PARTITION), then read the plan again.');
}

/** Thrown when the drain leaves a blocker it cannot clear (a request that needs the user, a writer held elsewhere). */
export class DrainBlockedError extends Error {
  constructor(readonly blockers: readonly GraduationBlocker[]) {
    super(`the graduation drain left ${blockers.length} blocker(s): ${blockers.map(b => b.kind).join(', ')}`);
  }
}

/**
 * Drains, records the source row of `runId` and installs the fence on every table, in one transaction. Idempotent for the
 * same run: a resume whose fence is already up on every table checks managed mode with the fence up (`gate` phase `fenced`)
 * and changes nothing, and one that finds a table without the fence drains again and repairs it. Otherwise `gate`
 * (plan.ts managedRunGate) runs before the drain and again inside the fence transaction, after every trigger is in place:
 * the trigger DDL locks each table against a concurrent write, so the state it reads there is the state the copy carries,
 * and a refusal there rolls back the fence and the source row together, so a later run can take custody. The transaction
 * is `READ COMMITTED` on any default isolation: under `REPEATABLE READ` its snapshot would predate the locks, and a source
 * claim committed while the DDL waited (a write that never touches the mode row) would pass unseen, leaving a fence the next
 * check refuses.
 */
export async function fencePrimary(primary: BrainEngine, runId: string, opts: { hostId: string; config: GBrainConfig; drainTimeoutMs?: number; gate?: ManagedRunGate }): Promise<FenceResult> {
  const row = await readGraduationRow(primary);
  const ours = row !== null && row.run_id === runId;
  const before = await graduationFenceStatus(primary);
  if (ours && before.unfenced.length === 0) {
    // The fence committed before the record advanced (a crash between them): the brain already refuses writes.
    await opts.gate?.(primary, 'fenced');
    return { drained: [], tables: before.tables };
  }
  await opts.gate?.(primary, 'before_drain');
  const result = await drainForGraduation(primary, { timeoutMs: opts.drainTimeoutMs ?? 120_000, hostId: opts.hostId, config: opts.config });
  if (result.blockers.length) throw new DrainBlockedError(result.blockers);
  await withGraduationRun(primary, runId, async tx => {
    if (!ours) await setSourceState(tx, runId, 'quiesced');
    await installFenceTriggers(tx, { refuse: partitionLayoutRefusal });
    await opts.gate?.(tx, 'in_fence');
  }, { readCommitted: true });
  const status = await graduationFenceStatus(primary);
  if (status.unfenced.length) throw new Error(`the write fence is missing on ${status.unfenced.length} table(s)`);
  return { drained: result.drained, tables: status.tables };
}

/** Whether the primary is fenced for `runId`: its source row names the run and every table has the fence. */
export async function primaryFenced(primary: BrainEngine, runId: string): Promise<boolean> {
  return (await primaryFenceState(primary, runId)).state === 'up';
}

/**
 * The write fence as a resume finds it: `up` when the source row names `runId` and every table has the fence; `down` when
 * no table has it, so the primary takes writes; `partial` otherwise (some tables have it, or the row names another run),
 * so writes to `fenced` of `tables` tables are refused.
 */
export interface PrimaryFenceState { state: 'up' | 'partial' | 'down'; fenced: number; tables: number }
export async function primaryFenceState(primary: BrainEngine, runId: string): Promise<PrimaryFenceState> {
  const row = await readGraduationRow(primary);
  const status = await graduationFenceStatus(primary);
  const ours = row !== null && row.role === 'source' && row.run_id === runId;
  const state = status.fenced === 0 ? 'down' : ours && status.unfenced.length === 0 ? 'up' : 'partial';
  return { state, fenced: status.fenced, tables: status.tables };
}

/** Marks the source row `cutover` once authority has moved (the fence stays). */
export async function markPrimaryCutover(primary: BrainEngine, runId: string): Promise<void> {
  await withGraduationRun(primary, runId, async tx => {
    const row = await readGraduationRow(tx, { forUpdate: true });
    if (row?.state === 'cutover') return;
    await setSourceState(tx, runId, 'cutover');
  });
}
