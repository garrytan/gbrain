/**
 * #13375: doctor `claimed_folder_sync`. While managed writing is off, a claimed folder syncs only when gbrain claimed it
 * by itself (persistence/pre-activation-release.ts `classicSyncClaims`); every other one is refused by `gbrain sync` and
 * skipped by automatic sync, so edits made in it by hand never reach the brain. Each is named with the reason and the
 * command sync itself prints.
 */
import type { Check } from '../../doctor.ts';
import type { BrainEngine } from '../../../core/engine.ts';
import { writerAdminState } from '../../../core/persistence/admin-intent.ts';
import { readManagedMode } from '../../../core/persistence/managed-mode.ts';
import { classicSyncClaims, type ClaimRefusal } from '../../../core/persistence/pre-activation-release.ts';
import { releaseClaimsFix } from '../../../core/persistence/sync-authority.ts';
import { checkError, doctorVerify } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

const NAME = 'claimed_folder_sync';
const WHY: Record<ClaimRefusal, string> = {
  claimed_on_purpose: 'it was claimed for managed writing, which was never turned on',
  postgres: 'it was claimed for managed writing, which was never turned on',
  other_host: 'another machine or gbrain home owns it',
};

export async function checkClaimedFolderSync(engine: BrainEngine): Promise<Check> {
  try {
    const refused = await readManagedMode(engine) ? [] : (await classicSyncClaims(engine)).filter(claim => claim.refusal);
    if (!refused.length) return { name: NAME, status: 'ok', message: 'gbrain sync is not refused by a claim on any folder.', details: { refused: 0, folders: [] } };
    const folders = refused.map(claim => ({ source_id: claim.sourceId, path: claim.binding?.local_path ?? null, reason: claim.refusal! }));
    return {
      name: NAME, status: 'warn', details: { refused: folders.length, folders },
      message: `gbrain sync refuses ${folders.length} claimed folder(s), so edits made there by hand do not reach the brain: `
        + `${folders.map(folder => `${folder.source_id}${folder.path ? ` (${folder.path})` : ''}: ${WHY[folder.reason]}`).join('; ')}.`,
      fix: { ...releaseClaimsFix(folders[0]!.source_id, await writerAdminState(engine)), verify: doctorVerify(NAME) },
    };
  } catch (error) { return checkError(NAME, 'read the claimed folders', error); }
}

async function runClaimedFolderSync(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push(await checkClaimedFolderSync(connectedEngine(ctx)));
  return checks;
}

export const claimedFolderSyncEntry: DoctorEntry = { name: 'claimed_folder_sync', emits: ['claimed_folder_sync'], run: runClaimedFolderSync };
