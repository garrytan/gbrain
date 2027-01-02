/**
 * Moves of a checkout that stopped part-way (#14140). Git checks every incoming file for local changes first, then writes
 * the files one by one and moves HEAD last. A full disk, a Git LFS file that does not download or a killed process leaves
 * incoming files written, the last one possibly cut short, under the old HEAD: to Git they are local edits, which block
 * every later move and delete text when somebody commits them.
 *
 * So gbrain notes in the Git folder which incoming files were the person's own before a move starts, and puts every other
 * one back when the move did not finish, at once or, after a kill, before the next move. What an older gbrain or a plain
 * `git pull` left behind has no note and stays as it is. A file is put back only when all it says is in Git: it is missing
 * and nothing stands in its place, or it is an incoming version or a cut-off beginning of one. Git itself writes only
 * where nothing is, never with `-f`. Callers hold the commit lock.
 *
 * After a kill, a file that is missing or cut short may also be one the person deleted or shortened since. It is put back
 * all the same, because committing a cut-off file deletes text, but gbrain says so, and a commit that names it is refused
 * once instead of finding nothing to commit.
 */
import { existsSync, lstatSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { gitChildEnv } from '../git-env.ts';
import { GIT_ENV } from '../git-transport.ts';
import { noLazyFetchEnv } from '../hardened-git.ts';
import { opError } from '../ops/contract.ts';
import { sha256 } from '../persistence/digest.ts';
import { hashFile } from '../persistence/large-file.ts';
import { checkoutOf, placeOf, swapFile } from '../replace-file.ts';
import { execFileSync } from '../spawn.ts';
import { git } from './git-run.ts';
import { absGitPath, assertIndexFree } from './index-restore.ts';
import { validGitDir } from './skipped-paths.ts';
import { forgetWritten, isUpdateUnfinished, rememberWritten, UNFINISHED_NOTE, writtenSinceStop } from './written-since-stop.ts';

/**
 * A move from commit `from` to `to`; `own`: incoming files that already differed from `from` when it started; `gone`: those
 * the person had deleted, which Git writes again all the same. `waiting`: gbrain has looked since Git stopped, and only
 * these may still be left of it (not back yet, or nothing could say what they hold); any other change is the person's.
 */
interface Move { from: string; to: string; own: string[]; gone?: string[]; waiting?: string[] }
/** `staged`: the index does not hold what HEAD does. `arriving`: the file's name in the incoming commit, when the disk takes it for the same file (`notes.md`, `Notes.md`). `blob`: what that commit holds there. `unnamed`: the file is here, but its name is not UTF-8, so gbrain can't open it. */
interface Changed { path: string; added: boolean; removed: boolean; staged: boolean; missing: boolean; blob: string; unnamed: boolean; arriving?: string }
/** A file gbrain may put back, and the stat of the copy it read (null: there was none). */
interface Leftover extends Changed { read: Stat | null; sha: string | null; /** The person may have shortened it, or deleted it. */ unsure: boolean }
type Stat = NonNullable<ReturnType<typeof statHere>>;

const lines = (out: string) => out.split('\0').filter(Boolean);
/** The commit that is checked out. In a clone of an empty repository that is none yet, and Git's empty tree stands for it. */
const head = (top: string) => git(top, ['rev-parse', '--verify', '--quiet', 'HEAD']).stdout.trim() || nothing(top);
const nothing = (top: string) => git(top, ['hash-object', '-t', 'tree', '--stdin']).stdout.trim();
const topOf = (root: string) => git(root, ['rev-parse', '--show-toplevel']).stdout.replace(/\r?\n$/, '') || root;
const statAt = (top: string, path: string) => { try { return lstatSync(join(top, path), { throwIfNoEntry: false, bigint: true }) ?? null; } catch { return null; } }; // silent-read-ok: a file stands where a folder of the path would be
/** Whether a file or a link stands where one of `path`'s folders would be. Git never looks behind a link. */
function inTheWay(top: string, path: string): boolean {
  const folders = path.split('/').slice(0, -1);
  for (let i = 1; i <= folders.length; i++) { const at = statAt(top, folders.slice(0, i).join('/')); if (!at) return false; if (!at.isDirectory()) return true; }
  return false;
}
const statHere = (top: string, path: string) => inTheWay(top, path) ? null : statAt(top, path);
/** A folder is never an incoming file. */
const there = (top: string, path: string) => statHere(top, path)?.isDirectory() === false;
const sameCopy = (a: Stat | null, b: Stat | null) => a === null || b === null ? a === b : a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** Nothing stands at `path`, and no file or link stands where one of its folders would be. */
const free = (top: string, path: string) => !inTheWay(top, path) && statAt(top, path) === null;

/** The files that differ between two commits and whose copy here is not the one `from` holds. Null when Git can't say. */
function changedHere(top: string, from: string, to: string): Changed[] | null {
  const moved = git(top, ['diff-tree', '-r', '-z', '--raw', '--no-abbrev', '--no-renames', from, to]);
  // As long as the move itself may take: after a folder was copied, Git reads every file in it again.
  const now = git(top, ['status', '--porcelain', '-z', '--no-renames', '-uno'], { timeoutMs: 300_000 });
  if (moved.code !== 0 || now.code !== 0) return null;
  const diff = lines(moved.stdout), what = (i: number) => diff[i]!.split(' ') as [string, string, string, string, string];
  let untracked: Set<string> | undefined;
  const isUnnamed = (path: string) => path.includes('\uFFFD') && statAt(top, path) === null;
  const hides = (path: string) => (untracked ??= new Set(lines(git(top, ['ls-files', '-z', '--others']).stdout))).has(path);
  const state = new Map(lines(now.stdout).map(entry => [entry.slice(3), entry.slice(0, 2)]));
  const gone = new Map<string, string>(), renamed = new Map<string, string>(), changed: Changed[] = [];
  for (let i = 0; i + 1 < diff.length; i += 2) if (what(i)[4] === 'D') gone.set(diff[i + 1]!.toLowerCase(), diff[i + 1]!);
  for (let i = 0; i + 1 < diff.length; i += 2) {
    const path = diff[i + 1]!, [, , , blob, kind] = what(i), added = kind === 'A', here = state.get(path);
    // On a disk that ignores case, `Notes.md` of a rename is the file `notes.md` that is here already.
    const old = added && here === undefined ? gone.get(path.toLowerCase()) : undefined;
    if (old !== undefined && sameCopy(statHere(top, old), statHere(top, path))) { renamed.set(old, path); continue; }
    const unnamed = isUnnamed(path) && (here === undefined ? added && hides(path) : here !== ' D');
    if (added ? here !== undefined || unnamed || there(top, path) : here !== undefined) changed.push({ path, added, removed: kind === 'D', staged: here !== undefined && (added || here[0] !== ' '), missing: here === ' D', blob, unnamed });
  }
  return changed.map(file => renamed.has(file.path) ? { ...file, arriving: renamed.get(file.path)! } : file);
}

/** What `commit` holds for `path`: as Git stores it, then as a checkout writes it (line endings and filters). Nothing is fetched. `env`: an object store of the caller's own. */
export function* versions(top: string, commit: string, path: string, env: NodeJS.ProcessEnv = {}): Generator<Buffer> {
  for (const how of ['blob', '--filters']) {
    try {
      yield execFileSync('git', ['-C', top, 'cat-file', how, `${commit}:${path}`], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: Infinity, env: gitChildEnv({ ...GIT_ENV, ...noLazyFetchEnv(), ...env }) }) as Buffer;
    } catch { // silent-read-ok: not in that commit, not on this disk, or its filter fails; a file nothing vouches for is left alone
    }
  }
}

/** The version of `path` in `commit` that `file` is, or is the cut-off beginning of. */
function versionOf(file: Buffer, top: string, commit: string, path: string): Buffer | null {
  for (const whole of versions(top, commit, path)) if (file.length <= whole.length && whole.subarray(0, file.length).equals(file)) return whole;
  return null;
}

/** Those of `files` that hold all the incoming commit does. Git compares them in one go and reads a large attachment in pieces; what it can't compare is compared by its text. */
function arrivedWhole(top: string, files: Changed[]): Set<string> {
  const plain = files.filter(file => !file.removed && !/^"|[\r\n]/.test(file.path) && statHere(top, file.path)?.isFile());
  const hashed = plain.length ? git(top, ['hash-object', '--stdin-paths'], { input: plain.map(file => `${file.arriving ?? file.path}\n`).join(''), timeoutMs: 300_000, returnStopped: true }) : null;
  const blobs = hashed?.code === 0 ? hashed.stdout.split('\n') : [];
  return new Set(plain.filter((file, i) => blobs[i] === file.blob).map(file => file.path));
}

function bytesHere(top: string, path: string, at: Stat): Buffer | null {
  try { return at.isSymbolicLink() ? Buffer.from(readlinkSync(join(top, path))) : at.isFile() ? readFileSync(join(top, path)) : null; } catch { return null; } // silent-read-ok: a file that cannot be read is left alone
}

function hashHere(top: string, path: string): string | null {
  try { return hashFile(join(top, path)); } catch { return null; } // silent-read-ok: a file that cannot be read is left alone
}

/**
 * Of `files`, those that are missing or whose whole content Git has, as `inGit` judges the bytes here. A staged one never
 * is: Git writes the index after the last file, and a move keeps what is staged as it arrives without writing the file.
 */
function leftovers(top: string, files: Changed[], inGit: (held: Buffer, file: Changed) => 'sure' | 'unsure' | false): Leftover[] {
  const seen = new Map(files.map(file => [file.path, statHere(top, file.path)])), here = files.filter(file => !file.staged && !file.missing && seen.get(file.path)?.isFile());
  // Before Git compares them: text written after that has another hash, and is never taken for Git's.
  const hashes = new Map(here.map(file => [file.path, hashHere(top, file.path)])), whole = arrivedWhole(top, here.filter(file => hashes.get(file.path)));
  return files.flatMap((file): Leftover[] => {
    if (file.staged) return [];
    if (file.missing) return [{ ...file, read: null, sha: null, unsure: !file.removed }];
    const read = seen.get(file.path)!;
    if (read && whole.has(file.path)) return [{ ...file, read, sha: hashes.get(file.path)!, unsure: false }];
    const held = read && bytesHere(top, file.path, read), says = held && inGit(held, file);
    return says ? [{ ...file, read, sha: sha256(held!), unsure: says === 'unsure' }] : [];
  });
}

/** Where the note of a move is. Every sync asks, so a folder that has its own `.git` is read without starting Git. */
function noteAt(root: string): string {
  const own = validGitDir(join(root, '.git'));
  return own ? join(own, UNFINISHED_NOTE) : absGitPath(root, UNFINISHED_NOTE);
}

function readNote(root: string): Move | null {
  try {
    const note = JSON.parse(readFileSync(noteAt(root), 'utf8')) as Move;
    return typeof note.from === 'string' && typeof note.to === 'string' && Array.isArray(note.own) ? note : null;
  } catch { return null; } // silent-read-ok: no note, or a damaged one: nothing is put back
}

function writeNote(root: string, move: Move): void {
  const note = noteAt(root), staged = `${note}.${process.pid}`;
  try { writeFileSync(staged, JSON.stringify(move), { mode: 0o600, flush: true }); renameSync(staged, note); } catch (error) { rmSync(staged, { force: true }); throw error; }
}

const dropNote = (root: string) => { rmSync(noteAt(root), { force: true }); forgetWritten(dirname(noteAt(root))); };

/** Put these files back as HEAD has them, except `gone` ones, which only go; those Git could not write (the disk is still full, the filter still fails) are returned. */
function putBack(top: string, files: Leftover[], gone: Set<string>): string[] {
  for (const file of files) {
    if (!file.read || !sameCopy(file.read, statHere(top, file.path))) continue; // written since it was read: not Git's leftover
    swapFile(join(top, file.path), null, file.sha);
    for (let dir = dirname(file.path); file.added && dir !== '.'; dir = dirname(dir)) try { rmdirSync(join(top, dir)); } catch { break; }
  }
  // Without `-u`, so that it needs no lock: a git that locks the index only now cannot leave these files missing.
  const write = (paths: string[]) => {
    const written = git(top, ['checkout-index', '-q', '-z', '--stdin'], { timeoutMs: 120_000, input: paths.map(path => `${path}\0`).join('') }).code === 0;
    git(top, ['update-index', '-q', '--refresh']);
    return written;
  };
  const kept = files.filter(file => !file.added && !gone.has(file.path) && free(top, file.path)).map(file => file.path);
  if (!kept.length || write(kept)) return [];
  const at = head(top);
  return kept.filter(path => {
    const read = statHere(top, path), held = read && bytesHere(top, path, read);
    if (held) { // written by the attempt that failed, whole or cut short, or by somebody since
      const whole = versionOf(held, top, at, path);
      if (!whole || whole.length === held.length) return false;
      swapFile(join(top, path), null, sha256(held));
    }
    return !write([path]);
  });
}

/**
 * Whether `move` may still have leftovers here. A commit made in between (of files the move did not touch) leaves the rest
 * as unfinished as it was. One that has the incoming commit in its history means that the move is over, and what stands
 * here since then is the person's. A move back to an older commit has that one in its history from the start, and is over
 * once the commit it left is gone from there.
 */
function isOpen(top: string, move: Move, at: string): boolean {
  const within = (one: string, other: string) => one === other || one === nothing(top) || git(top, ['merge-base', '--is-ancestor', one, other]).code === 0;
  return git(top, ['cat-file', '-e', `${move.to}^{commit}`]).code === 0 && within(move.from, at) && (!within(move.to, at) || within(move.to, move.from));
}

const unsureOf = (files: Leftover[], left: string[]) => files.filter(file => file.unsure && !left.includes(file.path)).map(file => file.path);

/** Undo `move`, which did not finish. Returns the files that are still not back, or null when Git can't say what changed here. Files that a commit changed since are not its leftovers. */
function undo(root: string, top: string, move: Move, mine: (path: string) => boolean = () => false, attempt = 0): { put: number; left: string[]; unsure: string[] } | null {
  const at = head(top);
  if (!isOpen(top, move, at)) { dropNote(root); return { put: 0, left: [], unsure: [] }; }
  // A Git that outlived its gbrain still writes, and holds the index lock until its last file: wait for it, then look.
  assertIndexFree(top, 'putting files back');
  const changed = changedHere(top, move.from, move.to);
  if (!changed) return null;
  const since = at === move.from ? null : git(top, ['log', '-m', '-z', '--format=', '--name-only', '--no-renames', '--root', move.from === nothing(top) ? at : `${move.from}..${at}`]);
  if (since && since.code !== 0) return null;
  const own = new Set(move.own), gone = new Set(move.gone), waiting = move.waiting && new Set(move.waiting), committed = new Set(lines(since?.stdout ?? ''));
  const written = writtenSinceStop(dirname(noteAt(root))), stillGbrains = (path: string) => written.has(path) && (statHere(top, path) ? hashHere(top, path) : null) === written.get(path);
  const maybe = (file: Changed) => waiting ? waiting.has(file.path) : gone.has(file.path) ? !file.missing : !own.has(file.path);
  const open = changed.filter(file => maybe(file) && !committed.has(file.path) && !mine(file.path) && !stillGbrains(file.path)), unnamed = open.filter(file => file.unnamed).map(file => file.path);
  const gits = leftovers(top, open.filter(file => !file.unnamed),
    (held, file) => {
      const arriving = versionOf(held, top, move.to, file.arriving ?? file.path);
      return arriving?.length === held.length ? 'sure' : (arriving ?? versionOf(held, top, move.from, file.path)) !== null && 'unsure';
    });
  // A Git that started or ended meanwhile: what was read may not hold any more, nor that the move is still open.
  if (head(top) !== at || gits.length && existsSync(absGitPath(top, 'index.lock'))) {
    if (attempt < 5) return undo(root, top, move, mine, attempt + 1);
    throw opError('git_index_locked', `Another git process kept changing ${top} while gbrain looked at what an earlier update left there. Nothing was changed.`, 'Retry when it is done.', { retryable: true });
  }
  const back = gits.length ? putBack(top, gits, gone) : [], left = [...back, ...unnamed], done = new Set(gits.map(file => file.path).filter(path => !back.includes(path)));
  const still = open.map(file => file.path).filter(path => !done.has(path));
  if (!left.length) dropNote(root);
  else if (!waiting || still.length < waiting.size) try { // Git has stopped, so what does not differ now is none of its leftovers later
    writeNote(root, { from: move.from, to: move.to, own: [], waiting: still });
  } catch { /* silent-read-ok: no room; the old note stays, and is asked again */ }
  return { put: gits.length - back.length, left, unsure: unsureOf(gits.filter(file => !gone.has(file.path)), left) };
}

/**
 * Put back what an earlier move that stopped left behind; returns files still missing or cut because they cannot be
 * written now. Only a move that gbrain noted: without a note nothing tells its leftovers from the person's own copies.
 * `mine`: files gbrain itself wrote just now, which are left alone. `unsure` hears which files the person may have
 * shortened or deleted since; without it they are named on stderr.
 */
export function undoUnfinishedMove(root: string, opts: { mine?: (path: string) => boolean; unsure?: (paths: string[]) => void } = {}): string[] {
  const note = readNote(root);
  if (!note) return [];
  const top = topOf(root), undone = undo(root, top, note, opts.mine);
  if (!undone) throw cannotSay(top);
  const { left, unsure } = undone;
  if (unsure.length) (opts.unsure ?? (paths => { process.stderr.write(`[gbrain] ${wasPutBack(top, paths)} ${ifYours(paths)}\n`); }))(unsure);
  return left;
}

const named = (paths: string[]) => paths.length > 20 ? `${paths.slice(0, 20).join(', ')} and ${paths.length - 20} more` : paths.join(', ');
const wasPutBack = (top: string, paths: string[]) => `An earlier update of ${top} was stopped, and ${named(paths)} ${paths.length === 1 ? 'was' : 'were'} missing or cut short here. gbrain put ${paths.length === 1 ? 'it' : 'them'} back as before that update.`;
const ifYours = (paths: string[]) => `If you shortened or deleted ${paths.length === 1 ? 'it' : 'one of them'} yourself since then, do that again: now it is kept.`;

/** The next step stands in the message: the command line prints a general one for `storage_error` in place of `suggestion`. */
const stopped = (what: string, next: string) => opError('storage_error', `${what} ${next}`, next);

const cutShort = (top: string, paths: string[]) => {
  const one = paths.length === 1, unnamed = paths.some(path => path.includes('\uFFFD'));
  return stopped(`An earlier update of ${top} stopped while it wrote ${named(paths)}, and ${unnamed ? 'gbrain' : 'Git still'} cannot write ${one ? 'it' : 'them'}. Nothing was changed.`,
    `${unnamed ? `A name with \uFFFD is not UTF-8, so gbrain cannot put that file back. In ${top}, git checkout HEAD -- <file> does it for a file that HEAD has; delete one that is new here.` : 'Make room on the disk (or fix what keeps Git from writing there).'} Then run the same command again. Do not commit ${one ? 'this file: it is' : 'these files: they are'} incomplete here, and the whole text is in Git.`);
};

const cannotSay = (top: string) => stopped(`An earlier update of ${top} stopped part-way, and Git can't say which files it left incomplete: ${git(top, ['status', '--porcelain', '-uno']).stderr.trim().split('\n')[0]} Nothing was changed.`,
  `Run git status in ${top}, fix what it complains about, then run the same command again.`);

/** Before a commit: put back what a stopped move left, so its cut-off files are never published as the person's edits. `written`: those gbrain itself has just written or deleted, so they stay. */
export function assertNoneCutShort(root: string, paths: string[], written: readonly string[] = []): void {
  const within = (names: readonly string[]) => (path: string) => names.some(named => named === '' || named === '.' || path === named || path.startsWith(`${named}/`)), asked = within(paths);
  let unsure: string[] = [];
  const left = undoUnfinishedMove(root, { mine: within(written), unsure: put => { unsure = put; } }).filter(asked);
  if (left.length) throw cutShort(topOf(root), left);
  if (!unsure.length) return;
  const top = topOf(root), mine = unsure.filter(asked);
  if (!mine.length) { process.stderr.write(`[gbrain] ${wasPutBack(top, unsure)} ${ifYours(unsure)}\n`); return; }
  throw stopped(`${wasPutBack(top, mine)} Nothing was committed.`, `${ifYours(mine)} Then run the same command again.`);
}

/** These files hold what gbrain wrote, also where it did so without `replaceFile`. */
export function keepWritten(root: string, paths: string[]): void {
  if (!hasUnfinishedMove(root)) return;
  const top = topOf(root);
  for (const path of paths) rememberWritten(dirname(noteAt(root)), path, () => statHere(top, path) ? hashHere(top, path) : null);
}

/** Before gbrain adds something to a note: while an unfinished update could still be put back, refuse one that it may have left missing or cut short. */
export function assertWholeNote(note: string): void {
  const file = placeOf(note), at = checkoutOf(file), move = at && isUpdateUnfinished(at.git) ? readNote(at.top) : null;
  if (!at || !move) return;
  const path = relative(at.top, file).split(sep).join('/');
  if (move.waiting ? !move.waiting.includes(path) : move.own.includes(path)) return;
  const moved = git(at.top, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', move.from, move.to]);
  if (moved.code === 0 && !lines(moved.stdout).includes(path) || !isOpen(at.top, move, head(at.top))) return;
  const read = statHere(at.top, path), held = read && bytesHere(at.top, path, read);
  if (held && (writtenSinceStop(at.git).get(path) === sha256(held) || [move.from, move.to].some(commit => [...versions(at.top, commit, path)].some(whole => whole.equals(held))))) return;
  throw stopped(`An earlier update of ${at.top} stopped part-way, and gbrain can't say whether ${path} is whole here. Nothing was changed.`, `Run git status in ${at.top}, fix what it complains about, then run the same command again.`);
}

export const hasUnfinishedMove = (root: string) => existsSync(noteAt(root));

/** Put back what an earlier move left, or refuse: nothing that reads the checkout may take a file that is still cut short or missing for an edit. */
export function clearUnfinished(root: string, reads: (path: string) => boolean = () => true): void {
  const left = undoUnfinishedMove(root).filter(reads);
  if (left.length) throw cutShort(topOf(root), left);
}

/** What an unfinished move left, in the words of a refusal. */
export interface Unfinished { message: string }

/**
 * Before a move to `target`: undo an earlier one that stopped, and note this one. Call the result once the move has
 * returned. It is null when the move finished or Git refused it before it wrote anything; otherwise it says what was put back.
 */
export function startMove(root: string, target: string): () => Unfinished | null {
  const left = undoUnfinishedMove(root);
  const top = topOf(root), from = head(top), to = git(top, ['rev-parse', '--verify', '--quiet', `${target}^{commit}`]).stdout.trim();
  const moves = Boolean(from && to && from !== to);
  // A missing file that this move writes or removes is no trouble. Any other would stay missing, with nothing to say so.
  const written = new Set(moves && left.length ? lines(git(top, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to]).stdout) : []);
  const cut = left.filter(path => there(top, path) || moves && !written.has(path));
  if (cut.length) throw cutShort(top, cut);
  const changed = moves && changedHere(top, from, to);
  if (!changed) return () => null;
  const waiting = new Set([...left, ...readNote(root)?.waiting ?? []]), mine = changed.filter(file => !waiting.has(file.path)), deleted = (file: Changed) => file.missing && !file.removed;
  const move: Move = { from, to, own: mine.filter(file => !deleted(file)).map(file => file.path), gone: mine.filter(deleted).map(file => file.path) };
  try { writeNote(root, move); forgetWritten(dirname(noteAt(root))); } catch (error) {
    throw stopped(`gbrain could not write in the Git folder of ${top} (${(error as Error).message}), so it did not start to update the files there. Nothing was changed.`,
      'Make room on the disk (or fix what keeps gbrain from writing there), then run the same command again.');
  }
  return () => {
    if (head(top) !== from) { dropNote(root); return null; }
    let undone: ReturnType<typeof undo>;
    try { undone = undo(root, top, move); } catch (error) { return { message: `${(error as Error).message} The next update puts back what this one had written.` }; }
    if (!undone) return { message: `Git stopped while it wrote the incoming files, and now it can't say which. Run git status in ${top} and fix what it complains about; the next update then puts the files back.` };
    const { put, left: still } = undone;
    if (!put && !still.length) return null;
    return { message: still.length
      ? `Git stopped while it wrote the incoming files, and ${named(still)} could not be put back yet; the next update does that. Do not commit ${still.length === 1 ? 'it' : 'them'}: the whole text is in Git.`
      : 'Git stopped while it wrote the incoming files. Those already written were put back, so the checkout is as it was.' };
  };
}
