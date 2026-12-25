/**
 * The announced end of GBrain's own dollar limits. Until then every limit works as before; each use of one says when it
 * ends and what replaces it (docs/STABILITY.md asks for that warning). The records are deprecations.d/spend_limit_*.md.
 */
import { MOVED_CAPS, SPEND_LIMITS_END, STAY } from './move-caps.ts';
import { readSpendHook, SPEND_HOOK_KEY } from './setting.ts';

const FLAGS = ['--max-usd', '--max-cost', '--max-cost-usd'];
const INSTEAD = `Set a program of your own that GBrain asks before every paid model call: gbrain config set ${SPEND_HOOK_KEY} '["/full/path/my-hook"]' (an example is in examples/spend-limits)`;

/** The line after `gbrain config set <dollar limit> <amount>`. A 0 gets none: it turns a step off and keeps doing that. */
export function settingEndsLine(key: string, value: string): string | null {
  if (!(key in MOVED_CAPS || STAY.includes(key)) || Number(value) === 0) return null;
  return `${key} works until a release on or after ${SPEND_LIMITS_END} removes GBrain's own spending limits. ${readSpendHook() ? `After that only your program (${SPEND_HOOK_KEY}) limits spending.` : `${INSTEAD}.`}`;
}

/** The notice for a command typed with a dollar limit while no program is set, or null. */
export function flagEndsNotice(argv: readonly string[]): string | null {
  const typed = argv.map(arg => arg.split('=')[0]!).find(arg => FLAGS.includes(arg));
  if (!typed || readSpendHook()) return null;
  return `${typed} limits this run as before. From a release on or after ${SPEND_LIMITS_END} on, GBrain only passes the amount to your own program and refuses ${typed} when there is none. To set one, follow examples/spend-limits/README.md (the ${SPEND_HOOK_KEY} setting).`;
}
