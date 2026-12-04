/**
 * Reserved config keys (agent policy, L1): `policy.approved.*` (the owner's policy approvals), `policy.enforcement` and
 * `policy.approval.*` (the enforcement mode and one-time action approvals, written only by gbrain policy). `config
 * set|unset` never writes an approval: only `gbrain policy` does, after the owner confirms. Handled before any engine
 * is opened.
 */
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { writeCliError } from '../../cli/cli-error.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import { ACTION_APPROVAL_PREFIX, assertConfigKeyWritable, POLICY_APPROVAL_PREFIX, POLICY_ENFORCEMENT_KEY } from '../../core/policy/authority.ts';

const RESERVED_PREFIXES = [POLICY_APPROVAL_PREFIX, POLICY_ENFORCEMENT_KEY, ACTION_APPROVAL_PREFIX];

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
