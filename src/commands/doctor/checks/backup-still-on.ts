/**
 * #13111: a source was removed, unhardened or pointed elsewhere, but its repository's push hook or credential is still on.
 * gbrain leaves those to the user, so this check shows each folder until it is off. The folders come from this machine
 * (`rememberBackup`), because the source row may be gone.
 */
import type { Check } from '../../doctor.ts';
import { backupStillOn, rememberedBackups } from '../../../core/brain-repo-durability.ts';
import type { BackupStillOn } from '../../../core/backup-still-on.ts';
import { loadAllSources } from '../../../core/sources-load.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

async function runBackupStillOn(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const remembered = rememberedBackups();
  if (remembered.length === 0) return checks;
  ctx.progress.heartbeat('backup_still_on');
  const knownSources = await loadAllSources(connectedEngine(ctx), { includeArchived: true });
  const on = remembered.map(r => backupStillOn(r.folder, r.source_id, { knownSources })).filter((b): b is BackupStillOn => b !== null);
  const [first] = on;
  if (!first) checks.push({ name: 'backup_still_on', status: 'ok', message: 'No removed or moved source still has its commits pushed.' });
  else checks.push({ name: 'backup_still_on', status: 'warn', message: on.map(b => `Source "${b.source_id}": ${b.message}`).join(' | '), details: { backups: on }, fix: first.fix });
  return checks;
}

export const backupStillOnEntry: DoctorEntry = { name: 'backup_still_on', emits: ['backup_still_on'], run: runBackupStillOn };
