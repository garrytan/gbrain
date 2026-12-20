/**
 * Reserved config keys (agent policy, L1): `policy.approved.*` (the owner's policy approvals), `policy.enforcement` and
 * `policy.approval.*` (the enforcement mode and one-time action approvals, written only by gbrain policy). `config
 * set|unset` never writes an approval: only `gbrain policy` does, after the owner confirms. Handled before any engine
 * is opened.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { writeCliError } from '../../cli/cli-error.ts';
import { CORRECTION_MODE_CONFIG_KEY, CORRECTION_MODES } from '../../core/memory-moment/correction-mode.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import {
  ACTION_APPROVAL_PREFIX,
  assertConfigKeyWritable,
  confirmRequiredError,
  POLICY_APPROVAL_PREFIX,
  POLICY_ENFORCEMENT_KEY,
  terminalAuthorityProblem,
  type TerminalProbe,
} from '../../core/policy/authority.ts';
import { readEnforcement } from '../../core/policy/enforcement.ts';

const SCOPED_WITHDRAWN_IDS_KEY = 'facts.scoped_withdrawn_ids';
const RESERVED_PREFIXES = [POLICY_APPROVAL_PREFIX, POLICY_ENFORCEMENT_KEY, ACTION_APPROVAL_PREFIX, SCOPED_WITHDRAWN_IDS_KEY];
const ENFORCED_OWNER_TERMINAL_KEYS = [CORRECTION_MODE_CONFIG_KEY, 'brain.audience'] as const;

/** A `--pattern` prefix covers a reserved key when either one is a prefix of the other. */
function patternCoversReserved(prefix: string): boolean {
  return RESERVED_PREFIXES.some(r => r.startsWith(prefix) || prefix.startsWith(r));
}

function fail(error: OperationError, argv: string[]): true {
  setCliExitVerdict(writeCliError(error, 'config', { argv: ['config', ...argv] }));
  return true;
}

/** Returns true when the args named a reserved key and this handled them (refused with the exit verdict set). */
export async function runReservedConfigKey(args: string[]): Promise<boolean> {
  const action = args[0];
  if (action !== 'set' && action !== 'unset') return false;
  const patternAt = action === 'unset' ? args.indexOf('--pattern') : -1;
  if (patternAt >= 0) {
    const prefix = args[patternAt + 1];
    if (prefix === undefined || !patternCoversReserved(prefix)) return false;
    return fail(opError('policy_approval_reserved', `The pattern "${prefix}" covers reserved policy keys (${RESERVED_PREFIXES.join(', ')}), so nothing was deleted.`,
      'Use a narrower pattern; policy approvals change only through gbrain policy, run by the owner.'), args);
  }
  const key = args.filter(a => a !== '--raw')[1];
  if (!key || !RESERVED_PREFIXES.some(r => key.startsWith(r))) return false;
  try {
    assertConfigKeyWritable(key);
    return true;
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return fail(error, args);
  }
}

/**
 * Validates memory_moment.correction_mode values and, while policy.enforcement is 'enforced',
 * requires an interactive owner terminal (no agent marker) before changing memory_moment.correction_mode
 * or brain.audience so a governed agent shell cannot disarm draft_only send narrowing.
 */
export async function enforcePolicyProtectedConfigKeys(
  engine: BrainEngine,
  args: string[],
  probe?: TerminalProbe,
): Promise<boolean> {
  const action = args[0];
  if (action !== 'set' && action !== 'unset') return false;
  const patternAt = action === 'unset' ? args.indexOf('--pattern') : -1;
  const positionals = args.filter((a) => a !== '--raw');
  const key = patternAt >= 0 ? undefined : positionals[1];
  const value = action === 'set' ? positionals[2] : undefined;

  if (action === 'set' && key === CORRECTION_MODE_CONFIG_KEY && value !== undefined) {
    const normalized = value.trim().toLowerCase();
    if (!(CORRECTION_MODES as readonly string[]).includes(normalized)) {
      return fail(
        opError(
          'invalid_params',
          'Invalid ' + CORRECTION_MODE_CONFIG_KEY + ' value "' + value + '".',
          'Use one of: ' + CORRECTION_MODES.join(', ') + '.',
        ),
        args,
      );
    }
  }

  const coversProtected = patternAt >= 0
    ? (() => {
        const prefix = args[patternAt + 1];
        return Boolean(prefix && ENFORCED_OWNER_TERMINAL_KEYS.some((k) => k.startsWith(prefix) || prefix.startsWith(k)));
      })()
    : Boolean(key && (ENFORCED_OWNER_TERMINAL_KEYS as readonly string[]).includes(key));

  if (!coversProtected) return false;
  const enforcement = await readEnforcement(engine);
  if (enforcement.mode !== 'enforced') return false;
  const problem = terminalAuthorityProblem(probe);
  if (!problem) return false;
  return fail(
    confirmRequiredError(
      ['gbrain', 'config', ...args],
      problem,
      'Changing correction_mode or brain.audience while policy.enforcement is enforced requires the owner in their own terminal.',
    ),
    args,
  );
}
