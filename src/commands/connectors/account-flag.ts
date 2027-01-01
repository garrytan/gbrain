/** `--account <name>` of the connectors commands: which of several sign-ins of one service. */
import { signInAccount } from '../../core/connectors/credentials.ts';
import { flagValueError } from '../../cli/flag-values.ts';

export function accountFlagValue(raw: string | undefined): string {
  const accepts = 'the name of a saved sign-in: letters, digits and . _ @ + - only, at most 128';
  if (raw === undefined || raw.trim() === '' || raw.startsWith('-')) throw flagValueError('--account', undefined, accepts, 'work');
  try { return signInAccount(raw); } catch { throw flagValueError('--account', raw, accepts, 'work'); }
}

/** The arguments without `--account <name>`, and that name. */
export function takeAccountFlag(args: string[]): { rest: string[]; account?: string } {
  const at = args.indexOf('--account');
  return at === -1 ? { rest: args } : { rest: [...args.slice(0, at), ...args.slice(at + 2)], account: accountFlagValue(args[at + 1]) };
}
