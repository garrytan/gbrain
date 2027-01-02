/**
 * Keeps saved keys out of Git: a new secret is written only where a `git add` would not pick its file up.
 *
 * `~/.gbrain` can sit inside a checkout that is committed and pushed (a dotfiles repository, or a brain checkout that
 * gbrain itself commits). Every save lays down the same `.gitignore` that `gbrain init` writes. That does not help when
 * the file is already tracked, or when the owner's own `.gitignore` leaves it out, so Git is asked, and the save refuses.
 * Token refreshes and deletes are not checked: refusing those would break a working connection and protect nothing new.
 */
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ensureGitignore } from '../config.ts';
import { GIT_READ_ENV, gitChildEnv } from '../git-env.ts';
import { spawnSync } from '../spawn.ts';
import { CredentialError } from './errors.ts';

function insideCheckout(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
}

/** Whether a commit of the checkout around a gbrain folder holds one of its files with saved keys, encrypted or not. False when Git can't say. */
export function savedKeysInGitHistory(gbrainFolder: string): boolean {
  try {
    const real = realpathSync(gbrainFolder);
    if (!insideCheckout(real)) return false;
    const found = spawnSync('git', ['-C', real, 'rev-list', '--all', '--full-history', '-1', '--', 'credentials.json', 'connectors'], { env: gitChildEnv(GIT_READ_ENV), encoding: 'utf8', timeout: 5_000 });
    return found.status === 0 && String(found.stdout).trim() !== '';
  } catch { return false; } // silent-read-ok: the folder or Git is away, so there is no history to name
}

/** Throws `vault_tracked_by_git` when Git would commit `file`; otherwise lays down the ignore file and returns. */
export function assertSecretFileUncommitted(file: string): void {
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const home = basename(dir) === '.gbrain' ? dir : basename(dirname(dir)) === '.gbrain' ? dirname(dir) : null;
  if (home) ensureGitignore(home);
  const real = realpathSync(dir);
  if (!insideCheckout(real)) return;
  const ignored = spawnSync('git', ['-C', real, 'check-ignore', '-q', '--', basename(file)], { env: gitChildEnv(GIT_READ_ENV), stdio: 'ignore', timeout: 10_000 });
  // 0: ignored and not tracked. 1: `git add` takes it, or Git already tracks it. Otherwise Git could not say (a checkout
  // owned by another user, a damaged index, a timeout), and another user's Git still might, so refuse. No Git at all is fine.
  if (ignored.status === 0 || (ignored.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return;
  throw new CredentialError('vault_tracked_by_git', ` (${join(real, basename(file))}${ignored.status === 1 ? '' : `; \`git check-ignore\` could not answer, exit ${ignored.status ?? 'timeout'}`})`);
}
