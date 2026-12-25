/**
 * The "shown, not blocking" result of a `bun run verify` check.
 *
 * A check that found only problems we can undo still exits 1, so a local run,
 * the guard self-test and every other caller see a failure, and prints one last
 * line: `GBRAIN_CHECK_SHOWN: <fix>`. scripts/run-verify-parallel.sh lists such
 * a check with its fix and goes on, but only for checks named in its
 * SHOWN_CHECKS. A crash, a timeout or an input the check could not read never
 * reaches that line, so it still stops the run. Print it on a finding exit
 * only, as the last output before exiting, and never when part of the input
 * could not be read, whatever else was found. Bash checks echo the same line.
 *
 * Docs: docs/ci-guards.md#shown-checks
 */
export const SHOWN_MARKER = 'GBRAIN_CHECK_SHOWN:';

export function shownLine(fix: string): string {
  return `${SHOWN_MARKER} ${fix}`;
}

/** `argv` with stderr folded into stdout, so the last line written is the last line read. */
export function mergedArgv(argv: string[]): string[] {
  return ['sh', '-c', 'exec "$@" 2>&1', 'sh', ...argv];
}

/**
 * The fix a finished check asks for when its result is only shown, else null.
 * `output` is stdout and stderr in the order written. Same rule as shown_fix in
 * scripts/run-verify-parallel.sh.
 */
export function shownFix(exitCode: number | null, output: string): string | null {
  if (exitCode !== 1 || output.includes('\0')) return null;
  const last = output
    .replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n')
    .map((line) => line.replace(/[ \t\v\f\r]+$/, ''))
    .filter((line) => line !== '' && !/^error: script "[^"]+" exited with code 1$/.test(line))
    .at(-1);
  if (!last?.startsWith(`${SHOWN_MARKER} `)) return null;
  const fix = last.slice(SHOWN_MARKER.length + 1);
  return /[!-~]/.test(fix) && !/[\x00-\x1f\x7f]/.test(fix) ? fix : null;
}
