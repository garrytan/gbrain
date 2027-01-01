/** What follows a change of the store, whoever made it: the command line or the owner's dashboard. None of it undoes the change. */
import { tendSignIns } from '../connectors/sign-in-custody.ts';
import { CredentialError } from '../creds/errors.ts';
import { backUpStoredKey } from '../creds/vault-custody.ts';
import { credentialsPath, FileVaultBackend, openVault } from '../creds/vault.ts';
import { backupStore, type StoreTarget } from './bundle.ts';
import type { CustodyDirs } from './change.ts';
import type { Notice } from './entries.ts';
import { isCustodyError } from './errors.ts';
import { readState } from './state.ts';
import { stopAsked } from './stop.ts';

export type Target = () => Promise<StoreTarget | null>;

/** How many sign-ins a backup of this store does not hold. */
export async function signIns(): Promise<number> {
  try { return (await openVault().list()).length; } catch { return 0; } // silent-read-ok: the count is only shown
}

/** Uploads after a change when storage is set up. A failure never undoes the change; it leaves the credential unprotected. */
export async function autoUpload(dirs: CustodyDirs, targetOf: Target): Promise<Notice[]> {
  if (stopAsked() || !readState(dirs).auto_backup) return [];
  try {
    const target = await targetOf();
    if (!target) return [];
    const done = await backupStore(dirs, { target }, await signIns());
    return [
      ...(done.note ? [{ code: 'custody_backup_location_unknown', message: done.note }] : []),
      ...(done.omitted.length ? [{ code: 'custody_backup_incomplete', message: 'The backup was uploaded, but something was left out.', ids: done.omitted.map(item => item.id) }] : []),
    ];
  } catch (error) { return [{ code: 'custody_backup_failed', message: `The change is saved here, but the backup did not complete (${isCustodyError(error) ? error.custodyCode : 'custody_storage_error'}).` }]; }
}

/** Encrypts the saved keys and sign-ins once the recovery key is confirmed, or brings the key that opens them up to date. The change of the store has succeeded either way. */
export async function tendSavedKeys(target: Target, when: 'first' | 'repair' | 'asked', path: string = credentialsPath()): Promise<Notice[]> {
  try {
    const status = await new FileVaultBackend(path).encrypt(when), signIns = await tendSignIns(path, async () => {});
    const backup = await backUpStoredKey(path, target);
    const uploaded = backup === 'failed' ? [{ code: 'custody_backup_failed', message: 'The backup of the key that opens the saved keys did not complete. Run gbrain custody backup to see why.' }]
      : backup === 'exported' ? [{ code: 'custody_saved_keys_not_backed_up', message: 'The only backup of the key that opens the saved keys is on this computer. Make one with gbrain custody backup --out <file>, and keep it away from this computer.' }]
      : backup === 'no_storage' ? [{ code: 'custody_saved_keys_not_backed_up', message: 'No backup holds the key that opens the saved keys yet. Make one with gbrain custody backup, and keep it away from this computer.' }] : [];
    return status === 'encrypted' ? [{ code: 'custody_saved_keys_encrypted', message: 'The saved keys in credentials.json are now encrypted too. An older gbrain refuses that file; gbrain creds decrypt writes it back.' }, ...uploaded, ...signIns] : [...uploaded, ...signIns];
  } catch (error) {
    return [{ code: 'custody_saved_keys_not_encrypted', message: `The saved keys in credentials.json could not be encrypted or opened with the key in use now (${error instanceof CredentialError ? error.code : 'unexpected error'}). Nothing was lost. Run gbrain creds encrypt to try again.` }];
  }
}
