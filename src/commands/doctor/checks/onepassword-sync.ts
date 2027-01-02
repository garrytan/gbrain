/**
 * onepassword_sync: what an owner should fix about the keys that come from 1Password. Local owner only, and not recorded in
 * the brain: it names keys and items. It reads what the last sync wrote down and asks neither 1Password nor a provider.
 */
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';

const forOwner = (ctx: DoctorContext): boolean => !ctx.remote && process.env.GBRAIN_ENFORCED_MEMBER === undefined;

async function runOnePasswordCheck(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (!forOwner(ctx)) return checks;
  const [{ status }, { FileVaultBackend, openVault }] = await Promise.all([import('../../../core/creds/onepassword.ts'), import('../../../core/creds/vault.ts')]);
  const docs = 'docs/guides/onepassword-sync.md';
  try {
    const vault = openVault();
    if (!(vault instanceof FileVaultBackend)) return checks;
    const now = await status({ vault });
    if (!now.connected && now.withdrawn.length === 0) return checks;
    // A key that is out of use matters here only when GBrain is left without one. The rest is in the status.
    const problems = [
      ...(now.token?.problem && now.last_error?.code !== 'onepassword_token_file' ? [now.token.problem] : []), ...(now.last_error ? [`The last sync failed: ${now.last_error.message} ${now.last_error.what_helps}`] : []), ...(now.stale ? [now.stale] : []),
      ...now.withdrawn.filter(gone => gone.stands_still.length > 0).map(gone => gone.message),
      ...now.items.filter(item => item.state === 'skipped' || item.state === 'conflict').map(item => `"${item.title}"${item.id ? ` (${item.id})` : ''}: ${item.message}`),
    ];
    if (problems.length > 0) checks.push({ name: 'onepassword_sync', status: 'warn', message: `Keys from 1Password need attention. ${problems.join(' ')}`, details: { problems, docs }, fix: agentFix(['gbrain', 'creds', '1password', 'status', '--json'], 'Names each item and key with what helps; it changes nothing.', 'onepassword_sync', { docs }) });
    else checks.push({ name: 'onepassword_sync', status: 'ok', message: now.last_success_at ? `Keys from the 1Password vault "${now.vault?.name}" are up to date (last sync ${now.last_success_at}).` : now.connected ? '1Password is connected, and no sync has run yet. Start it with: gbrain creds 1password sync' : 'No key from 1Password is missing.', details: { docs } });
  } catch { /* silent-read-ok: saved keys that can't be read are the custody check's to report */ }
  return checks;
}

export const onePasswordEntry: DoctorEntry = { name: 'onepassword_sync', emits: ['onepassword_sync'], tier: 'quick', unrecorded: true, ownerOnly: true, appliesTo: forOwner, run: runOnePasswordCheck };
