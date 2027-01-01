/**
 * The files of `gbrain repair long-numbers`: where a source's files are, whether this host may write them, and the change of
 * a number's digits inside a page's frontmatter, committed in one commit per batch. Every other byte of a file stays.
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { parseDataFrontmatter } from '../data-frontmatter.ts';
import type { BrainEngine } from '../engine.ts';
import { commitPathsLocked } from '../git/commit-push.ts';
import { hardenedGitStream } from '../hardened-git.ts';
import { opError } from '../ops/contract.ts';
import { commitThroughDoor } from '../persistence/git-door.ts';
import { gitDurabilityPolicy } from '../persistence/git-durability-policy.ts';
import { gitTopLevel, readBlobs, type TreeBlob } from '../persistence/git-gap.ts';
import { hostIdFor } from '../persistence/identity.ts';
import { sourceMirrorReadOnly } from '../persistence/mirror-read-only.ts';
import { acquireWorktree, getWorktreeBinding, managedPersistenceEnabled, type WorktreeBinding } from '../persistence/ownership.ts';
import { RestoreTargetError, restoreFilePath } from '../restore-target.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { isWriteThroughDisabled, scannerSlugRootMode } from '../write-through.ts';

export type Json = Record<string, unknown>;
/** One number of a page: where it is in the frontmatter, what is stored there and what belongs there, each as JSON has it. */
export interface NumberChange { path: string[]; from: string | number; to: string | number }
export interface PageFile { id: number; slug: string; source_path: string | null }

const LOCK_WAIT_MS = 60_000;

export const valueAt = (value: unknown, path: readonly string[]): unknown => path.reduce<unknown>((at, key) =>
  at !== null && typeof at === 'object' && Object.hasOwn(at, key) ? (at as Json)[key] : undefined, value);

function withValue(value: unknown, path: readonly string[], leaf: unknown): unknown {
  if (!path.length) return leaf;
  const copy = (Array.isArray(value) ? [...value] : { ...(value as Json) }) as Json;
  copy[path[0]!] = withValue(copy[path[0]!], path.slice(1), leaf);
  return copy;
}

/**
 * The file with each number's digits replaced and nothing else: a place counts only when the frontmatter then reads the same
 * but for that one number. A number that already reads right stays. Null when the file says something else, or no place fits.
 */
export function editNumbers(bytes: Buffer, changes: readonly NumberChange[]): Buffer | null {
  let text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return null;
  for (const { path, from, to } of changes) {
    let read: ReturnType<typeof parseDataFrontmatter>;
    // silent-read-ok: null is the answer for a file that cannot be read, and the caller lists its page
    try { read = parseDataFrontmatter(text); } catch { return null; }
    const said = String(valueAt(read.data, path));
    if (said === String(to)) continue;
    if (said !== String(from) || !text.endsWith(read.content)) return null;
    const head = text.length - read.content.length, digits = String(from).replace('-', ''), rest = withValue(read.data, path, null);
    let next: string | null = null;
    for (let at = text.indexOf(digits); at >= 0 && at < head && next === null; at = text.indexOf(digits, at + 1)) {
      const tried = text.slice(0, at) + String(to).replace('-', '') + text.slice(at + digits.length);
      // silent-read-ok: a place whose change breaks the frontmatter is not the number's place
      try {
        const now = parseDataFrontmatter(tried).data;
        if (String(valueAt(now, path)) === String(to) && Bun.deepEquals(withValue(now, path, null), rest, true)) next = tried;
      } catch { continue; }
    }
    if (next === null) return null;
    text = next;
  }
  return Buffer.from(text);
}

export interface SourceFiles {
  source_id: string;
  /** The folder of the source on this host; null when it has none, or `elsewhere`. */
  root: string | null;
  gitRoot: string | null;
  /** Why no file of the source may be written here. */
  closed: 'files_elsewhere' | 'files_read_only' | null;
  commits: boolean;
  binding: WorktreeBinding | null;
  mode: Awaited<ReturnType<typeof scannerSlugRootMode>>;
}

export async function sourceFiles(engine: BrainEngine, sourceId: string): Promise<SourceFiles> {
  const row = (await engine.listAllSources()).find(candidate => candidate.id === sourceId);
  const managed = await managedPersistenceEnabled(engine), binding = managed ? await getWorktreeBinding(engine, sourceId) : null;
  const own = !!binding?.local_path && binding.state === 'active' && binding.owner_host_id === hostIdFor(engine);
  const folder = binding ? own ? resolve(binding.local_path!, binding.relative_path) : null : row?.local_path ?? null;
  const there = folder !== null && !!lstatSync(folder, { throwIfNoEntry: false });
  const root = there ? realpathSync(folder) : null, gitRoot = root ? gitTopLevel(root) : null;
  const closed = !root ? binding || row?.local_path ? 'files_elsewhere' as const : null
    : managed && !own || await isWriteThroughDisabled(engine) || await sourceMirrorReadOnly(engine, sourceId) ? 'files_read_only' as const : null;
  return { source_id: sourceId, root, gitRoot: gitRoot && realpathSync(gitRoot), closed, binding: own ? binding : null,
    commits: !!root && !!gitRoot && (parseSourceConfig(row?.config).canonical === 'git' || (await gitDurabilityPolicy(binding, root)).durable),
    mode: root ? await scannerSlugRootMode(engine, sourceId, root) : 'git-root' };
}

/** The page's file on this host, inside the source's folder; null when it has none there. */
export function pageFile(files: SourceFiles, page: PageFile): { path: string; rel: string; bytes: Buffer | null } | null {
  if (!files.root) return null;
  let path: string;
  try { path = restoreFilePath(files.root, page.slug, page.source_path, Buffer.byteLength(page.source_path ?? ''), files.mode); } catch (error) {
    if (error instanceof RestoreTargetError) return null;
    throw error;
  }
  const rel = relative(files.gitRoot ?? files.root, path).split(sep).join('/');
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || !realpathSync(path).startsWith(files.root + sep)) return { path, rel, bytes: null };
  return { path, rel, bytes: readFileSync(path) };
}

async function headBlobs(gitRoot: string, paths: string[]): Promise<Map<string, TreeBlob>> {
  const named = paths.filter(path => !/[\r\n]/.test(path)), pieces: Buffer[] = [];
  const read = await hardenedGitStream(gitRoot, ['cat-file', '--batch-check'],
    { stdin: named.map(path => `HEAD:${path}\n`), timeoutMs: 120_000, onChunk: chunk => { pieces.push(chunk); } });
  if (!read.ok) throw opError('git_unavailable', `Git could not read the files of ${gitRoot} at HEAD.`, 'Run git status there, then run the same command again.');
  const lines = Buffer.concat(pieces).toString('utf8').split('\n');
  return new Map(named.flatMap((path, n) => {
    const [, oid, size] = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(lines[n] ?? '') ?? [];
    return oid ? [[path, { oid, size: Number(size), mode: '100644' }] as const] : [];
  }));
}

async function stagedPaths(gitRoot: string): Promise<Set<string>> {
  const pieces: Buffer[] = [];
  const read = await hardenedGitStream(gitRoot, ['diff-index', '--cached', '-z', 'HEAD'], { timeoutMs: 120_000, onChunk: chunk => { pieces.push(chunk); } });
  if (!read.ok) throw opError('git_unavailable', `Git could not compare the index of ${gitRoot} with HEAD.`, 'Run git status there, then run the same command again.');
  return new Set(Buffer.concat(pieces).toString('utf8').split('\0').filter(record => record && !record.startsWith(':')));
}

function replaceFile(path: string, bytes: Buffer): void {
  const temp = join(dirname(path), `.gbrain-numbers-${process.pid}.tmp`);
  try { writeFileSync(temp, bytes, { mode: lstatSync(path).mode & 0o777, flag: 'wx' }); renameSync(temp, path); } finally { rmSync(temp, { force: true }); }
}

/**
 * Writes the numbers of the pages' files and commits them in one commit, where GBrain commits the source's files. Answers why a
 * page's file was left as it is; a page without an answer has the right digits in its file. A person's uncommitted edit is
 * never committed or overwritten, and an edit an interrupted run left behind is taken up again.
 */
export async function writeNumbers(engine: BrainEngine, files: SourceFiles, pages: ReadonlyArray<PageFile & { changes: NumberChange[] }>, onlyAsk = false): Promise<{ left: Map<number, string>; committed: number }> {
  const left = new Map<number, string>();
  if (!pages.length) return { left, committed: 0 };
  if (files.closed || !files.root) return { left: new Map(pages.map(page => [page.id, files.closed ?? 'no_file'])), committed: 0 };
  const lock = files.binding ? await acquireWorktree(files.binding, LOCK_WAIT_MS, undefined, engine, { yieldLanes: true }) : null;
  if (files.binding && !lock) throw opError('writer_busy', `Another write held the folder of source ${files.source_id} for ${LOCK_WAIT_MS / 1000} s.`, 'Run the same command again: it goes on where it stopped.', { retryable: true });
  const written: Array<{ path: string; before: Buffer }> = [];
  try {
    const found = pages.flatMap(page => {
      const file = pageFile(files, page);
      if (file?.bytes) return [{ page, path: file.path, rel: file.rel, bytes: file.bytes }];
      left.set(page.id, 'no_file');
      return [];
    });
    // Where a person commits the files, only the digits change in the file as it stands.
    const heads = files.gitRoot && files.commits ? await headBlobs(files.gitRoot, found.map(file => file.rel)) : new Map<string, TreeBlob>();
    const blobs = files.gitRoot ? await readBlobs(files.gitRoot, [...heads.values()]) : new Map<string, Buffer>();
    if (!blobs) throw opError('git_unavailable', `Git could not read the committed files of source ${files.source_id}.`, 'Run git status there, then run the same command again.');
    const staged = files.gitRoot && heads.size ? await stagedPaths(files.gitRoot) : new Set<string>();
    const commit: Array<{ path: string; planned: string }> = [];
    const seen = new Set<string>();
    for (const { page, path, rel, bytes } of found) {
      if (seen.has(path)) { left.set(page.id, 'changed_since_preview'); continue; }
      seen.add(path);
      const head = heads.has(rel) ? blobs.get(heads.get(rel)!.oid)! : null, next = editNumbers(head ?? bytes, page.changes);
      if (staged.has(rel) && !(head && next?.equals(head)) || head && !head.equals(bytes) && !next?.equals(bytes)) { left.set(page.id, 'uncommitted_edits'); continue; }
      if (!next) { left.set(page.id, 'file_says_otherwise'); continue; }
      if (onlyAsk) continue;
      if (!next.equals(bytes)) { written.push({ path, before: bytes }); replaceFile(path, next); }
      if (head && !next.equals(head)) commit.push({ path, planned: createHash('sha256').update(next).digest('hex') });
    }
    if (commit.length) {
      if (lock) await commitThroughDoor(files.root, commit, lock);
      else commitPathsLocked(files.root, commit.map(file => file.path), `gbrain: put back the digits of long numbers in ${commit.length} page(s)`, { lockWaitMs: LOCK_WAIT_MS, noQueue: true });
    }
    return { left, committed: commit.length };
  } catch (error) {
    // What Git holds stays, also when the commit landed and only its answer was lost. If Git cannot say, the edits stay for the next run to take up.
    const rel = (path: string) => relative(files.gitRoot!, path).split(sep).join('/');
    const heads = files.commits && written.length ? await headBlobs(files.gitRoot!, written.map(file => rel(file.path))).catch(() => null) : new Map<string, TreeBlob>();
    const blobs = heads && files.gitRoot ? await readBlobs(files.gitRoot, [...heads.values()]) : heads;
    if (heads && blobs) for (const { path, before } of written) {
      const head = files.gitRoot ? heads.get(rel(path)) : undefined;
      if (!head || !(blobs as Map<string, Buffer>).get(head.oid)?.equals(readFileSync(path))) replaceFile(path, before);
    }
    throw error;
  } finally { await lock?.release(); }
}
