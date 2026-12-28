import { closeSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { execFileSync, spawnSync } from '../core/spawn.ts';
import { GIT_READ_ENV, gitChildEnv, literalPathspecs } from '../core/git-env.ts';

export interface LocalExcludeResult {
  excludeFile: string | null;
  excluded: string[];
  skippedAlreadyIgnored: string[];
}

function realpathBestEffort(p: string): string {
  const abs = resolve(p);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    try {
      const real = realpathSync(cur);
      return tail.length ? resolve(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

function isStrictlyInside(parentDir: string, candidatePath: string): boolean {
  const rel = relative(parentDir, candidatePath);
  return Boolean(
    rel
    && rel !== '.'
    && rel !== '..'
    && !rel.startsWith('../')
    && !rel.startsWith('..\\')
    && !isAbsolute(rel),
  );
}

/** Escape Git ignore pattern metacharacters so literal paths (e.g. Next.js `app/[id]/`) match verbatim. */
function escapeGitIgnorePath(relPosix: string): string {
  let escaped = relPosix.replace(/[\\[*?\]]/g, (ch) => `\\${ch}`);
  escaped = escaped.replace(/ +$/g, (spaces) => spaces.replace(/ /g, '\\ '));
  return escaped;
}

function isTrackedInGitIndex(root: string, relPosix: string): boolean {
  const clean = relPosix.replace(/\/+$/, '');
  if (!clean) return false;
  const check = spawnSync(
    'git',
    ['-C', root, '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--', ...literalPathspecs([clean])],
    { encoding: 'utf8', timeout: 5_000, env: gitChildEnv(GIT_READ_ENV) },
  );
  return check.status === 0 && Boolean(check.stdout && check.stdout.length > 0);
}

function isIgnoredByGit(root: string, relPosix: string, isDir: boolean): boolean {
  const clean = relPosix.replace(/\/+$/, '');
  if (!clean) return false;
  const probe = isDir ? `${clean}/` : clean;
  const check = spawnSync(
    'git',
    ['-C', root, '-c', 'core.fsmonitor=false', '-c', 'core.excludesFile=', 'check-ignore', '-v', '-z', '--stdin'],
    { input: `${probe}\0`, encoding: 'utf8', timeout: 5_000, env: gitChildEnv(GIT_READ_ENV) },
  );
  if (check.status !== 0 || !check.stdout) return false;
  const parts = check.stdout.split('\0');
  const pattern = parts[2] ?? '';
  return pattern.length > 0 && !pattern.startsWith('!');
}

function stripTrailingNewlines(raw: string): string {
  return raw.replace(/(?:\r?\n)+$/, '');
}

/**
 * Record local repo-relative paths (such as `.gbrain-source` or `.gbrain/`) in
 * the repository's local Git exclude file resolved via
 * `git rev-parse --git-path info/exclude`, never modifying tracked `.gitignore`.
 *
 * Handles regular repositories, subdirectories, symlinked directories, and linked
 * Git worktrees (`git worktree add`), refuses symlinked `info`/`exclude` targets
 * and opens `info/exclude` with `O_NOFOLLOW` inside the repository's Git common
 * directory, preserves backward compatibility when tracked `.gitignore` already
 * ignores an entry, and fails soft outside Git repositories or on read-only `.git`
 * directories.
 */
export function ensureLocalGitExclude(dir: string, targetPaths: readonly string[]): LocalExcludeResult {
  const empty: LocalExcludeResult = { excludeFile: null, excluded: [], skippedAlreadyIgnored: [] };
  if (targetPaths.length === 0) return empty;

  let root: string;
  let excludeRaw: string;
  let infoDirRaw: string;
  try {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) return empty;
    const realDir = realpathBestEffort(dir);
    const rootRaw = stripTrailingNewlines(execFileSync('git', ['-C', realDir, '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv(GIT_READ_ENV),
    }).toString('utf8'));
    if (!rootRaw) return empty;
    root = realpathBestEffort(rootRaw);
    excludeRaw = stripTrailingNewlines(execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', 'rev-parse', '--git-path', 'info/exclude'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv(GIT_READ_ENV),
    }).toString('utf8'));
    infoDirRaw = stripTrailingNewlines(execFileSync('git', ['-C', root, '-c', 'core.fsmonitor=false', 'rev-parse', '--git-path', 'info'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv(GIT_READ_ENV),
    }).toString('utf8'));
    if (!excludeRaw || !infoDirRaw) return empty;
  } catch {
    return empty;
  }

  const lexicalInfoDir = resolve(root, infoDirRaw);
  const lexicalExclude = resolve(root, excludeRaw);
  const canonicalCommonDir = realpathBestEffort(dirname(lexicalInfoDir));
  const canonicalInfoDir = realpathBestEffort(lexicalInfoDir);
  if (!isStrictlyInside(canonicalCommonDir, canonicalInfoDir)) return empty;
  if (dirname(lexicalExclude) !== lexicalInfoDir || basename(lexicalExclude) !== 'exclude') return empty;

  try {
    const infoLst = lstatSync(lexicalInfoDir);
    if (infoLst.isSymbolicLink() || !infoLst.isDirectory()) return empty;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return empty;
  }

  const excludeFile = resolve(canonicalInfoDir, 'exclude');
  try {
    const excludeLst = lstatSync(excludeFile);
    if (excludeLst.isSymbolicLink() || !excludeLst.isFile()) return empty;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return empty;
  }

  let body = '';
  try {
    if (existsSync(excludeFile)) body = readFileSync(excludeFile, 'utf8');
  } catch {
    return empty;
  }

  const existingLines = body.split(/\r?\n/);
  const hasActiveExcludeLine = (entry: string): boolean => {
    const bare = entry.slice(1);
    const allowBare = !bare.startsWith('#') && !bare.startsWith('!');
    let lastMatch = -1;
    let lastNegation = -1;
    for (let i = 0; i < existingLines.length; i++) {
      const line = existingLines[i]!;
      if (line === entry || (allowBare && line === bare)) lastMatch = i;
      else if (line === `!${entry}` || (allowBare && line === `!${bare}`)) lastNegation = i;
    }
    return lastMatch > lastNegation;
  };
  const seenAdded = new Set<string>();
  const toAppend: string[] = [];
  const skippedAlreadyIgnored: string[] = [];

  for (const rawTarget of targetPaths) {
    if (!rawTarget || /[\r\n\0]/.test(rawTarget)) continue;
    const absTarget = resolve(dir, rawTarget);
    const resolvedTarget = resolve(realpathBestEffort(dirname(absTarget)), basename(absTarget));
    if (!isStrictlyInside(root, resolvedTarget)) continue;
    const relRaw = relative(root, resolvedTarget);
    const isDir = rawTarget.endsWith('/') || (() => {
      try { return statSync(resolvedTarget).isDirectory(); } catch { return false; }
    })();
    const relPosix = relRaw.split('\\').join('/').replace(/\/+$/, '');
    if (!relPosix || /[\r\n\0]/.test(relPosix)) continue;
    const escaped = escapeGitIgnorePath(relPosix);
    const anchored = `/${escaped}${isDir ? '/' : ''}`;

    if (seenAdded.has(anchored) || isTrackedInGitIndex(root, relPosix) || isIgnoredByGit(root, relPosix, isDir) || hasActiveExcludeLine(anchored)) {
      skippedAlreadyIgnored.push(anchored);
      continue;
    }
    seenAdded.add(anchored);
    toAppend.push(anchored);
  }

  if (toAppend.length === 0) {
    return { excludeFile, excluded: [], skippedAlreadyIgnored };
  }

  let fd: number | null = null;
  try {
    mkdirSync(canonicalInfoDir, { recursive: true });
    const infoLstAfter = lstatSync(canonicalInfoDir);
    if (infoLstAfter.isSymbolicLink() || !infoLstAfter.isDirectory()) return empty;
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0);
    fd = openSync(excludeFile, flags, 0o644);
    const prefix = body.length > 0 && !body.endsWith('\n') ? '\n' : '';
    writeSync(fd, `${prefix}${toAppend.join('\n')}\n`, undefined, 'utf8');
    return { excludeFile, excluded: toAppend, skippedAlreadyIgnored };
  } catch {
    return { excludeFile, excluded: [], skippedAlreadyIgnored };
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}
