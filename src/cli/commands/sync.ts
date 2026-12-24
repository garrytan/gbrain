/**
 * `gbrain sync`: post-connect dispatch, run by handleCliOnly with the
 * engine connectEngine() opened. Moved verbatim from the src/cli.ts
 * handleCliOnly switch (refactor wave 1, W4 cli); the record lives in
 * src/cli/command-table.ts.
 *
 * A refusal that carries an agent-contract `fix` (e.g. `sync_not_applicable`,
 * `writer_coordinator_required`) renders through `renderCliError` so the
 * operator sees the code, the exact next command and why (`--json`: the v1
 * envelope on stdout).
 */
import type { BrainEngine } from '../../core/engine.ts';
import { OperationError, opError } from '../../core/ops/contract.ts';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { writeCliError } from '../cli-error.ts';
import { withAdmissionOrigin } from '../../core/persistence/admission-origin.ts';

export async function run(engine: BrainEngine, args: string[]): Promise<void> {
  const { runSync } = await import('../../commands/sync.ts');
  // #6696 (A5): an operator's sync is interactive; autopilot's sync jobs run outside this command, as background.
  // GST-2869: only this entry lets sync own SIGTERM/SIGHUP; a worker's sync job (sync-retry-failed) keeps the worker's.
  await renderSyncRefusals(args, () => withAdmissionOrigin('interactive', () => runSync(engine, args, { ownSignals: true })));
}

/** How `gbrain sync` reports what a run threw, here or in the process that holds the brain (sync-source-delegate.ts). */
export async function renderSyncRefusals(args: string[], body: () => Promise<void>): Promise<void> {
  const { SyncLockBusyError } = await import('../../core/sync-lock.ts');
  try {
    await body();
  } catch (err) {
    // D1/D2: a busy sync lock is a retryable sync_in_progress refusal (its
    // message names the holder and the --break-lock recovery), not an
    // unclassified internal error.
    if (err instanceof SyncLockBusyError) {
      throw opError('sync_in_progress', err.message,
        `Wait for the running sync to finish and retry. If its holder is dead, run \`gbrain sync --break-lock\` (with the same --source).`,
        { reason: 'lock_busy', detail: err.lockKey });
    }
    if (!(err instanceof OperationError) || !err.fix) throw err;
    setCliExitVerdict(writeCliError(err, 'sync', { json: args.includes('--json') }));
  }
}
