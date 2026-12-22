/**
 * `init --start-over`: a new empty store beside the old one, which is moved aside whole and never changed.
 *
 * It moves folders, so it keeps its own record outside both sets. The record is synced before the first move, and every
 * later locked command finishes the moves before it does anything else.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { finishChange, writeState, type CustodyDirs } from './change.ts';
import { checkDestination, type DestinationRules } from './destination.ts';
import { prepareStore } from './entries.ts';
import { custodyError } from './errors.ts';
import { newRecoveryKey, openMachineKey, writeKeyFile } from './keys.ts';
import { matchKeyOf, sealMatchKey } from './recognition.ts';
import { finishSwitch, readState, sealedFilesIn, storeStatus, switchPath, withStoreLock, type SwitchRecord } from './state.ts';
import type { CustodyState } from './types.ts';

export interface StartOverResult { recovery_id: string; recovery_out: string; machine_key: { id: string; path: string }; confirmed: false; previous_folder: string; auto_backup: boolean; managed_inventory: 'known' | 'unknown' }

export async function startOver(dirs: CustodyDirs, input: { recoveryOut: string; machineKeyPath: string | null; rules: DestinationRules }): Promise<StartOverResult> {
  return withStoreLock(dirs, async () => {
    if (storeStatus(dirs) === 'absent') throw custodyError('custody_not_initialized', 'There is no store here to start over from.', { next: 'Run gbrain custody init --recovery-out <file>.' });
    let old: CustodyState | null = null;
    try { old = readState(dirs); if (old.applying) old = finishChange(dirs, old).state; } catch { old = null; }
    const out = checkDestination(input.recoveryOut, 'key', input.rules);
    if (out.existing) throw custodyError('custody_destination_exists', 'A file already exists where the recovery key would go.');
    const recovery = await newRecoveryKey();
    const made = await prepareStore({ recovery, machineKeyPath: input.machineKeyPath, rules: { ...input.rules, keyFiles: [...input.rules.keyFiles, out.path] }, autoBackup: old ? old.auto_backup : false });
    let kept: Pick<CustodyState, 'never_readable' | 'match_key_sealed_b64' | 'managed_inventory'> = { never_readable: old?.never_readable ?? [], match_key_sealed_b64: made.state.match_key_sealed_b64, managed_inventory: 'unknown' };
    if (old) try {
      const matchKey = await matchKeyOf(old, (await openMachineKey(old.machine_key)).identity);
      kept = { never_readable: old.never_readable, match_key_sealed_b64: await sealMatchKey(matchKey, [made.machine.recipient, recovery.recipient]), managed_inventory: old.managed_inventory };
    } catch { /* The old list can't be used without its key, so every managed file stays out of readable backups until the owner looks. */ }
    const state: CustodyState = {
      ...made.state, ...kept,
      recovery: { ...made.state.recovery, written_to: out.path, known_key_files: [...(old?.recovery.known_key_files ?? []), { path: out.path, recovery_id: recovery.id }] },
    };
    const building = `custody.new-${randomBytes(8).toString('hex')}`;
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(2).toString('hex')}`;
    mkdirSync(join(dirs.home, building, 'versions'), { recursive: true, mode: 0o700 });
    writeState({ ...dirs, custody: join(dirs.home, building) }, state);
    writeKeyFile(out.path, recovery.identity);
    writeKeyFile(made.keyPath, made.machine.identity);
    const sameDisk = !existsSync(dirs.creds) || statSync(dirs.creds).dev === statSync(dirs.home).dev;
    const record: SwitchRecord = { version: 1, building, previous: `custody.old-${stamp}`, credentials: sealedFilesIn(dirs), credentials_to: sameDisk ? join(dirs.home, `custody.old-${stamp}`, 'creds') : join(dirs.creds, `.old-${stamp}`) };
    atomicWriteFileSync(switchPath(dirs), `${JSON.stringify(record)}\n`, { mode: 0o600, durable: true });
    finishSwitch(dirs);
    return { recovery_id: recovery.id, recovery_out: out.path, machine_key: { id: made.machine.id, path: made.keyPath }, confirmed: false, previous_folder: join(dirs.home, record.previous), auto_backup: state.auto_backup, managed_inventory: state.managed_inventory };
  });
}
