/** What keeps backups current: `reload`, `backup --to-storage` and gbrain's own maintenance pass all come through here. */
import type { BrainEngine } from '../engine.ts';
import { AutoBackupOff, backupStore, countedPlace, type BackupResult, type StoreTarget } from './bundle.ts';
import type { CustodyDirs } from './change.ts';
import { heldInStorage } from './cover.ts';
import { isCustodyError } from './errors.ts';
import { configuredTarget, reservedIfKnown } from './places.ts';
import { changedFiles, sealChanged, type Reserved, type SealReport } from './seal.ts';
import { custodyDirs, keptOut, openStore, readState, storeStatus, versionIdsOf, whyUnprotected } from './state.ts';
import type { CustodyState, IndexEntry, VersionRecord } from './types.ts';

export interface Upkeep { dirs: CustodyDirs; target: StoreTarget | null; reserved: Reserved; signIns: number; /** Uploads only while the owner leaves automatic backup on. */ automatic: boolean; /** Transfers that this request may still start. */ tries?: { left: number } }
const sealing = ({ dirs, target, reserved }: Upkeep): Promise<SealReport> => {
  const checked = new Map<string, boolean>();
  return sealChanged(dirs, { reserved, storage: countedPlace(target), heldElsewhere: (state, records) => heldInStorage(target, state, records, checked) });
};
const upload = ({ dirs, target, reserved, signIns, automatic, tries }: Upkeep, keep = 0): Promise<BackupResult> => backupStore(dirs, { target: target!, automatic, tries, keep }, signIns, reserved);
/** Null when the owner turned automatic backup off meanwhile. */
export async function uploadIfOn(how: Upkeep, keep = 0): Promise<BackupResult | null> {
  try { return await upload(how, keep); } catch (error) { if (error instanceof AutoBackupOff) return null; throw error; }
}

/** The credentials whose older version an upload can free, because a backup is all it lacks. */
const helpedByUpload = (state: CustodyState, ids: readonly string[], storage: string | null): IndexEntry[] => storage === null ? [] : state.credentials.filter(entry => ids.includes(entry.id) && entry.previous.length > 0 && entry.previous.every(old => [null, 'custody_not_backed_up', 'custody_backup_location_unknown'].includes(whyUnprotected(state, old, storage))) && state.recovery.confirmed_at !== null && state.recovery.restore_proofs.some(proof => proof.recovery_id === state.recovery.recovery_id && proof.destination === storage));

/** Stores what changed. When only a missing backup stands in the way, the versions stored here are uploaded first. */
export async function sealAll(how: Upkeep, mayUpload: (helped: IndexEntry[]) => boolean | Promise<boolean>): Promise<SealReport & { uploaded: BackupResult | null }> {
  const first = await sealing(how), held = first.blocked.filter(item => item.reason === 'older_version_unprotected').map(item => item.id);
  const helped = helpedByUpload(readState(how.dirs), held, countedPlace(how.target));
  const uploaded = helped.length > 0 && await mayUpload(helped) ? await uploadIfOn(how, 1) : null;
  if (!uploaded) return { ...first, uploaded };
  const again = await sealing(how);
  return { ...again, sealed: [...first.sealed, ...again.sealed], uploaded };
}

/** Seals, then uploads one backup that holds everything. */
export async function sealAndUpload(request: Upkeep): Promise<{ sealed: SealReport; done: BackupResult }> {
  const how = { ...request, tries: { left: 3 } };
  const sealed = await sealAll(how, () => true);
  return { sealed, done: await upload(how) };
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Whether the storage lacks something. A token that renews itself, or bytes that can't be stored here yet, are uploaded at most once a day. */
async function needsUpload({ dirs, target, reserved }: Upkeep): Promise<boolean> {
  const session = await openStore(dirs), { state } = session, storage = countedPlace(target);
  const uploads = state.receipts.filter(receipt => receipt.state === 'uploaded' && receipt.destination === storage && receipt.recovery_id === state.recovery.recovery_id);
  const isMissing = (record: VersionRecord): boolean => !record.excluded && !keptOut(state, record.id, record.described_path) && !uploads.some(receipt => receipt.versions[record.version_id] === record.sealed_sha256);
  const missing = [...state.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...state.unverified].filter(isMissing);
  if (missing.some(record => record.type !== 'rclone_config')) return true;
  if (missing.length === 0 && (await changedFiles(session, reserved(state))).newer.length === 0) return false;
  return !uploads.some(receipt => Date.now() - Date.parse(receipt.at) < DAY_MS);
}

/** Part of `bookkeeping_gc`. Counts only: the names of credentials stay out of reports. Never throws. */
export async function custodyUpkeep(engine: BrainEngine, targetNow: () => Promise<StoreTarget | null> = configuredTarget): Promise<Record<string, number | string>> {
  const dirs = custodyDirs();
  try {
    if (storeStatus(dirs) !== 'present' || versionIdsOf(readState(dirs)).length === 0) return {};
    const sources = await (await import('../sources-load.ts')).loadSourcePaths(engine), state = readState(dirs);
    const target = state.auto_backup ? await targetNow() : null;
    const how: Upkeep = { dirs, target, reserved: now => reservedIfKnown(dirs, now, sources), signIns: await countSignIns(), automatic: true, tries: { left: 3 } };
    const { sealed, blocked, unusable, uploaded: before } = await sealAll(how, helped => helped.some(entry => entry.current.type !== 'rclone_config') || needsUpload(how));
    // A file that was renewed during the first upload waits for the next pass.
    const waits = before?.omitted.some(item => item.reason === 'changed_during_backup') ?? false;
    const uploaded = (!waits && target?.remote && await needsUpload(how) ? await uploadIfOn(how) : null) ?? before;
    return {
      ...(sealed.length ? { custody_sealed_count: sealed.length } : {}), ...(blocked.length ? { custody_blocked_count: blocked.length } : {}), ...(unusable.length ? { custody_unusable_count: unusable.length } : {}),
      ...(uploaded ? { custody_uploaded_count: uploaded.entries } : {}), ...(uploaded?.omitted.length ? { custody_omitted_count: uploaded.omitted.length } : {}),
    };
  } catch (error) { return { custody_error: isCustodyError(error) ? error.custodyCode : 'custody_storage_error' }; }
}

export async function countSignIns(): Promise<number> {
  try { return (await (await import('../creds/vault.ts')).openVault().list()).length; } catch { return 0; } // silent-read-ok: only how many sign-ins this backup can't carry
}
