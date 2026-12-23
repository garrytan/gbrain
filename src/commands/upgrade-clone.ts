/**
 * upgrade-clone.ts — the install step of `gbrain upgrade` on a source clone (`git clone` + `bun link`), #13327.
 *
 * Git moves the clone first, then `bun install` fetches the release's packages. The clone reports the new version as soon
 * as Git has moved it, so neither that version nor what is in node_modules proves the upgrade finished. A record does: it
 * is written before Git moves the clone and removed only when the upgrade got through its migrations (or --swap-only
 * deferred them). While it is there, the next `gbrain upgrade` takes the whole way again from the version the first one
 * started at, with its own options, also when the channel has nothing newer; a refused or invalid channel still stops it.
 */
import { readFileSync, realpathSync, rmSync } from 'node:fs';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { cliChildStdio, setCliExitVerdict } from '../core/cli-force-exit.ts';
import { gbrainPath } from '../core/config.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { execFileSync } from '../core/spawn.ts';

const INSTALL_TIMEOUT_MS = 300_000;
const recordPath = (): string => gbrainPath('clone-upgrade.json');

/** The command that finishes an upgrade whose packages are missing; the new release may not start before `bun install`. */
export const cloneRecovery = (repoRoot: string): string => `cd ${shellQuote(repoRoot)} && bun install && gbrain upgrade`;

export interface UnfinishedCloneUpgrade { repo_root: string; from_version: string; from_sha: string }

/** `bun link` reaches the clone through a symlink. */
const real = (dir: string): string => { try { return realpathSync(dir); } catch { return dir; } };

const firstLine = (e: unknown): string => String(e instanceof Error ? e.message : e).split('\n')[0]!;

function headOf(repoRoot: string): string | null {
  try { return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 }).trim(); }
  catch { return null; } // silent-read-ok: no HEAD to compare; the caller keeps the record or writes none
}

/** The upgrade of this clone that did not finish, or null: none was started, Git never moved the clone, or it is back where it was. */
export function unfinishedCloneUpgrade(repoRoot: string): UnfinishedCloneUpgrade | null {
  let r: UnfinishedCloneUpgrade;
  try { r = JSON.parse(readFileSync(recordPath(), 'utf8')) as UnfinishedCloneUpgrade; } catch { return null; } // silent-read-ok: no record, no unfinished upgrade
  return r.repo_root === real(repoRoot) && typeof r.from_version === 'string' && r.from_sha !== headOf(repoRoot) ? r : null;
}

/** The upgrade got to its end. */
export const finishedCloneUpgrade = (): void => rmSync(recordPath(), { force: true });

export interface CloneUpgrade {
  repoRoot: string;
  /** How Git moves the clone: `merge --ff-only <sha>` or `pull --ff-only`. */
  move: string[];
  fromVersion: string;
  env: NodeJS.ProcessEnv;
  /** What to try by hand when Git could not move the clone. */
  byHand: string;
  /** Record a clone that moved without its packages (upgrade-errors.jsonl, which doctor reads). */
  record: (failure: { version: string; error: string; recover: string }) => void;
}

/** Move the clone, then install its packages. False, with the cause and the next step printed, when either did not finish. */
export function upgradeClone(o: CloneUpgrade): boolean {
  const from = headOf(o.repoRoot);
  try {
    if (from && !unfinishedCloneUpgrade(o.repoRoot)) atomicWriteTextFile(recordPath(), `${JSON.stringify({ repo_root: real(o.repoRoot), from_version: o.fromVersion, from_sha: from } satisfies UnfinishedCloneUpgrade)}\n`, { freshMode: 0o600 });
    execFileSync('git', ['-C', o.repoRoot, ...o.move], { stdio: cliChildStdio(), timeout: 120_000 });
  } catch (e) {
    console.error(`Upgrading the clone at ${o.repoRoot} failed (${firstLine(e)}). Try manually: ${o.byHand}`);
    setCliExitVerdict(1);
    return false;
  }
  return installClonePackages(o);
}

export function installClonePackages({ repoRoot, env, record }: Pick<CloneUpgrade, 'repoRoot' | 'env' | 'record'>): boolean {
  try { execFileSync('bun', ['install'], { cwd: repoRoot, env, stdio: cliChildStdio(), timeout: INSTALL_TIMEOUT_MS }); return true; }
  catch (e) {
    const recover = cloneRecovery(repoRoot);
    let version = 'unknown';
    try { version = (JSON.parse(readFileSync(`${repoRoot}/package.json`, 'utf8')) as { version?: string }).version ?? version; } catch { /* named as unknown */ }
    console.error(`The clone at ${repoRoot} is now at gbrain ${version}, but its packages were not installed (bun install failed), so the upgrade is not finished. Finish it with: ${recover}`);
    record({ version, error: `bun install failed after the clone moved: ${firstLine(e)}`, recover });
    setCliExitVerdict(1);
    return false;
  }
}
