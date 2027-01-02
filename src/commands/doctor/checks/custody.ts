/**
 * custody: what an owner should fix about encrypted credentials. Local owner only: a remote caller or a restricted member
 * gets no check at all, and nothing is recorded in the brain. It names problems by count, never a credential or a path;
 * `gbrain custody doctor` names them.
 */
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';

const forOwner = (ctx: DoctorContext): boolean => !ctx.remote && process.env.GBRAIN_ENFORCED_MEMBER === undefined;

async function runCustodyCheck(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (!forOwner(ctx)) return checks;
  const [{ BACKUP_REASONS, custodyDirs, storeStatus }, { keptBundles }, { examineStore }, { isCustodyError }, { configuredDestination }] = await Promise.all([
    import('../../../core/custody/state.ts'), import('../../../core/custody/bundle.ts'), import('../../../core/custody/inspect.ts'), import('../../../core/custody/errors.ts'), import('../../../core/custody/places.ts')]);
  let dirs: ReturnType<typeof custodyDirs>;
  try { dirs = custodyDirs(); } catch { return checks; } // silent-read-ok: with an unusable GBRAIN_HOME there is no store, and the connection check says what is wrong with it
  if (storeStatus(dirs) === 'absent' && keptBundles(dirs).length === 0) return checks;
  const docs = 'docs/guides/credential-custody.md';
  const fix = agentFix(['gbrain', 'custody', 'doctor', '--json'], 'Names each problem and one safe next step; it changes nothing.', 'custody', { docs });
  try {
    const counts: Record<string, number> = {};
    const { destination, note } = await configuredDestination();
    if (note) counts.custody_backup_location_unknown = 1;
    for (const { code } of await examineStore(dirs, destination)) counts[code] = (counts[code] ?? 0) + 1;
    const [{ savedKeysProblem }, { credentialsPath }] = await Promise.all([import('../../../core/creds/vault-custody.ts'), import('../../../core/creds/vault.ts')]);
    const saved = await savedKeysProblem(credentialsPath());
    if (saved) counts[saved.code] = 1;
    const { committedKeysNote, readableSignInNotices } = await import('../../../core/connectors/sign-in-custody.ts');
    for (const { code } of await readableSignInNotices()) counts[code] = (counts[code] ?? 0) + 1;
    const found = Object.entries(counts), committed = await committedKeysNote(), also = committed ? ` ${committed}` : '';
    const onlyBackup = found.every(([code]) => BACKUP_REASONS.has(code));
    if (found.length === 0) checks.push({ name: 'custody', status: 'ok', message: 'Every encrypted credential opens here and is in a verified backup that the saved recovery key opens.' + also, details: { docs } });
    else checks.push({ name: 'custody', status: 'warn', message: `${onlyBackup ? 'Every stored credential is encrypted; its backup is not confirmed' : 'Encrypted credentials need attention'}: ${found.map(([code, count]) => `${count} ${code}`).join(', ')}. Run gbrain custody doctor on this machine for the names and fixes.${also}`, details: { counts, docs }, fix });
  } catch (error) {
    checks.push({ name: 'custody', status: 'warn', message: `Encrypted credentials could not be checked (${isCustodyError(error) ? error.custodyCode : 'unexpected error'}).`, details: { docs }, fix });
  }
  return checks;
}

export const custodyEntry: DoctorEntry = { name: 'custody', emits: ['custody'], tier: 'quick', unrecorded: true, ownerOnly: true, appliesTo: forOwner, run: runCustodyCheck };
