/**
 * #13036: sync imports `.md` and `.mdx`, never `.MD` or another spelling with a capital letter. Renaming `plan.md` to
 * `plan.MD` therefore looked like a deletion, and the page went with it. Sync asks here before it deletes a page whose
 * file is gone, and names the files it skips. Git's renames also show a note that got another name with such an extension
 * (`plan.md` to `other.MD`), and lead back to its page once that file is named `.md` again.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { execFileSync } from './spawn.ts';
import type { BrainEngine } from './engine.ts';
import { DELETE_BATCH_SIZE } from './engine-constants.ts';
import { gitChildEnv } from './git-env.ts';
import { buildGitInvocation } from './sync-git.ts';
import { hasUppercaseMarkdownExtension, isMarkdownFilePath, slugifyPath, type SyncManifest } from './sync.ts';

const PATHSPECS = ['*.M[dD]', '*.mD', '*.M[dD][xX]', '*.mD[xX]', '*.mdX'];

export interface UppercaseMarkdown {
  /** The files Git tracks whose Markdown extension has a capital letter, relative to the folder asked about. */
  files: readonly string[];
  /** Whether the note once at that relative path is still there under such an extension, tracked or only on disk, or under another name Git shows it was renamed to. */
  holds(path: string): boolean;
}

const run = (root: string, args: string[], opts: { input?: string; env?: NodeJS.ProcessEnv } = {}) => execFileSync('git', buildGitInvocation(root, args, ['core.fsmonitor=false']), {
  env: gitChildEnv({ GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...opts.env }), encoding: 'utf-8', maxBuffer: 256 * 1024 ** 2, input: opts.input ?? '', stdio: ['pipe', 'pipe', 'pipe'] });
const records = (text: string) => text.split('\0').filter(Boolean);

/** Reads the index and what is staged as deleted from HEAD. A Git failure throws: sync must not delete on a guess. */
export function readUppercaseMarkdown(root: string): UppercaseMarkdown {
  const listed = [...records(run(root, ['ls-files', '-z', '--', ...PATHSPECS])),
    ...records(run(root, ['diff', '--cached', '--name-only', '--no-renames', '--relative', '--diff-filter=D', '-z', '--', ...PATHSPECS]))];
  const files = [...new Set(listed.filter(hasUppercaseMarkdownExtension))].sort();
  const tracked = new Set(files), names = new Set(files.map(name));
  const onDisk = new Map<string, string[] | null>();
  let renames: UppercaseRenames | undefined;
  const renamed = (path: string) => (renames ??= uppercaseRenames(root, null)).follow(path, at => tracked.has(at) || existsSync(join(root, at))) !== null;
  return { files, holds: path => /\.mdx?$/.test(path) && (names.has(name(path)) || besideOnDisk(join(root, path), onDisk) || renamed(path)) };
}

/**
 * `manifest` with every deletion of such a file, and every rename of one to a synced name, also given the path its page
 * still records (`plan.md` for `plan.MD` or `other.MD`), so the page goes or moves with its file. Only a page that records
 * that path counts, and only when no file is there. `blobs` says where in `base` each such note is read.
 */
export async function followUppercaseMarkdown(engine: Pick<BrainEngine, 'resolveSlugsByPaths'>, root: string, base: string, target: string | null, manifest: SyncManifest,
  opts: { sourceId: string; sourcePathOf?: (path: string) => string }): Promise<{ manifest: SyncManifest; blobs: Map<string, string> }> {
  const blobs = new Map<string, string>(), pathOf = opts.sourcePathOf ?? ((path: string) => path);
  const deleted = manifest.deleted.filter(hasUppercaseMarkdownExtension);
  const moved = manifest.renamed.filter(rename => hasUppercaseMarkdownExtension(rename.from) && isMarkdownFilePath(rename.to));
  if (deleted.length + moved.length === 0) return { manifest, blobs };
  const renames = uppercaseRenames(root, base);
  const candidates = new Map([...moved.map(rename => rename.from), ...deleted].map(file => {
    const stem = file.replace(/\.mdx?$/i, ''), origin = renames.origin(file);
    return [file, [...new Set([...(origin === null ? [] : [origin]), `${stem}.md`, `${stem}.mdx`])]] as const;
  }));
  const paths = [...new Set([...candidates.values()].flat())];
  const asked = [...new Set(paths.flatMap(path => [path, pathOf(path)]))], recorded = new Set<string>();
  for (let i = 0; i < asked.length; i += DELETE_BATCH_SIZE) {
    for (const path of (await engine.resolveSlugsByPaths(asked.slice(i, i + DELETE_BATCH_SIZE), { sourceId: opts.sourceId })).keys()) recorded.add(path);
  }
  const free = (path: string) => (recorded.has(path) || recorded.has(pathOf(path))) && !existsSync(join(root, path))
    && (target === null || run(root, ['ls-tree', '--name-only', target, '--', path]) === '');
  const noteOf = (file: string) => {
    const path = candidates.get(file)!.find(path => !blobs.has(path) && free(path));
    if (path !== undefined) blobs.set(path, file);
    return path;
  };
  const renamed = manifest.renamed.map(rename => moved.includes(rename) ? { ...rename, from: noteOf(rename.from) ?? rename.from } : rename);
  const gone = deleted.flatMap(file => noteOf(file) ?? []);
  return { manifest: { ...manifest, renamed, deleted: [...manifest.deleted, ...gone] }, blobs };
}

/** One rename onto a file with such an extension. `commit` is null for a rename that is not committed. */
interface UppercaseRename { commit: string | null; from: string; to: string }
interface UppercaseRenames {
  /** The file a missing note's renames lead to, or null when there is none or the note was put back and removed since. */
  follow(path: string, present: (path: string) => boolean): string | null;
  /** The note whose renames lead to the file `to`, if any. */
  origin(to: string): string | null;
}

/** The renames onto such files in the history of `commit`, or of HEAD and then the working tree when it is null. */
function uppercaseRenames(root: string, commit: string | null): UppercaseRenames {
  const tip = commit ?? run(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim();
  const renames = [...(commit === null ? uncommittedRenames(root) : []), ...committedRenames(root, tip)];
  const first = new Map<string, number>();
  renames.forEach((rename, index) => { if (!first.has(rename.from)) first.set(rename.from, index); });
  const follow = (path: string, present: (path: string) => boolean): string | null => {
    let index = first.get(path);
    if (index === undefined) return null;
    if (renames[index]!.commit !== null) {
      const deleted = run(root, ['log', '-1', '--format=%H', '--full-history', '--topo-order', '--diff-filter=D', '--no-renames', tip, '--', `:(literal)${path}`]).trim();
      index = renames.findIndex(rename => rename.from === path && rename.commit === deleted);
    }
    while (index >= 0) {
      const { to } = renames[index]!;
      if (present(to)) return to;
      index = renames.slice(0, index).findLastIndex(rename => rename.from === to);
    }
    return null;
  };
  const origin = (to: string): string | null => {
    for (let at = to, index = -1; ;) {
      index = renames.findIndex((rename, i) => i > index && rename.to === at);
      if (index < 0) return null;
      at = renames[index]!.from;
      if (isMarkdownFilePath(at)) return follow(at, path => path === to) === null ? null : at;
    }
  };
  return { follow, origin };
}

const MARKDOWN = [':(icase)*.md', ':(icase)*.mdx'];
/** A process-local memo of each root's committed renames, newest first: a pass asks again at the same commit or a later one. */
const committed = new Map<string, { tip: string; renames: UppercaseRename[] }>();

function committedRenames(root: string, tip: string): UppercaseRename[] {
  const known = committed.get(root);
  if (known?.tip === tip) return known.renames;
  const later = known !== undefined && isAncestor(root, known.tip, tip);
  const commits = run(root, ['rev-list', '--full-history', '--topo-order', tip, ...(later ? [`^${known.tip}`] : []), '--', ...PATHSPECS]);
  const renames = commits ? parseRenames(run(root, ['diff-tree', '--stdin', '-r', '-M', '--raw', '-z', '--no-abbrev', '--relative', '--', ...MARKDOWN], { input: commits })) : [];
  if (later) renames.push(...known.renames);
  committed.set(root, { tip, renames });
  return renames;
}

/** A tip that is gone, or on another line of history, is no ancestor: the walk then starts over. */
function isAncestor(root: string, older: string, newer: string): boolean {
  try { run(root, ['merge-base', '--is-ancestor', older, newer]); return true; } catch { return false; }
}

/** Staged and unstaged renames against HEAD. Git pairs an untracked file only once an index lists it, so a copy of the index does. */
function uncommittedRenames(root: string): UppercaseRename[] {
  const untracked = run(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...PATHSPECS]);
  const diff = (env?: NodeJS.ProcessEnv) => parseRenames(run(root, ['diff', 'HEAD', '-M', '--raw', '-z', '--no-abbrev', '--relative', '--', ...MARKDOWN], { env }));
  if (!untracked) return diff();
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    copyFileSync(resolve(root, run(root, ['rev-parse', '--git-path', 'index']).trim()), env.GIT_INDEX_FILE);
    run(root, ['add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: untracked, env: { ...env, GIT_LITERAL_PATHSPECS: '1' } });
    return diff(env);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** Reads `--raw -z` output. A note deleted in the change that added a file with its exact bytes, or its name, counts too: Git pairs each file only once. */
function parseRenames(text: string): UppercaseRename[] {
  const renames: UppercaseRename[] = [], fields = text.split('\0');
  let commit: string | null = null, gone: Array<[string, string]> = [], added: Array<[string, string]> = [];
  const close = () => {
    const paired = new Set(renames.filter(rename => rename.commit === commit).map(rename => rename.from));
    for (const [from, blob] of gone) for (const [to, other] of added) if ((blob === other && !EMPTY_BLOBS.has(blob) || name(from) === name(to)) && !paired.has(from)) renames.push({ commit, from, to });
    gone = []; added = [];
  };
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i]!;
    if (!field.startsWith(':')) { if (field) { close(); commit = field.trim(); } continue; }
    const [, , before, after, status] = field.split(' ') as [string, string, string, string, string];
    const from = fields[++i]!, to = status.startsWith('R') ? fields[++i]! : from;
    if (status.startsWith('R') && hasUppercaseMarkdownExtension(to)) renames.push({ commit, from, to });
    if (/^[DR]/.test(status)) gone.push([from, before]);
    if (/^[AR]/.test(status) && hasUppercaseMarkdownExtension(to)) added.push([to, after]);
  }
  close();
  return renames;
}
const EMPTY_BLOBS = new Set(['e69de29bb2d1d6434b8b29ae775ad8c2e48c5391', '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813']);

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
