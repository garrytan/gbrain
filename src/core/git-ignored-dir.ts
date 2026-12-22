import { GIT_READ_ENV, gitChildEnv } from './git-env.ts';
import { HARDENED_GIT_ARGS, noLazyFetchEnv } from './hardened-git.ts';
import { execFileSync } from './spawn.ts';

/** Whether an enclosing git work tree ignores `dir` itself (false at a repo root or when only `dir/.gitignore` matches inside `dir`). */
export function gitIgnoresDir(dir: string): boolean {
  const quiet = { ...GIT_READ_ENV, ...noLazyFetchEnv(), GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C' };
  try {
    const out = execFileSync('git', ['-c', 'core.quotepath=false', ...HARDENED_GIT_ARGS, '-C', dir, 'rev-parse', '--show-toplevel', '--show-prefix'], {
      env: gitChildEnv(quiet),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const [toplevel, rawPrefix = ''] = out.split(/\r?\n/);
    const prefix = rawPrefix.replace(/\/+$/, '');
    if (!toplevel || !prefix) return false;
    execFileSync('git', [...HARDENED_GIT_ARGS, '-C', toplevel, 'check-ignore', '-q', '--', prefix], {
      env: gitChildEnv(quiet),
      stdio: 'ignore',
    });
    return true;
  } catch {
    return false;
  }
}
