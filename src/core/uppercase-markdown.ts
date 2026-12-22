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
  /** The files Git tracks whose Markdown extension has a capital letter, relative to the folder asked about. */
  files: readonly string[];
  /** Whether the note once at that relative path is still there under such an extension, tracked or only on disk. */
  holds(path: string): boolean;
}

/** Reads the index and what is staged as deleted from HEAD. A Git failure throws: sync must not delete on a guess. */
export function readUppercaseMarkdown(root: string): UppercaseMarkdown {
  const git = (args: string[]) => execFileSync('git', buildGitInvocation(root, args, ['core.fsmonitor=false']), {
    env: gitChildEnv({ GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' }), encoding: 'utf-8', maxBuffer: 256 * 1024 ** 2, stdio: ['ignore', 'pipe', 'pipe'] });
  const listed = [...git(['ls-files', '-z', '--', ...PATHSPECS]).split('\0'),
    ...git(['diff', '--cached', '--name-only', '--no-renames', '--relative', '--diff-filter=D', '-z', '--', ...PATHSPECS]).split('\0')];
  const files = [...new Set(listed.filter(hasUppercaseMarkdownExtension))].sort();
  const tracked = new Set(files.map(name));
  const onDisk = new Map<string, string[] | null>();
  return { files, holds: path => /\.mdx?$/.test(path) && (tracked.has(name(path)) || besideOnDisk(join(root, path), onDisk)) };
}

/** `holds`, reading Git only when first asked. */
export function lazyUppercaseHolds(root: string): (path: string) => boolean {
  let read: UppercaseMarkdown | undefined;
  return path => (read ??= readUppercaseMarkdown(root)).holds(path);
}

/** `holds` for one path under an import root, which may be a plain folder. Any other Git failure counts as yes. */
export function stillThereUppercase(root: string, path: string): boolean {
  if (besideOnDisk(join(root, path))) return true;
  try { return readUppercaseMarkdown(root).holds(path); } catch (error) {
    const { code, stderr } = error as NodeJS.ErrnoException & { stderr?: unknown };
    return code !== 'ENOENT' && !/not a git repository/i.test(String(stderr ?? ''));
  }
}

const name = (path: string) => slugifyPath(path) || path.replace(/\.mdx?$/i, '');

/** Whether the note once at the absolute path `file` is on disk under such an extension. A folder that cannot be read counts as yes. */
function besideOnDisk(file: string, seen = new Map<string, string[] | null>()): boolean {
  const dir = dirname(file);
  let beside = seen.get(dir);
  if (beside === undefined) {
    try { beside = readdirSync(dir).filter(hasUppercaseMarkdownExtension); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      beside = code === 'ENOENT' || code === 'ENOTDIR' ? [] : null;
    }
    seen.set(dir, beside);
  }
  return beside === null || beside.some(other => name(other) === name(basename(file)));
}
