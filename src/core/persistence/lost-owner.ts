/**
 * `gbrain sources writer release --lost-owner <host-id>`: the user says that the computer which held this brain's
 * folders is gone for good, for example a lost laptop, or a database restored with `pg_restore` on a new computer. A
 * managed source publishes only through that computer, so until someone says so, no other computer can save to it.
 *
 * It lets go of the folders that computer had, as `gbrain backup restore` does. The pages are in the database and take
 * saves from any computer; a folder is connected again with `gbrain sources writer claim`. Saves that waited for the lost
 * computer, or that it was cut off in, are finished from the database. Only imports of its files end, because those files
 * are gone with it. Nothing is inferred from a silent computer: the host id is the user's word, and the command refuses
 * while that computer runs gbrain.
 */
import { randomUUID } from 'node:crypto';
import type { GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { detachLostOwner, lostOwnerHeld, lostOwnerIsWorking, lostOwnerWorktrees, moveLostWorkToDatabase, takeLostFileWork, unfinishedLostTopology, type LostOwnerHeld } from '../engine-sql/lost-owner.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { assertWriterAdminState, requireWriterAdminIntent, writerAdminState } from './admin-intent.ts';
import { assertWriterAdminUnlocked } from './admin-lock.ts';
import { principalAttribution } from './attribution.ts';
import { withCoordinatedWrite } from './context.ts';
import { managedFilesystemDatastorePath, refreshManagedFilesystemRoots } from './filesystem-guard.ts';
import { currentVerifiedLocalWriter, existingHostIdFor, registerLocalWriter } from './identity.ts';
import { completeWrite, lockCounters } from './journal.ts';
import { principalKey, requestPrincipal, type WriteRequest } from './model.ts';
import { ownerActivity } from './owner-activity.ts';
import { readPersistenceBrain } from './ownership.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { persistenceConsumerConfig, waitForWrites } from './service.ts';
import { lockTopologyPrincipal, topologyPrincipal } from './topology-locks.ts';
import { recordTopologyChange, releaseTopologyReservation } from './topology-receipts.ts';
import { isWriteRequestId } from './types.ts';

export interface LostOwnerReport extends LostOwnerHeld {
  released: boolean;
  lost_owner: string;
  last_active: string | null;
}

/** The preview of letting a lost computer go: the command every refusal that waits for one names. */
export const releaseLostOwnerCommand = (host: string) => `gbrain sources writer release --lost-owner ${host} --dry-run`;

const statusFix = (why: string) => ({ fix: readFix(why, { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });

async function lostOwnerReport(engine: BrainEngine, host: string): Promise<{ report: LostOwnerReport; worktrees: string[] }> {
  if (host === existingHostIdFor(engine)) throw opError('invalid_params', 'This is the computer you are on, so it is not lost.',
    'Name the owner_host_id of the lost computer, as gbrain sources writer status --json prints it. Nothing changed.', statusFix('Shows which computer holds the folder of each source, read-only.'));
  const worktrees = await lostOwnerWorktrees(engine, host);
  if (!worktrees.length) throw opError('invalid_params', `No source of this brain has its folder on computer ${host}.`,
    'Name the owner_host_id of the lost computer, as gbrain sources writer status --json prints it. Nothing changed.', statusFix('Shows which computer holds the folder of each source, read-only.'));
  const owners = [...(await ownerActivity(engine, worktrees)).values()];
  if (owners.some(owner => owner.live) || await lostOwnerIsWorking(engine, worktrees)) throw opError('owner_unavailable', `Computer ${host} is running gbrain now, so it is not lost.`,
    'Nothing changed. If that computer was lost a moment ago, wait two minutes and run the command again. To move a source between two computers you still have, use gbrain sources writer transfer.',
    statusFix('Shows whether that computer runs gbrain, read-only.'));
  return { worktrees, report: { released: false, lost_owner: host, last_active: owners.map(owner => owner.last_active).filter(at => at !== null).sort().at(-1) ?? null, ...await lostOwnerHeld(engine, worktrees) } };
}

async function releaseLostOwner(engine: BrainEngine, host: string, expectedState?: string): Promise<{ report: LostOwnerReport; moved: WriteRequest[] }> {
  // A computer that has only just opened the brain has no registration for its own CLI yet.
  if (!currentVerifiedLocalWriter()) await registerLocalWriter(engine, 'cli');
  const principal = await topologyPrincipal(engine);
  return engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('lock_timeout','5000ms',true),set_config('synchronous_commit','on',true),set_config('gbrain.topology_change','on',true),set_config('gbrain.refresh_barrier','1',true)");
    await readPersistenceBrain(tx, { lock: 'update' });
    await declarePersistenceProtocol(tx);
    await assertWriterAdminState(tx, expectedState);
    await assertWriterAdminUnlocked(tx);
    await tx.executeRaw('SELECT id FROM persistence_worktrees ORDER BY id FOR UPDATE');
    await tx.executeRaw('SELECT id FROM sources ORDER BY id FOR UPDATE');
    const { report, worktrees } = await lostOwnerReport(tx, host);
    const sources = report.sources.map(source => source.id);
    await lockTopologyPrincipal(tx, principal);
    await lockCounters(tx, ['brain', principalKey({ kind: 'local_cli', id: principal }), ...worktrees.map(id => `worktree:${id}`)]);
    for (const change of await unfinishedLostTopology(tx, worktrees)) {
      await releaseTopologyReservation(tx, change);
      await tx.executeRaw("UPDATE persistence_topology_changes SET state='failed', outcome=COALESCE(outcome,'{}'::jsonb)||'{\"error\":\"owner_lost\"}'::jsonb WHERE id=$1::uuid", [change.id]);
    }
    for (const row of await takeLostFileWork(tx, worktrees)) {
      await lockCounters(tx, ['brain', principalKey(requestPrincipal(row)), `worktree:${row.worktree_id}`]);
      await completeWrite(tx, row, 'conflict', {}, { code: 'source_changed', message: 'The computer that held these files is gone, so they were not read. Connect a folder and sync it.' });
    }
    const moved = await moveLostWorkToDatabase(tx, worktrees);
    await withCoordinatedWrite(tx, sources, async () => {
      await detachLostOwner(tx, worktrees, sources);
      // The older setting for the folder of the default source.
      if (sources.includes('default')) await tx.unsetConfig('sync.repo_path');
    }, principalAttribution({ kind: 'local_cli', id: principal }));
    const { sources: folders, last_active, saves, imports, uncommitted } = report;
    const brain = await readPersistenceBrain(tx);
    await recordTopologyChange(tx, { principal, requestId: randomUUID(), intent: { operation: 'writer_release', lost_owner: host }, operation: 'writer_release', sourceId: '*', incarnation: null, worktrees },
      { brain_id: brain.brain_id, lost_owner: host, last_active, sources, saves, imports, uncommitted, worktrees: worktrees.map(id => ({ id, roots: [] })), source_roots: folders.map(folder => folder.local_path).filter(path => path !== null) });
    await refreshManagedFilesystemRoots(tx, managedFilesystemDatastorePath(engine));
    return { report: { ...report, released: true }, moved };
  });
}

/** How long the command waits for the saves it moved. Connecting a folder ends the ones still waiting, so it says so when some are left. */
const FINISH_MS = 60_000;

interface LostOwnerAnswer extends LostOwnerReport {
  action?: string; apply_command?: string;
  finished?: number;
  /** Saves that did not end up in a page, each with the receipt that says why. */
  unfinished?: Array<{ request_id: string; page: string; state: string; code: string | null }>;
  next?: string[];
}

/** `gbrain sources writer release`: `--dry-run` reports and prints the command that does it; without it the reviewed state is required. */
export async function runLostOwnerRelease(engine: BrainEngine, params: Record<string, unknown>, config?: GBrainConfig): Promise<LostOwnerAnswer> {
  const host = params.lost_owner;
  if (!isWriteRequestId(host)) throw opError('invalid_params', 'Say which computer is gone: --lost-owner <host-id>.',
    'Take the owner_host_id of the lost computer from gbrain sources writer status --json. Nothing changed.', statusFix('Shows which computer holds the folder of each source, read-only.'));
  if (params.dry_run === true) {
    const state = await writerAdminState(engine);
    const { report } = await lostOwnerReport(engine, host);
    return { ...report, action: 'writer_release', apply_command: `gbrain sources writer release --lost-owner ${host} --admin-intent writer_release --expected-state ${state}` };
  }
  const { report, moved } = await releaseLostOwner(engine, host, await requireWriterAdminIntent(engine, 'writer_release', params));
  const rows = await waitForWrites(engine, moved, config ?? persistenceConsumerConfig(engine) ?? { engine: engine.kind }, FINISH_MS), unfinished = rows.filter(row => row.state !== 'committed');
  const waiting = unfinished.filter(row => row.completed_at === null).length;
  return { ...report, finished: rows.length - unfinished.length,
    unfinished: unfinished.map(row => ({ request_id: row.request_id, page: `${row.source_id}:${row.slug}`, state: row.state, code: row.error_code })),
    next: ['Saves work again from any computer that opens this brain.',
      ...waiting ? [`${waiting} save(s) are still being finished. Wait until gbrain write-request <request_id> says committed before you connect a folder, because connecting one ends the saves that still wait.`] : [],
      ...report.sources.filter(source => source.local_path).map(source => `To connect the folder of ${source.id} again, put its files on this computer and run gbrain sources writer claim ${source.id} --path <folder> --admin-intent writer_claim --expected-state <admin_state>. gbrain sources writer status --json shows the admin_state.`)] };
}
