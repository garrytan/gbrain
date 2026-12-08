/**
 * `gbrain engine swap --to rust --abort`: the way out of a run that cannot finish and has not moved authority.
 *
 * A run that stopped behind the write fence (a managed carry that refuses, a verification that cannot pass) keeps the old
 * primary fenced until it finishes, and some refusals cannot be fixed from outside the fence: a row the Rust store cannot
 * carry exactly cannot be edited while every write is refused. The abort undoes what the run did to the old engine and
 * leaves the brain as it was before the run: the write fence is dropped, the run's source row is marked `abandoned`, its
 * change tracking is removed, and its fence in the Rust store is released. The run record is moved aside last, so a retry
 * after a failure in between finds the run and finishes the job (every step is idempotent).
 *
 * Allowed only before authority moved (`planned`, `checkpointed`, `fenced`, `verified`) and only while the config still
 * names the old primary. A run past that point finishes with `--resume` or goes back with a failback.
 *
 * Known limit: after a managed carry that refused at its finish, the Rust shadow store may keep the carried brain-mode row.
 * The abort does not clear it; the next run clears it before its own carry (`withholdManagedMode`).
 */
import { dirname } from 'node:path';
import { flushDirectory } from '../fs-durable.ts';
import { toEngineConfig, type GBrainConfig } from '../config.ts';
import { shadowBrainKey } from '../../shadow/state.ts';
import type { BrainEngine } from '../engine.ts';
import { CarryTrackingError, dropCarryTracking } from '../engine-sql/managed-carry-tracking.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { abandonSourceRow, dropGraduationFence, readGraduationRow, withGraduationRun } from '../persistence/graduation-schema.ts';
import { configNamesStore } from './route.ts';
import { primaryFenceState } from './fence.ts';
import { swapSourceKind } from './source.ts';
import { REAL_FS, type SwapFs, type SwapRecord, type SwapState } from './record.ts';

const ABORTABLE: readonly SwapState[] = ['planned', 'checkpointed', 'fenced', 'verified'];

function abortRefusal(message: string, suggestion: string): OperationError {
  return opError('invalid_params', message, suggestion, { docs: 'docs/guides/engine-swap.md#abort' });
}

/** Where the record goes: next to it, under a name nothing reads, so `--status` and `--resume` see no run. */
export const abortedRecordPath = (recordPath: string, runId: string): string => recordPath.replace(/run\.json$/, `run.aborted-${runId}.json`);

/** The brain key `config` opens (the shadow directory name, as the run recorded it); null when the config names no store. */
function configBrainKey(config: GBrainConfig): string | null {
  return shadowBrainKey(toEngineConfig(config));
}

/**
 * Throws unless `record` may be aborted now: its state is before the switch, and both the config file as it is (`file`) and
 * the config this process resolved (`loaded`, the file plus the environment) name the old primary of the run by its brain
 * key, not the Rust store and not another database. Reads nothing else, so it runs before any engine is opened.
 */
export function assertAbortable(record: SwapRecord, file: GBrainConfig | null, loaded: GBrainConfig): void {
  if (!ABORTABLE.includes(record.state)) {
    throw abortRefusal(`The recorded swap run ${record.run_id} is ${record.state}; --abort applies only to a run that has not moved authority (${ABORTABLE.join(', ')}).`,
      record.state === 'succeeded' ? `The swap finished: to go back, run gbrain engine swap --to ${record.brain.engine} --plan.` : 'Finish the run with gbrain engine swap --to rust --resume.');
  }
  const fileKey = file ? configBrainKey(file) : null;
  const names = !!file && swapSourceKind(file) === record.brain.engine && (fileKey === null || fileKey === record.brain.key)
    && configBrainKey(loaded) === record.brain.key;
  if (configNamesStore(record.rust_store) || !names) {
    throw abortRefusal(`The config no longer names the old primary of swap run ${record.run_id} (${record.brain.engine}), so nothing was changed.`,
      'Read gbrain engine swap --status; a run whose config names the Rust store finishes with --resume or goes back with a failback.');
  }
}

export interface AbortDeps {
  primary: BrainEngine;
  recordPath: string;
  /** Releases this run's fence in the Rust store (idempotent; an absent fence is no work). */
  releaseStoreFence: (runId: string) => Promise<unknown>;
  fs?: SwapFs;
}

export interface AbortResult { run_id: string; state: SwapState; fence_dropped: boolean; tracking_dropped: boolean; record: string }

/**
 * Aborts `record`: one transaction on the primary (the fence, the source row and the change tracking together), then the
 * Rust store fence, then the record. A source row of another run, or one past `cutover`, is never touched.
 */
export async function abortSwap(record: SwapRecord, deps: AbortDeps): Promise<AbortResult> {
  const { primary } = deps;
  const runId = record.run_id;
  const done = await withGraduationRun(primary, runId, async tx => {
    const row = await readGraduationRow(tx, { forUpdate: true });
    if (row?.run_id === runId && row.state === 'cutover') throw abortRefusal(`The old primary of swap run ${runId} is recorded as cut over; --abort cannot take it back.`, 'Go back with gbrain engine swap --to ' + record.brain.engine + ' --plan.');
    if (row && row.run_id !== runId && (await primaryFenceState(tx, runId)).state !== 'down') {
      throw abortRefusal(`The write fence on this brain belongs to graduation run ${row.run_id}, not to swap run ${runId}, so nothing was changed.`, 'Finish or roll back that run first.');
    }
    const ours = row?.run_id === runId && row.role === 'source';
    const fenceDropped = ours && row.state !== 'abandoned';
    if (fenceDropped) {
      await dropGraduationFence(tx);
      await abandonSourceRow(tx, runId);
    }
    let trackingDropped = false;
    if (record.managed === true) {
      try { trackingDropped = (await dropCarryTracking(tx, runId)).dropped; } catch (error) {
        if (!(error instanceof CarryTrackingError)) throw error;
        throw abortRefusal(`The managed carry's change tracking could not be removed from the old primary (${error.code}: ${error.message}); nothing was changed.`,
          'Fix what the error names, then run gbrain engine swap --to rust --abort again.');
      }
    }
    return { fenceDropped, trackingDropped };
  });
  // An unmanaged run fences the Rust store at `verified` too (src/core/engine-swap/run.ts), and a run stopped there
  // (route_probe_failed, or a kill after store_fenced) keeps that fence; releasing an absent fence is no work.
  if (record.managed === true || record.state === 'verified') {
    try { await deps.releaseStoreFence(runId); } catch (error) {
      throw abortRefusal(`The old primary takes writes again, but the Rust store fence of swap run ${runId} could not be released (${(error as Error).message}).`,
        'Run gbrain engine swap --to rust --abort again: every step is repeatable.');
    }
  }
  const aside = abortedRecordPath(deps.recordPath, runId);
  (deps.fs ?? REAL_FS).rename(deps.recordPath, aside);
  flushDirectory(dirname(aside), { bestEffort: true });
  return { run_id: runId, state: record.state, fence_dropped: done.fenceDropped, tracking_dropped: done.trackingDropped, record: aside };
}
