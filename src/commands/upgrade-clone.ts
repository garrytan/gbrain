/**
 * upgrade-clone.ts — the install step of `gbrain upgrade` on a source clone (`git clone` + `bun link`), #13327.
 *
 * Git moves the clone first, then `bun install` fetches the release's packages. The clone reports the new version as soon
 * as Git has moved it, so after a failed `bun install` the version proves nothing: the new source would run on the old
 * packages. That is a failed upgrade, recorded with the command that finishes it, and the next `gbrain upgrade` finishes
 * it instead of saying there is nothing to do.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync, spawnSync } from '../core/spawn.ts';
import { cliChildStdio, setCliExitVerdict } from '../core/cli-force-exit.ts';
import { shellQuote } from '../core/shell-quote.ts';

const INSTALL_TIMEOUT_MS = 300_000;

/** The command that finishes an upgrade whose packages are missing. */
export const cloneRecovery = (repoRoot: string): string => `cd ${shellQuote(repoRoot)} && bun install && gbrain post-upgrade`;

/** The clone's own dependencies that are not installed at the version its bun.lock pins (offline; a dependency the lock does not pin by version is not judged). */
export function outdatedClonePackages(repoRoot: string): string[] {
  try {
    const { dependencies = {} } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    const lock = readFileSync(join(repoRoot, 'bun.lock'), 'utf8').split('\n').map(l => l.trim());
    return Object.keys(dependencies).filter(name => {
      const head = `"${name}": ["${name}@`;
      const pinned = lock.find(l => l.startsWith(head))?.slice(head.length).split('"')[0];
      if (!pinned || !/^\d/.test(pinned)) return false;
      const manifest = join(repoRoot, 'node_modules', name, 'package.json');
      return !existsSync(manifest) || (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version !== pinned;
    });
  } catch { return []; } // silent-read-ok: no readable lock or manifest means nothing is known to be missing
}

export interface CloneUpgrade {
  repoRoot: string;
  /** How Git moves the clone: `merge --ff-only <sha>` or `pull --ff-only`. */
  move: string[];
  env: NodeJS.ProcessEnv;
  /** What to try by hand when Git could not move the clone. */
  byHand: string;
  /** Record a clone that moved without its packages (upgrade-errors.jsonl, which doctor reads). */
  record: (failure: { version: string; error: string; recover: string }) => void;
}

/** Move the clone, then install its packages. False, with the cause and the next step printed, when either did not finish. */
export function upgradeClone(o: CloneUpgrade): boolean {
  try { execFileSync('git', ['-C', o.repoRoot, ...o.move], { stdio: cliChildStdio(), timeout: 120_000 }); }
  catch {
    console.error(`Upgrading the clone at ${o.repoRoot} failed. Try manually: ${o.byHand}`);
    setCliExitVerdict(1);
    return false;
  }
  return installClonePackages(o);
}

function installClonePackages({ repoRoot, env, record }: Pick<CloneUpgrade, 'repoRoot' | 'env' | 'record'>): boolean {
  try { execFileSync('bun', ['install'], { cwd: repoRoot, env, stdio: cliChildStdio(), timeout: INSTALL_TIMEOUT_MS }); return true; }
  catch (e) {
    const recover = cloneRecovery(repoRoot);
    let version = 'unknown';
    try { version = (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { version?: string }).version ?? version; } catch { /* named as unknown */ }
    console.error(`The clone at ${repoRoot} is now at gbrain ${version}, but its packages were not installed (bun install failed), so the upgrade is not finished. Finish it with: ${recover}`);
    record({ version, error: `bun install failed after the clone moved: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`, recover });
    setCliExitVerdict(1);
    return false;
  }
}

/** `gbrain upgrade` on a clone already at the wanted release whose packages an earlier upgrade did not install: install them and run post-upgrade. True when it did something. */
export function finishCloneUpgrade(repoRoot: string, gbrain: string[], ctx: Pick<CloneUpgrade, 'env' | 'record'>): boolean {
  const missing = outdatedClonePackages(repoRoot);
  if (!missing.length) return false;
  console.log(`An earlier upgrade did not install this release's packages (${missing.slice(0, 5).join(', ')}${missing.length > 5 ? ` and ${missing.length - 5} more` : ''}). Installing them now.`);
  if (!installClonePackages({ repoRoot, ...ctx })) return true;
  const post = spawnSync(gbrain[0]!, [...gbrain.slice(1), 'post-upgrade'], { env: ctx.env, stdio: cliChildStdio(), timeout: 1_800_000 });
  if (post.status !== 0) setCliExitVerdict(post.status ?? 1);
  else console.log('Restart gbrain\'s running processes onto it with: gbrain upgrade --restart-only');
  return true;
}
