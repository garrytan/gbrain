import { GIT_READ_ENV, gitChildEnv } from './git-env.ts';
import { HARDENED_GIT_ARGS, noLazyFetchEnv } from './hardened-git.ts';
import { execFileSync } from './spawn.ts';

/** The environment of import's own listing: the operator's Git settings apply, a global ignore file included. */
const operatorGitEnv = () => gitChildEnv({ ...GIT_READ_ENV, ...noLazyFetchEnv(), GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C' });

/** Whether Git, asked in `root` with the operator's settings, ignores `path` (false when it cannot say). Works for a `path` that cannot be opened. */
export function operatorIgnores(root: string, path: string): boolean {
  try {
    execFileSync('git', [...HARDENED_GIT_ARGS, '-C', root, 'check-ignore', '-q', '--', path], { env: operatorGitEnv(), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Whether an enclosing git work tree ignores `dir` itself (false at a repo root or when only `dir/.gitignore` matches inside `dir`). */
export function gitIgnoresDir(dir: string): boolean {
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', dir, 'rev-parse', '--show-toplevel', '--show-prefix'], {
      env: operatorGitEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [toplevel, rawPrefix = ''] = out.split(/\r?\n/);
    const prefix = rawPrefix.replace(/\/+$/, '');
    if (!toplevel || !prefix) return false;
    return operatorIgnores(toplevel, prefix);
  } catch {
    return false;
  }
}
