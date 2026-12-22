/**
 * Keeps saved keys out of Git: a new secret is written only where a `git add` would not pick its file up.
 *
 * `~/.gbrain` can sit inside a checkout that is committed and pushed (a dotfiles repository, or a brain checkout that
 * gbrain itself commits). Every save lays down the same `.gitignore` that `gbrain init` writes. That does not help when
 * the file is already tracked, or when the owner's own `.gitignore` leaves it out, so Git is asked, and the save refuses.
 * Token refreshes and deletes are not checked: refusing those would break a working connection and protect nothing new.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { ensureGitignore } from '../config.ts';
import { GIT_READ_ENV, gitChildEnv } from '../git-env.ts';
import { CredentialError } from './errors.ts';

function insideCheckout(dir: string): boolean {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return true;
    if (dirname(at) === at) return false;
  }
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
  // 0: ignored and not tracked. 1: `git add` takes it, or Git already tracks it. Anything else: Git is missing or this is no usable checkout, so nothing can commit it either.
  if (ignored.status === 1) throw new CredentialError('vault_tracked_by_git', ` (${join(real, basename(file))})`);
}
