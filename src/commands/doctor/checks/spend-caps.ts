/**
 * #13511: `spend_caps`. A spending cap saved before `gbrain config set` checked it can hold text its reader does not
 * apply (`0,50`, `$0.50`, `off` where only `unlimited` is known), so gbrain reads another amount than the one that was
 * typed. The check names each one with the amount gbrain reads; only the user knows which amount was meant.
 */
import type { Check } from '../../doctor.ts';
import { checkError, doctorVerify } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { SPEND_CAP_KEYS, unappliedSpendCap, type UnappliedCap } from '../../../core/budget/spend-cap-values.ts';

async function runSpendCaps(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
  const unapplied: UnappliedCap[] = [];
  try {
    for (const key of SPEND_CAP_KEYS) {
      const found = unappliedSpendCap(key, await engine.getConfig(key));
      if (found) unapplied.push(found);
    }
  } catch (error) {
    checks.push(checkError('spend_caps', 'read the spending caps', error));
    return checks;
  }
  if (!unapplied.length) {
    checks.push({ name: 'spend_caps', status: 'ok', message: 'Every spending cap set on this brain is applied as written.' });
    return checks;
  }
  const first = unapplied[0]!;
  checks.push({ name: 'spend_caps', status: 'warn', details: { unapplied },
    message: `${unapplied.length} spending cap(s) hold a value gbrain cannot apply: ${unapplied.map(c => `${c.key} (read as ${c.read_as}; expected ${c.expected})`).join('; ')}. `
      + 'gbrain config get <key> shows what was typed. Ask the user which amount they meant and set it again.',
    fix: { argv: ['gbrain', 'config', 'set', first.key, '<VALUE>'], inputs: [{ name: 'VALUE', how: `The amount the user meant, as ${first.expected}.` }],
      consent: [], actor: 'agent', requires_exclusive: false, why: 'Replaces the first value gbrain cannot apply with the cap the user meant.', verify: doctorVerify('spend_caps') } });
  return checks;
}

export const spendCapsEntry: DoctorEntry = { name: 'spend_caps', emits: ['spend_caps'], run: runSpendCaps };
