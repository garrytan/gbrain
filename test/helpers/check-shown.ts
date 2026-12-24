/**
 * Runs a scripts/ check the way `bun run verify` reads it (scripts/lib/check-shown.ts).
 */
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { mergedArgv, shownFix } from '../../scripts/lib/check-shown.ts';

const REPO = resolve(import.meta.dir, '../..');

export interface CheckRun { status: number | null; output: string; fix: string | null }

export function runCheck(argv: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): CheckRun {
  const [cmd, ...args] = mergedArgv(argv);
  const r = spawnSync(cmd!, args, { cwd: opts.cwd ?? REPO, encoding: 'utf8', env: { ...process.env, ...opts.env }, maxBuffer: 64 * 1024 * 1024 });
  return { status: r.status, output: r.stdout, fix: shownFix(r.status, r.stdout) };
}

/**
 * For a check verify shows without blocking, run over this repository: clean and
 * shown both pass, so the suite does not stop what verify lets through. A crash
 * or an unreadable input still fails.
 */
export function expectCleanOrShown(argv: string[]): void {
  const r = runCheck(argv);
  if (r.status === 0) return;
  if (r.fix === null) throw new Error(`${argv.join(' ')} could not check this repository (exit ${r.status}):\n${r.output}`);
  console.warn(`${argv.join(' ')}: shown, not blocking. Fix: ${r.fix}`);
}
