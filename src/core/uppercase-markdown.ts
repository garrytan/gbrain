/**
 * #13036: sync imports `.md` and `.mdx`, never `.MD` or another spelling with a capital letter. Renaming `plan.md` to
 * `plan.MD` therefore looked like a deletion, and the page went with it. Sync asks here before it deletes a page whose
 * file is gone, and names the files it skips.
 */
import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { execFileSync } from './spawn.ts';
import { gitChildEnv } from './git-env.ts';
import { buildGitInvocation } from './sync-git.ts';
import { hasUppercaseMarkdownExtension, slugifyPath } from './sync.ts';

const PATHSPECS = ['*.M[dD]', '*.mD', '*.M[dD][xX]', '*.mD[xX]', '*.mdX'];

export interface UppercaseMarkdown {
  /** The files Git tracks whose Markdown extension has a capital letter, Git-root relative. */
  files: readonly string[];
  /** Whether the note once at `gitPath` is still there under such an extension, tracked or only on disk. */
  holds(gitPath: string): boolean;
}

/** Reads the index and what is staged as deleted from HEAD. A Git failure throws: sync must not delete on a guess. */
export function readUppercaseMarkdown(gitRoot: string): UppercaseMarkdown {
  const git = (args: string[]) => execFileSync('git', buildGitInvocation(gitRoot, args, ['core.fsmonitor=false']), {
    env: gitChildEnv({ GIT_OPTIONAL_LOCKS: '0' }), encoding: 'utf-8', maxBuffer: 256 * 1024 ** 2, stdio: ['ignore', 'pipe', 'pipe'] });
  const listed = [...git(['ls-files', '-z', '--', ...PATHSPECS]).split('\0'),
    ...git(['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=D', '-z', 'HEAD', '--', ...PATHSPECS]).split('\0')];
  const files = [...new Set(listed.filter(hasUppercaseMarkdownExtension))].sort();
  const name = (path: string) => slugifyPath(path) || path.replace(/\.mdx?$/i, '');
  const tracked = new Set(files.map(name));
  const onDisk = new Map<string, string[] | null>();
  const siblings = (dir: string): string[] | null => {
    let found = onDisk.get(dir);
    if (found === undefined) {
      try { found = readdirSync(join(gitRoot, dir)).filter(hasUppercaseMarkdownExtension); } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        found = code === 'ENOENT' || code === 'ENOTDIR' ? [] : null;
      }
      onDisk.set(dir, found);
    }
    return found;
  };
  return { files, holds: gitPath => {
    if (!/\.mdx?$/.test(gitPath)) return false;
    if (tracked.has(name(gitPath))) return true;
    const dir = dirname(gitPath), beside = siblings(dir);
    return beside === null || beside.some(file => name(file) === name(basename(gitPath)));
  } };
}
