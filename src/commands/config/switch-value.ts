/** `config set` on an on/off key (core/config-switches.ts): one spelling is stored, an unknown word is refused, paid work says so. */
import { usageError, writeCliError } from '../../cli/cli-error.ts';
import { inertText } from '../../core/agent-output.ts';
import { configSwitch, switchValueToStore } from '../../core/config-switches.ts';

/** These refused an unknown word with exit 1 before every switch did; a script that checks for it still works. */
const EXITS_1 = /^(embedding_disabled|google\.gmail\.redact_credentials|google_contacts\.identity_links|sync\.slug_conflicts\.auto_remove|sync\.origin_twins\.auto_resolve|fences\..+|recall\..+)$/;

/** The value to store for `typed`; exits with nothing written when the key is a switch and `typed` is no on/off word. */
export function switchValueOrExit(key: string, typed: string): string {
  const stored = switchValueToStore(key, typed);
  if (!stored) return typed;
  if ('value' in stored) return stored.value;
  if (key === 'auto_chronicle') return typed; // refuseInvalidChronicleValue refuses it and names the opt-out (#5876)
  const exit = writeCliError(usageError(`${stored.refusal} (got '${inertText(typed, 80)}'). Nothing was written.`,
    `Ask the user whether ${key} should be on or off, then run gbrain config set ${key} ${configSwitch(key)?.spelling?.join('|') ?? 'true|false'}.`, {
      why: 'An on/off setting takes true, on, yes or 1 for on and false, off, no or 0 for off.',
      fix: { argv: ['gbrain', 'config', 'get', key], consent: [], actor: 'agent', why: 'Shows the stored value; nothing was changed.', requires_exclusive: false },
    }), 'config');
  process.exit(EXITS_1.test(key) ? 1 : exit);
}

/** The line `config set` adds after turning on something that costs money; null otherwise. */
export function paidSwitchLine(key: string, value: string): string | null {
  const stored = switchValueToStore(key, value);
  return stored && 'value' in stored && stored.costs ? `This costs money: ${stored.costs}. To turn it off: gbrain config set ${key} false` : null;
}
