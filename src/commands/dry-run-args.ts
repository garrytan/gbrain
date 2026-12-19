/**
 * Shared CLI dry-run / preview flag and positional-arg parsing for `sources` and `files`.
 *
 * Kept separate from `src/core/cli-read-only.ts` so the flag-registry walker does not
 * transitively pull unrelated command flags into `files` or `sources`, and treats
 * `--dry-run` / `--preview` strictly as bare boolean switches (matching `flag-equals.ts`
 * and `sources-lifecycle-args.ts`).
 */

function argsBeforeSeparator(args: readonly string[]): readonly string[] {
  const end = args.indexOf('--');
  return end >= 0 ? args.slice(0, end) : args;
}

function isDryRunOrPreviewToken(arg: string, normalizedPrimary: string): boolean {
  const low = arg.toLowerCase();
  if (low === normalizedPrimary || low === '--dry-run' || low === '--preview') return true;
  if (!low.startsWith('--')) return false;
  const body = low.slice(2);
  return body === 'dryrun' || body === 'dry_run';
}

/** True when CLI args explicitly request dry-run or preview mode. */
export function hasExplicitDryRunOrPreviewFlag(args: readonly string[], primaryFlag = '--dry-run'): boolean {
  const scoped = argsBeforeSeparator(args);
  const normalizedPrimary = primaryFlag.toLowerCase();
  return scoped.some((arg) => isDryRunOrPreviewToken(arg, normalizedPrimary));
}

/** Return the first positional CLI argument, skipping flags and their declared values. */
export function firstPositionalArg(
  args: readonly string[],
  valuedFlags: ReadonlySet<string> = new Set(),
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return args[i + 1];
    if (!arg.startsWith('-')) return arg;
    if (valuedFlags.has(arg)) i++;
  }
  return undefined;
}
