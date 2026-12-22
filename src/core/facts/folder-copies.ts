/**
 * What the page folder still has of a purge: the files themselves, what is staged in Git, and the last commit. Each is there,
 * not there, or could not be read, and the last is said with its reason, never as "not there".
 */
import { lstatSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { execFileBounded } from '../bounded-child-exec.ts';
import { gitChildEnv, literalPathspecs } from '../git-env.ts';
import { shellQuote } from '../shell-quote.ts';
import { sourcePageFolder } from '../page-folder.ts';
import { resolveRecordedSourceFilePath, sourceGitScope } from '../markdown.ts';
import { relativeEscapesRoot } from '../path-confine.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { listLivePagePaths } from '../engine-sql/facts-purge.ts';

export interface PageFile { slug: string; path: string }
/** Paths are relative to the page folder, but for the folder itself in `unread`. `gitReadable` is false when Git itself could not read the folder. */
export interface FolderCopies { folder: string | null; present: PageFile[]; staged: PageFile[]; committed: PageFile[]; unread: Array<{ path: string; said: string }>; gitReadable: boolean; commands: string[] }

const LIMITS = { bytes: 64 * 1024 * 1024, ms: 10_000 } as const;
type Read = { text: string } | 'none' | { why: string };

const git = (root: string, args: string[]) => execFileBounded('git', ['-C', root, ...args], { timeout: LIMITS.ms, maxBuffer: LIMITS.bytes, env: gitChildEnv({ GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' }) });
type GitAnswer = Awaited<ReturnType<typeof git>>;
const failed = ({ error, stderr }: GitAnswer): string => error?.code === 'ENOENT' ? 'Git is not installed here' : error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'the file is too large to check' : typeof error?.code !== 'number' ? 'Git did not answer in time'
  : /dubious ownership/.test(stderr) ? 'Git refuses the folder, because another user owns it' : 'Git cannot read its repository there';

/** Whether the folder is in a repository Git can read, and has a commit. */
async function openRepository(root: string): Promise<'none' | { commit: boolean } | { why: string }> {
  const inside = await git(root, ['rev-parse', '--is-inside-work-tree']);
  if (inside.error) return inside.error.code === 128 && /not a git repository/.test(inside.stderr) && sourceGitScope(root) === null ? 'none' : { why: failed(inside) };
  const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']);
  if (!head.error) return { commit: true };
  // No commit yet, or a branch that cannot be read: only the second fails here too.
  const refs = await git(root, ['show-ref']);
  return head.error.code === 1 && (!refs.error || refs.error.code === 1) ? { commit: false } : { why: failed(head.error.code === 1 ? refs : head) };
}

async function readBlob(root: string, listing: string[]): Promise<Read> {
  const listed = await git(root, listing);
  if (listed.error) return { why: failed(listed) };
  // `<mode> <object> <stage>` or `<mode> blob <object>`, a tab, the name.
  const shas = listed.stdout.split('\0').flatMap(entry => entry.split('\t')[0]!.split(' ').filter(part => part.length >= 40));
  if (!shas.length) return 'none';
  let text = '';
  for (const sha of shas) {
    const blob = await git(root, ['cat-file', 'blob', sha]);
    if (blob.error) return { why: failed(blob) };
    text += blob.stdout;
  }
  return { text };
}

function readFile(path: string): Read {
  try { return { text: lstatSync(path).size > LIMITS.bytes ? '' : readFileSync(path, 'utf8') }; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'none' : { why: code === 'EACCES' || code === 'EPERM' ? 'GBrain may not read it' : `reading it failed with ${code ?? 'an error'}` };
  }
}

const same = (a: string, b: string) => a.replaceAll('\r\n', '\n') === b.replaceAll('\r\n', '\n');

/**
 * Looks at `files`, recorded paths of the source. Without `holds` every copy counts (the page is gone), except the file of a
 * live page that has the path now, and what Git has of exactly that file. With `holds` a copy in Git counts when it holds the text.
 */
export async function readFolderCopies(engine: BrainEngine, sourceId: string, files: readonly PageFile[], holds?: (text: string) => Promise<boolean>): Promise<FolderCopies> {
  const folder = (await sourcePageFolder(engine, sourceId))?.path ?? null;
  const out: FolderCopies = { folder, present: [], staged: [], committed: [], unread: [], gitReadable: true, commands: [] };
  if (!folder || !files.length) return out;
  if (readFile(join(folder, '.')) === 'none') { out.unread.push({ path: folder, said: 'the page folder is not on this machine' }); return out; }
  const mode = await scannerSlugRootMode(engine, sourceId, folder), scope = sourceGitScope(folder);
  const reused = new Set(holds ? [] : await listLivePagePaths(engine.executeRaw.bind(engine), sourceId, files.map(f => f.path)));
  const repository = await openRepository(folder);
  if (typeof repository === 'object' && 'why' in repository) { out.gitReadable = false; out.unread.push({ path: folder, said: `what Git has of the page folder: ${repository.why}` }); }
  const unstage: string[] = [], commit: string[] = [];
  for (const { slug, path: recorded } of files) {
    const at = resolveRecordedSourceFilePath(folder, recorded, slug, mode, scope), path = at && relative(folder, at).replaceAll('\\', '/');
    if (!at || !path || relativeEscapesRoot(path)) { out.unread.push({ path: recorded, said: 'it is recorded outside the page folder' }); continue; }
    const file: Read = readFile(at), here = typeof file === 'object' && 'text' in file ? file.text : null;
    if (!holds && file !== 'none' && !reused.has(recorded)) {
      if (here === null) out.unread.push({ path, said: (file as { why: string }).why }); else out.present.push({ slug, path });
    }
    if (repository === 'none' || 'why' in repository) continue;
    const held = async (read: Read, where: string): Promise<boolean> => {
      if (read === 'none') return false;
      if ('why' in read) { out.unread.push({ path, said: `${where}: ${read.why}` }); return false; }
      return holds ? await holds(read.text) : !(reused.has(recorded) && here !== null && same(here, read.text));
    };
    const [spec] = literalPathspecs([path]) as [string];
    const index = await readBlob(folder, ['ls-files', '-s', '-z', '--', spec]);
    const last = repository.commit ? await readBlob(folder, ['ls-tree', '-z', 'HEAD', '--', path]) : 'none';
    const staged = await held(index, 'what is staged in Git'), committed = await held(last, 'the last commit');
    if (staged && !committed) out.staged.push({ slug, path });
    if (committed) out.committed.push({ slug, path });
    // `git commit -- <path>` knows only a path that is in the last commit or in the folder.
    if (staged && last === 'none' && file === 'none') unstage.push(spec); else if (staged || committed) commit.push(spec);
  }
  const run = (args: string[], specs: string[]) => `git -C ${shellQuote(folder)} ${args.map(shellQuote).join(' ')} -- ${specs.map(shellQuote).join(' ')}`;
  if (unstage.length) out.commands.push(run(['rm', '--cached', '-q'], unstage));
  if (commit.length) out.commands.push(run(['commit', '-m', 'Commit what a purge changed'], commit));
  return out;
}
