/**
 * spend_hook: work that waits because the user's own program (`spend.hook`, core/spend-hook/) stopped a paid model call
 * on this machine, and since when. Reads only local files. Says nothing without a hook, or when nothing waits.
 */
import type { Check } from '../../doctor.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';
import { readSpendHook, SPEND_HOOK_KEY } from '../../../core/spend-hook/setting.ts';

/** A stop nobody ran into again for this long isn't waiting work any more (a command that was run once). */
const FORGET_MS = 2 * 24 * 60 * 60 * 1000;

async function runSpendHook(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  let setting: ReturnType<typeof readSpendHook> = null;
  try { setting = ctx.remote ? null : readSpendHook(); } catch { return checks; } // silent-read-ok: an unusable GBRAIN_HOME is the connection check's finding
  if (!setting) return checks;
  const remove = `gbrain config unset ${SPEND_HOOK_KEY}`;
  if ('broken' in setting) {
    checks.push({ name: 'spend_hook', status: 'warn', message: `Every paid model call on this machine is stopped: ${setting.broken}. Set it again with gbrain config set ${SPEND_HOOK_KEY} '["/full/path/my-hook"]', or remove it: ${remove}` });
    return checks;
  }
  const { readSpendHookWaits } = await import('../../../core/spend-hook/hook.ts');
  const waiting = readSpendHookWaits().filter(w => Date.now() - Date.parse(w.last) < FORGET_MS);
  if (!waiting.length) return checks;
  const broken = waiting.some(w => w.broken);
  const list = waiting.slice(0, 5).map(w => `${w.feature} since ${w.since.slice(0, 16).replace('T', ' ')} UTC (${w.reason})`).join('; ');
  checks.push({ name: 'spend_hook', status: 'warn', details: { hook: setting.argv, waiting },
    message: `${broken ? `The spending hook ${setting.argv[0]} doesn't work, so paid work waits` : 'The spending hook stopped paid work, which waits'}: ${list}${waiting.length > 5 ? `; and ${waiting.length - 5} more` : ''}. It is tried again every hour and goes on by itself once the hook lets it. ${broken ? 'Fix' : 'Change'} the hook, or remove it: ${remove}` });
  return checks;
}

export const spendHookEntry: DoctorEntry = { name: 'spend_hook', emits: ['spend_hook'], run: runSpendHook };
