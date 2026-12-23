/**
 * `init --start-over`: a new empty store beside the old one, which is moved aside whole and never changed.
 *
 * It moves folders, so it keeps its own record outside both sets. The record is synced before the first move, and every
 * later locked command finishes the moves before it does anything else.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { writeState, type CustodyDirs } from './change.ts';
import { statePath } from './change.ts';
import { checkDestination, type DestinationRules } from './destination.ts';
import { confirmation, prepareStore, recordKeyFile, type GivenKey } from './entries.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { newRecoveryKey, openMachineKey, writeKeyFile } from './keys.ts';
import { withNewKey } from './output.ts';
import { requireOwnerOnly } from './owner-only.ts';
import { settleReadable } from './readable.ts';
import { shellPath } from './shown.ts';
import { turnMatchKeys, type MatchList } from './recognition.ts';
import { buildingName, finishOrExplain, finishSwitch, movedCredentials, readState, recordAt, sealedFilesIn, stagedFoldersIn, storeStatus, sweepStaged, switchPath, withStoreLock, type SwitchRecord } from './state.ts';
import type { CustodyState } from './types.ts';

/** A copied folder can lack a file that its unfinished change had staged. Then the change stays as it is and moves aside with the rest. */
function finishOrLeave(dirs: CustodyDirs, old: CustodyState): CustodyState {
  try { return finishOrExplain(dirs, old); }
  catch (error) { if (isCustodyError(error) && old.applying?.files.some(file => file.staged !== null && file.staged === error.facts.path)) return old; throw error; }
}

export interface StartOverResult { recovery_id: string; recovery_out: string | null; machine_key: { id: string; path: string }; confirmed: boolean; previous_folder: string; previous_folders: string[]; auto_backup: boolean; managed_inventory: 'known' | 'unknown' }

export async function startOver(dirs: CustodyDirs, input: { recoveryOut: string; given?: undefined; machineKeyPath: string | null; rules: DestinationRules } | { recoveryOut?: undefined; given: GivenKey; machineKeyPath: string | null; rules: DestinationRules }): Promise<StartOverResult> {
  return withStoreLock(dirs, async () => {
    if (storeStatus(dirs) === 'absent') throw custodyError('custody_not_initialized', 'There is no store here to start over from.', { next: 'Run gbrain custody init --recovery-out <file>.' });
    let old: CustodyState | null = null;
    try { old = readState(dirs); } catch { old = null; } // silent-read-ok: starting over is the way out of a record that can't be read, and the old store is kept whole
    // Its list of readable files counts even when nothing else in the record can be trusted.
    const listed = old ? null : recordAt(statePath(dirs))?.readable_pending ?? null;
    if (old) old = finishOrLeave(dirs, old);
    if (old) old = settleReadable(dirs, old);
    const out = input.given ? null : checkDestination(input.recoveryOut, 'key', input.rules);
    if (out?.existing) throw custodyError('custody_destination_exists', 'A file already exists where the recovery key would go.');
    if (out) requireOwnerOnly(out.path, 'recovery-out');
    const recovery = input.given ? input.given.key : await newRecoveryKey();
    const made = await prepareStore({ recovery, machineKeyPath: input.machineKeyPath, rules: { ...input.rules, keyFiles: [...input.rules.keyFiles, ...(out ? [out.path] : [])] }, autoBackup: old ? old.auto_backup : false });
    // Without its key the old list can't be used, so every managed file stays out of readable backups until the owner looks.
    let kept: MatchList = { match_keys: made.state.match_keys, never_readable: old?.never_readable ?? [], managed_ok: [], managed_inventory: 'unknown' };
    if (old) try { kept = await turnMatchKeys(old, input.given?.key.id === old.recovery.recovery_id ? input.given.key.identity : (await openMachineKey(old.machine_key)).identity, [made.machine.recipient, recovery.recipient], []); } catch { /* the old machine key is gone */ }
    let state: CustodyState = {
      ...made.state, ...kept, readable_pending: old ? old.readable_pending : listed,
      recovery: { ...made.state.recovery, written_to: out?.path ?? null, known_key_files: [...(old?.recovery.known_key_files ?? []), ...(out ? [{ path: out.path, recovery_id: recovery.id }] : [])] },
    };
    const confirmed = input.given !== undefined && confirmation(state = recordKeyFile(state, input.given), input.given).confirmed;
    if (confirmed) state = { ...state, recovery: { ...state.recovery, confirmed_at: new Date().toISOString() } };
    const building = buildingName(dirs, state);
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    mkdirSync(join(dirs.home, building, 'versions'), { recursive: true, mode: 0o700 });
    writeState({ ...dirs, custody: join(dirs.home, building) }, state);
    const record: SwitchRecord = { version: 1, building, previous: `custody.old-${stamp}`, credentials: [...sealedFilesIn(dirs), ...stagedFoldersIn(dirs)] };
    const folder = join(dirs.home, record.previous), beside = movedCredentials(dirs, record.previous);
    const commit = async (): Promise<void> => {
      if (out) writeKeyFile(out.path, recovery.identity);
      writeKeyFile(made.keyPath, made.machine.identity);
      atomicWriteFileSync(switchPath(dirs), `${JSON.stringify(record)}\n`, { mode: 0o600, durable: true });
    };
    try { await (out ? withNewKey(dirs, { recovery_key: { id: recovery.id, path: out.path } }, commit) : commit()); }
    catch (error) { if (!existsSync(switchPath(dirs))) await sweepStaged(dirs); throw error; }
    const gone = finishSwitch(dirs);
    const result = { recovery_id: recovery.id, recovery_out: out?.path ?? null, machine_key: { id: made.machine.id, path: made.keyPath }, confirmed, previous_folder: folder, previous_folders: [folder, ...(beside.startsWith(folder) ? [] : [beside])], auto_backup: state.auto_backup, managed_inventory: state.managed_inventory };
    if (gone.length > 0) throw custodyError('custody_storage_error', `The new store is ready, and the old one is in ${shellPath(folder)}. But this was not there any more when the old store was moved: ${gone.map(shellPath).join(' ')}. Another program moved or deleted it at the same time.`, { changed: 'partial', next: 'Look for those files, and put them with the old store. They open only with its keys.', detail: { ...result } });
    return result;
  });
}
