/**
 * `--dry-run` for the `sources` and `files` subcommands that delete or rewrite something. The CLI opens a dry run (and
 * `--preview`) on a read-only engine, which stops database writes and nothing else. A subcommand that changes files,
 * or that should print a preview instead of failing on the engine, asks here.
 */
import type { BrainEngine } from '../core/engine.ts';
import { isReadOnlyEngine } from '../core/read-only-state.ts';

export const dryRunRequested = (engine: BrainEngine, args: readonly string[]): boolean => isReadOnlyEngine(engine) || args.includes('--dry-run');

export const withoutDryRunFlag = (args: readonly string[]): string[] => args.filter(a => a.split('=')[0] !== '--dry-run');

/** On a dry run, prints what the command would do and returns true: the caller returns. Otherwise returns false and prints nothing. */
export function dryRunPreview(engine: BrainEngine, args: readonly string[], ...lines: string[]): boolean {
  if (!dryRunRequested(engine, args)) return false;
  for (const line of lines) console.log(line);
  console.log('(dry-run; no side effects)');
  return true;
}
