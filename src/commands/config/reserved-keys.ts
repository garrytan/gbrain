/**
 * Reserved config keys (agent policy, L1): `policy.approved.*` (the owner's policy approvals), `policy.enforcement` and
 * `policy.approval.*` (the enforcement mode and one-time action approvals, written only by gbrain policy),
 * `policy.saved_rule.*` (the send rules held until the owner releases them, policy/saved-rules.ts), plus
 * `facts.scoped_withdrawn_ids` (engine-maintained index of withdrawn scoped corrections). `config set|unset` never
 * writes reserved keys. While `policy.enforcement` is `enforced`, changing `memory_moment.correction_mode` requires
 * an interactive owner terminal (general local-CLI tenancy/memory owner-proof hardening is tracked separately).
 */
import type { BrainEngine } from '../../core/engine.ts';
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { writeCliError } from '../../cli/cli-error.ts';
import { CORRECTION_MODE_CONFIG_KEY, CORRECTION_MODES } from '../../core/memory-moment/correction-mode.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import {
  ACTION_APPROVAL_PREFIX,
  assertConfigKeyWritable,
  POLICY_APPROVAL_PREFIX,
  POLICY_ENFORCEMENT_KEY,
  terminalAuthorityProblem,
  type TerminalProbe,
} from '../../core/policy/authority.ts';
import { readEnforcement } from '../../core/policy/enforcement.ts';
import { SAVED_RULE_PREFIX } from '../../core/policy/saved-rules.ts';

export const SCOPED_WITHDRAWN_IDS_RESERVED_KEY = 'facts.scoped_withdrawn_ids';
const RESERVED_PREFIXES = [POLICY_APPROVAL_PREFIX, POLICY_ENFORCEMENT_KEY, ACTION_APPROVAL_PREFIX, SAVED_RULE_PREFIX];
/** Kept by the database and by restores; without them a closed source or a folder rule would no longer hold for other connections. */
const CLOSING_KEYS = ['access.restrictions_present', 'purge_replay.'];
const ENFORCED_OWNER_TERMINAL_KEYS = [
  CORRECTION_MODE_CONFIG_KEY,
] as const;

/** A `--pattern` prefix covers a reserved policy prefix when either one is a prefix of the other. */
function patternCoversReserved(prefix: string): boolean {
  return RESERVED_PREFIXES.some(r => r.startsWith(prefix) || prefix.startsWith(r));
}

function fail(error: OperationError, argv: string[]): true {
  setCliExitVerdict(writeCliError(error, 'config', { argv: ['config', ...argv] }));
  return true;
}

function enforcedTerminalError(args: string[], problem: { reason: 'agent_marker'; marker: string } | { reason: 'no_terminal' }): OperationError {
  const argv = ['gbrain', 'config', ...args];
  const command = argv.join(' ');
  const cause = problem.reason === 'agent_marker'
    ? `this process carries the agent marker ${problem.marker}, so it may be the agent itself`
    : 'no interactive terminal is attached to confirm owner authority';
  return opError(
    'policy_confirm_required',
    `The configuration was not changed while policy.enforcement is enforced: ${cause}.`,
    `Ask the owner to run ${command} in their own interactive terminal, outside the agent session. Do not retry it here.`,
    {
      fix: {
        argv,
        consent: [],
        actor: 'user',
        requires_exclusive: false,
        why: `Changing ${CORRECTION_MODE_CONFIG_KEY} while policy.enforcement is enforced requires the owner's own terminal (${cause}).`,
        user_message: `Run this in your own terminal, outside the agent session: ${command}`,
      },
      reason: problem.reason,
      ...(problem.reason === 'agent_marker' ? { detail: `marker: ${problem.marker}` } : {}),
    },
  );
}

/** Returns true when the args named a reserved key and this handled them (refused with the exit verdict set). */
export async function runReservedConfigKey(args: string[]): Promise<boolean> {
  const action = args[0];
  if (action === 'get' && args.slice(1).find(a => !a.startsWith('-'))?.startsWith(SAVED_RULE_PREFIX)) {
    return fail(opError('policy_approval_reserved', `${SAVED_RULE_PREFIX}* holds the owner's saved send rules, so gbrain config does not print it.`,
      'The owner lists them with gbrain policy release in their own terminal.'), args);
  }
  if (action !== 'set' && action !== 'unset') return false;
  const patternAt = action === 'unset' ? args.indexOf('--pattern') : -1;
  const named = patternAt >= 0 ? args[patternAt + 1] : args.slice(1).find(a => !a.startsWith('-'));
  // Without --force, config set refuses them as unknown keys.
  if (named && (action === 'unset' || args.includes('--force')) && CLOSING_KEYS.some(k => named.startsWith(k) || patternAt >= 0 && k.startsWith(named))) {
    return fail(opError('policy_approval_reserved', `${named} is kept by gbrain itself: it says which folders and sources other connections may not read. Nothing was changed.`,
      'Change folder rules with gbrain access. To open a source that is closed after a restore, its owner runs gbrain beliefs open in their own terminal.'), args);
  }
  if (patternAt >= 0) {
    const prefix = args[patternAt + 1];
    if (prefix === undefined || !patternCoversReserved(prefix)) return false;
    return fail(opError('policy_approval_reserved', `The pattern "${prefix}" covers reserved policy keys (${RESERVED_PREFIXES.join(', ')}), so nothing was deleted.`,
      'Use a narrower pattern; policy approvals change only through gbrain policy, run by the owner.'), args);
  }
  const key = args.slice(1).find(a => !a.startsWith('-'));
  if (!key) return false;
  if (key === SCOPED_WITHDRAWN_IDS_RESERVED_KEY) {
    return fail(
      opError(
        'policy_approval_reserved',
        `${SCOPED_WITHDRAWN_IDS_RESERVED_KEY} is maintained internally by scoped-correction withdrawals, so nothing was changed.`,
        'Use gbrain rules retire in your own terminal to withdraw a scoped correction; plain config writers cannot edit this key.',
      ),
      args,
    );
  }
  if (!RESERVED_PREFIXES.some(r => key.startsWith(r))) return false;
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
 * requires an interactive owner terminal (no agent marker) before changing memory_moment.correction_mode.
 */
export async function enforcePolicyProtectedConfigKeys(
  engine: BrainEngine,
  args: string[],
  probe?: TerminalProbe,
): Promise<boolean> {
  const action = args[0];
  if (action !== 'set' && action !== 'unset') return false;
  const patternAt = action === 'unset' ? args.indexOf('--pattern') : -1;
  const rest = args.slice(1);
  const keyIdx = patternAt >= 0 ? -1 : rest.findIndex((a) => !a.startsWith('-'));
  const key = keyIdx >= 0 ? rest[keyIdx] : undefined;
  const value = action === 'set' && keyIdx >= 0
    ? (rest.slice(keyIdx + 1).find((a) => !a.startsWith('-')) ?? rest[keyIdx + 1])
    : undefined;

  if (action === 'set' && key === CORRECTION_MODE_CONFIG_KEY && value !== undefined) {
    const normalized = value.trim().toLowerCase();
    if (!(CORRECTION_MODES as readonly string[]).includes(normalized)) {
      return fail(
        opError(
          'invalid_params',
          `Invalid ${CORRECTION_MODE_CONFIG_KEY} value "${value}".`,
          `Use one of: ${CORRECTION_MODES.join(', ')}.`,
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
  return fail(enforcedTerminalError(args, problem), args);
}
