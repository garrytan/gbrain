/**
 * Shared CLI dry-run / preview flag and positional-arg parsing for `sources` and `files`.
 *
 * Kept separate from `src/core/cli-read-only.ts` so the flag-registry walker does not
 * transitively pull unrelated command flags into `files` or `sources`, and reads exact
 * tokens (the CLI `flag-equals` gate handles `=` forms before dispatch).
 */

function argsBeforeSeparator(args: readonly string[]): readonly string[] {
  const end = args.indexOf('--');
  return end >= 0 ? args.slice(0, end) : args;
}

function isDryRunOrPreviewToken(arg: string, normalizedPrimary: string): boolean {
  const low = arg.toLowerCase();
  if (low === normalizedPrimary) return true;
  if (!low.startsWith('--')) return false;
  const name = low.slice(2);
  return name === 'dry-run' || name === 'dry_run' || name === 'preview';
}

/** True when CLI args explicitly request dry-run or preview mode. */
export function hasExplicitDryRunOrPreviewFlag(args: readonly string[], primaryFlag = '--dry-run'): boolean {
  const scoped = argsBeforeSeparator(args);
  const normalizedPrimary = primaryFlag.toLowerCase();
  for (let i = 0; i < scoped.length; i++) {
    const arg = scoped[i]!;
    if (!isDryRunOrPreviewToken(arg, normalizedPrimary)) continue;
    if (scoped[i + 1]?.toLowerCase() !== 'false') return true;
  }
  return false;
}

/** Return the first positional CLI argument, skipping flags and their values. */
export function firstPositionalArg(
  args: readonly string[],
  valuedFlags: ReadonlySet<string> = new Set(),
): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return args[i + 1];
    if (!arg.startsWith('-')) return arg;
    if (valuedFlags.has(arg)) {
      i++;
      continue;
    }
    if (isDryRunOrPreviewToken(arg, '--dry-run')) {
      const next = args[i + 1]?.toLowerCase();
      if (next === 'true' || next === 'false' || next === '0' || next === '1') {
        i++;
      }
    }
  }
  return undefined;
}
