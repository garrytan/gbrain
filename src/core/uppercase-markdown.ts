/**
 * #13036: sync imports `.md` and `.mdx`, never `.MD` or another spelling with a capital letter. Renaming `plan.md` to
 * `plan.MD` therefore looked like a deletion, and the page went with it. Sync asks here before it deletes a page whose
 * file is gone, and names the files it skips. Git's renames also show a note that got another name with such an extension
 * (`plan.md` to `other.MD`), and lead back to its page once that file is named `.md` again.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { execFileSync } from './spawn.ts';
import type { BrainEngine } from './engine.ts';
import { DELETE_BATCH_SIZE } from './engine-constants.ts';
import { gitChildEnv, literalPathspecs } from './git-env.ts';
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
  const renamed = (path: string) => (renames ??= uppercaseRenames(root, null)).leadsTo(path, at => tracked.has(at) || spelledOnDisk(join(root, at), onDisk));
  return { files, holds: path => /\.mdx?$/.test(path) && (names.has(name(path)) || besideOnDisk(join(root, path), onDisk) || renamed(path)) };
}

/**
 * `manifest` with every deletion of such a file, and every rename of one to a synced name, also given the path its page
 * still records (`plan.md` for `plan.MD` or `other.MD`), so the page goes or moves with its file. That takes an unbroken line
 * of renames in Git, a page that records the path, and no file there. `blobs` says where in `base` each such note is read,
 * `pageIds` which frontmatter id its page has.
 */
export async function followUppercaseMarkdown(engine: Pick<BrainEngine, 'resolveSlugsByPaths' | 'getPage'>, root: string, base: string, target: string | null, manifest: SyncManifest,
  opts: { sourceId: string; sourcePathOf?: (path: string) => string }): Promise<{ manifest: SyncManifest; blobs: Map<string, string>; pageIds: Map<string, string> }> {
  const blobs = new Map<string, string>(), pageIds = new Map<string, string>(), pathOf = opts.sourcePathOf ?? ((path: string) => path);
  const deleted = manifest.deleted.filter(hasUppercaseMarkdownExtension);
  const moved = manifest.renamed.filter(rename => hasUppercaseMarkdownExtension(rename.from) && isMarkdownFilePath(rename.to));
  if (deleted.length + moved.length === 0) return { manifest, blobs, pageIds };
  const renames = uppercaseRenames(root, base);
  const origins = new Map([...moved.map(rename => rename.from), ...deleted].flatMap(file => {
    const origin = renames.origin(file);
    return origin === null ? [] : [[file, origin] as const];
  }));
  const asked = [...new Set([...origins.values()].map(pathOf))], recorded = new Map<string, string>();
  for (let i = 0; i < asked.length; i += DELETE_BATCH_SIZE) {
    for (const [path, slug] of await engine.resolveSlugsByPaths(asked.slice(i, i + DELETE_BATCH_SIZE), { sourceId: opts.sourceId })) recorded.set(path, slug);
  }
  const free = (path: string) => recorded.has(pathOf(path)) && !existsSync(join(root, path))
    && (target === null || run(root, ['ls-tree', '--name-only', target, '--', path]) === '');
  const noteOf = (file: string) => {
    const path = origins.get(file);
    if (path === undefined || blobs.has(path) || !free(path)) return undefined;
    blobs.set(path, file);
    return path;
  };
  const renamed = manifest.renamed.map(rename => moved.includes(rename) ? { ...rename, from: noteOf(rename.from) ?? rename.from } : rename);
  const gone = deleted.flatMap(file => noteOf(file) ?? []);
  for (const path of blobs.keys()) {
    const id = (await engine.getPage(recorded.get(pathOf(path))!, { sourceId: opts.sourceId, includeDeleted: true }))?.frontmatter?.id;
    if (typeof id === 'string' || typeof id === 'number') pageIds.set(path, String(id).trim());
  }
  return { manifest: { ...manifest, renamed, deleted: [...manifest.deleted, ...gone] }, blobs, pageIds };
}

/** One rename onto a file with such an extension. `commit` is null for a rename that is not committed. */
interface UppercaseRename { commit: string | null; from: string; to: string }
interface UppercaseRenames {
  /** Whether any rename of the note leads to a file that is there, unless the note was put back at `path` after it. Asked before a page is kept, so doubt counts as yes. */
  leadsTo(path: string, present: (path: string) => boolean): boolean;
  /** The note that the file `to` is, by an unbroken line of renames. Asked before a page is moved or deleted, so doubt counts as none. */
  origin(to: string): string | null;
}

/** The renames onto such files in the history of `commit`, or of HEAD and then the working tree when it is null. */
function uppercaseRenames(root: string, commit: string | null): UppercaseRenames {
  const tip = run(root, ['rev-parse', '--verify', `${commit ?? 'HEAD'}^{commit}`]).trim();
  const renames = [...(commit === null ? uncommittedRenames(root) : []), ...committedRenames(root, tip)];
  const lastAdded = (path: string, ...range: string[]) => run(root, ['log', '-1', '--format=%H', '--full-history', '--topo-order', '-m', '--diff-filter=A', '--no-renames', ...range, '--', `:(literal)${path}`]).trim().split('\n')[0]!;
  const putBack = ({ commit, from }: UppercaseRename) => commit !== null && lastAdded(from, '--ancestry-path', `${commit}..${tip}`) !== '';
  const leadsTo = (path: string, present: (path: string) => boolean): boolean => {
    const reached = new Set(renames.filter(rename => rename.from === path && !putBack(rename)).map(rename => rename.to));
    for (const at of reached) {
      if (present(at)) return true;
      for (const rename of renames) if (rename.from === at) reached.add(rename.to);
    }
    return false;
  };
  const origin = (to: string): string | null => {
    for (let at = to, until = tip; ;) {
      const added = lastAdded(at, until), rename = renames.find(rename => rename.to === at && rename.commit === added);
      if (!rename) return null;
      if (isMarkdownFilePath(rename.from)) return putBack(rename) ? null : rename.from;
      at = rename.from; until = `${added}^`;
    }
  };
  return { leadsTo, origin };
}

const MARKDOWN = [':(icase)*.md', ':(icase)*.mdx'];
/** A process-local memo of each root's committed renames: a pass asks again at the same commit or a later one. `shallow` is where a shallow clone's history stops. */
const committed = new Map<string, { tip: string; shallow: string; renames: UppercaseRename[] }>();

function committedRenames(root: string, tip: string): UppercaseRename[] {
  const boundary = resolve(root, run(root, ['rev-parse', '--git-path', 'shallow']).trim()), shallow = existsSync(boundary) ? readFileSync(boundary, 'utf8') : '';
  const kept = committed.get(root), known = kept?.shallow === shallow ? kept : undefined;
  if (known?.tip === tip) return known.renames;
  const later = known !== undefined && isAncestor(root, known.tip, tip);
  const commits = run(root, ['rev-list', '--full-history', '--topo-order', tip, ...(later ? [`^${known.tip}`] : []), '--', ...PATHSPECS]);
  const renames = commits ? parseRenames(run(root, ['diff-tree', '--stdin', '-m', '-r', '-M', '--raw', '-z', '--no-abbrev', '--relative', '--', ...MARKDOWN], { input: commits })) : [];
  if (later) renames.push(...known.renames);
  committed.set(root, { tip, shallow, renames });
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
    run(root, ['add', '--intent-to-add', '--pathspec-from-file=-', '--pathspec-file-nul'], { input: literalPathspecs(records(untracked)).join('\0'), env });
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
  const beside = uppercaseIn(dirname(file), seen);
  return beside === null || beside.some(other => name(other) === name(basename(file)));
}

/** Whether such a file is on disk under exactly that name: where names ignore case, `other.MD` still answers once it is `other.md`. A folder that cannot be read counts as yes. */
const spelledOnDisk = (file: string, seen: Map<string, string[] | null>) => uppercaseIn(dirname(file), seen)?.includes(basename(file)) ?? true;

function uppercaseIn(dir: string, seen: Map<string, string[] | null>): string[] | null {
  let found = seen.get(dir);
  if (found === undefined) {
    try { found = readdirSync(dir).filter(hasUppercaseMarkdownExtension); } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      found = code === 'ENOENT' || code === 'ENOTDIR' ? [] : null;
    }
    seen.set(dir, found);
  }
  return found;
}
