/** `--account <name>` of the connectors commands: which of several sign-ins of one service. */
import { signInAccount } from '../../core/connectors/credentials.ts';
import { usageError } from '../../cli/cli-error.ts';
import { flagValueError } from '../../cli/flag-values.ts';

export function accountFlagValue(raw: string | undefined): string {
  const accepts = 'the name of a saved sign-in: letters, digits and . _ @ + - only, at most 128';
  if (raw === undefined || raw.trim() === '' || raw.startsWith('-')) throw flagValueError('--account', undefined, accepts, 'work');
  try { return signInAccount(raw); } catch { throw flagValueError('--account', raw, accepts, 'work'); }
}

/** Two names would save, sync or remove one of them and never say a word about the other. */
export const accountGivenTwice = () => usageError('--account was given twice; one command works on one sign-in.', 'Run the command once per sign-in, each with one --account <name>.');

/** The arguments without `--account <name>`, and that name. */
export function takeAccountFlag(args: string[]): { rest: string[]; account?: string } {
  const at = args.indexOf('--account');
  if (at !== args.lastIndexOf('--account')) throw accountGivenTwice();
  return at === -1 ? { rest: args } : { rest: [...args.slice(0, at), ...args.slice(at + 2)], account: accountFlagValue(args[at + 1]) };
}
