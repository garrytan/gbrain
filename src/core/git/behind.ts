/**
 * What an owner is told about a checkout that stays behind its remote: how far, since when, which file is in the way of
 * the move and the next step for each, and, once it has lasted for hours, a question their agent passes on. Reading only:
 * no file, index entry or object of the checkout is written.
 */
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cliRenderContext, noticeBlock, renderNotice, shellQuote, type Action, type Notice } from '../agent-output.ts';
import { behindTarget, blockedNextStep, entriesAt, holdsVersion, nameFiles, noteLevel, occupiedAt, ownFilter, staysBehind, topOf, upstreamRef, wouldBlock, type Behind, type BlockedFiles } from './fast-forward.ts';
import { GIT_READ_ENV, literalPathspecs } from '../git-env.ts';
import { noLazyFetchEnv } from '../hardened-git.ts';
import { git, gitOk } from './git-run.ts';
import { absGitPath } from './index-restore.ts';
import { mergeTrees } from './merge-trees.ts';
import { credentialRefusal } from './push-credential.ts';
import { ownRemoteTransportFlags } from '../git-transport.ts';

const HOUR_MS = 3_600_000;
/** Unattended runs leave a checkout with local edits alone until it has been behind this long; then they move it past every file they don't have to change. */
export const CATCH_UP_MS = HOUR_MS;
/** From here on, files in the way are the user's to decide: the lag comes with a question. */
export const BEHIND_ASK_MS = 6 * HOUR_MS;
/** No checkout should be behind longer than this without somebody knowing. */
export const BEHIND_LIMIT_MS = 12 * HOUR_MS;

/**
 * Why a file is in the way. `untracked`: on this machine only. `merges`: its local edits merge with the incoming version.
 * `conflicts`: both changed the same lines. `removed_upstream`: edited here, gone on the remote. `removed_here`: deleted
 * here, changed on the remote. `staged`: what is staged for it is neither what is on disk nor what was last committed, so one
 * of the two is lost unless somebody looks. `added`: staged here and in no commit yet, so the file is the only copy. `filtered`:
 * a Git filter leaves part of it out of commits. `edited`: edited here, and whether it merges could not be worked out.
 */
export type BlockKind = 'untracked' | 'staged' | 'added' | 'filtered' | 'merges' | 'conflicts' | 'removed_upstream' | 'removed_here' | 'edited';
export interface Blocking { path: string; kind: BlockKind; next: string }
/** What a result says about a checkout that did not move. */
export interface Lag { behind: Behind; blocked_files?: BlockedFiles; blocking?: Blocking[]; notices?: Notice[] }

const KINDS: readonly BlockKind[] = ['merges', 'conflicts', 'removed_upstream', 'removed_here', 'staged', 'filtered', 'added', 'edited', 'untracked'];
const isGone = (path: string) => { try { lstatSync(path); return false; } catch { return true; } };

/** Those of `paths` whose local version and the incoming one cannot be merged, and those a commit would not hold whole, tried with an index and an object store of their own; null when git could not say. */
function tryCommit(top: string, paths: string[], target: string): { conflicts: Set<string>; partly: Set<string> } | null {
  let dir = '';
  try {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-behind-'));
    mkdirSync(join(dir, 'objects'));
    const objects = { GIT_OBJECT_DIRECTORY: join(dir, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: absGitPath(top, 'objects'), ...noLazyFetchEnv() }; // a partial clone would download what it left out
    const env = { ...objects, GIT_INDEX_FILE: join(dir, 'index') };
    gitOk(top, ['read-tree', 'HEAD'], 'read-tree', { env });
    gitOk(top, ['update-index', '--add', '--remove', '-z', '--stdin'], 'update-index', { env, input: paths.map(p => `${p}\0`).join('') });
    const tree = gitOk(top, ['write-tree', '--missing-ok'], 'write-tree', { env });
    const edits = gitOk(top, ['-c', 'user.name=gbrain', '-c', 'user.email=gbrain@localhost', 'commit-tree', '--no-gpg-sign', tree, '-p', 'HEAD', '-m', 'local edits'], 'commit-tree', { env });
    return { conflicts: new Set(mergeTrees(top, edits, target, undefined, objects).conflicts),
      partly: new Set(ownFilter(top, paths).filter(p => !holdsVersion(top, edits, p, false, objects))) };
  } catch {
    return null;
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}

/** A path as git's own commands take it: one with a wildcard in its name would match other files too. */
const literal = (path: string) => /[*?[\\]|^:/.test(path) ? literalPathspecs([path])[0]! : path;

/** The next step for files of one kind, as full sentences. With more than 3 files the command has FILE where each name goes. */
function nextStep(top: string, kind: BlockKind, paths: string[]): string {
  const one = paths.length === 1, it = one ? 'it' : 'them';
  const some = paths.length > 3 ? [] : paths, rest = paths.length > 3 ? ' FILE' : '';
  const commit = `${shellQuote(['gbrain', 'git', 'commit-push', '--path', top, '-m', 'Local edits', '--', ...some])}${rest}`;
  const discard = `${shellQuote(['git', '-C', top, 'restore', '--source=HEAD', '--staged', '--worktree', '--', ...some.map(literal)])}${rest}`;
  const choose = (side: string) => `gbrain then stops and prints a command; in it, put ${side}`;
  const copy = `Copy ${it} somewhere else first`;
  switch (kind) {
    case 'untracked': return `Move or rename ${nameFiles(paths)}, or delete ${it} if you do not need ${it}; the incoming ${one ? 'file then takes' : 'files then take'} that path.`;
    case 'merges': return `Commit ${it} (${commit}), or throw the local edits away (${discard}).`;
    case 'edited': return `${copy}: gbrain could not check whether a commit keeps all of ${it}. Then commit ${it} (${commit}), or throw the local edits away (${discard}).`;
    case 'filtered': return `${copy}: a Git filter leaves part of ${it} out of commits, and the version from Git then replaces the ${one ? 'file' : 'files'} here. Then commit ${it} (${commit}), or throw the local edits away (${discard}).`;
    case 'added': return `No commit holds ${it} yet. To keep both versions, give ${one ? 'this one' : 'each of these'} another name or folder (${shellQuote(['git', '-C', top, 'mv', '--', ...(one ? some : [])])}${one ? '' : ' FILE'} NEW-NAME); the incoming ${one ? 'file then takes its' : 'files then take their'} place. To decide between them, commit ${it} (${commit}); ${choose('"ours" for the version on this machine or "theirs" for the remote\'s')}.`;
    case 'staged': return `Compare the two versions first (${shellQuote(['git', '-C', top, 'diff', '--', ...some.map(literal)])}${rest} shows what the file on disk changes in the staged one), and save both elsewhere: copy the file on disk, and write the staged one into a folder beside the checkout (${shellQuote(['git', '-C', top, 'checkout-index', `--prefix=${top}-staged/`, '--', ...some])}${rest}). Then commit ${it} (${commit}), which saves the version on disk and drops the staged one.`;
    case 'conflicts': return `Commit ${it} (${commit}); ${choose('"ours" to keep the version on this machine or "theirs" to take the remote\'s')}. Or throw the local edits away (${discard}).`;
    case 'removed_upstream': return `To keep ${it}, commit ${it} (${commit}); ${choose('"ours"')}. To let ${it} go, throw the local edits away (${discard}).`;
    case 'removed_here': return `To keep ${it} deleted, commit that (${commit}); ${choose('"ours"')}. To get the remote's version, bring ${it} back (${discard}).`;
  }
}

const WHAT: Record<BlockKind, [string, string]> = {
  untracked: ['file exists only on this machine, where the incoming commits hold another version', 'files exist only on this machine, where the incoming commits hold other versions'],
  merges: ['file has local edits that merge with the incoming version', 'files have local edits that merge with the incoming versions'],
  conflicts: ['file was changed here and on the remote in the same place', 'files were changed here and on the remote in the same place'],
  removed_upstream: ['file was edited here and removed on the remote', 'files were edited here and removed on the remote'],
  removed_here: ['file was deleted here and changed on the remote', 'files were deleted here and changed on the remote'],
  staged: ['file has another version staged than the one on disk', 'files have another version staged than the one on disk'],
  filtered: ['file has text that a Git filter leaves out of commits, so saving it to the remote does not keep that text', 'files have text that a Git filter leaves out of commits, so saving them to the remote does not keep that text'],
  added: ['file was added here and is in no commit yet, at a path the incoming commits use too', 'files were added here and are in no commit yet, at paths the incoming commits use too'],
  edited: ['file has local edits', 'files have local edits'],
};

const countOf = (kind: BlockKind, n: number) => `${n} ${WHAT[kind][n === 1 ? 0 : 1]}`;
/** How many files of each kind are in the way, without their names. */
export const blockingCounts = (blocking: Blocking[]): string[] =>
  KINDS.flatMap(kind => { const n = blocking.filter(b => b.kind === kind).length; return n ? [`${countOf(kind, n)}.`] : []; });

/** Each file in the way of a move to `target`, with the reason and the next step for that file alone. */
export function explainBlocked(root: string, blocked: BlockedFiles, target: string): Blocking[] {
  const top = topOf(root);
  const incoming = entriesAt(top, target, blocked.edited);
  const changed = (...args: string[]) => new Set(gitOk(top, ['diff', ...args, '--name-only', '-z', '--no-renames'], 'diff', { env: GIT_READ_ENV }).split('\0'));
  const onDisk = changed(), inIndex = changed('--cached', 'HEAD'), staged = changed('--cached', '--diff-filter=d', 'HEAD');
  const swapped = new Map(blocked.edited.flatMap(p => { const at = occupiedAt(top, p); return at && !staged.has(p) && (at !== p || lstatSync(join(top, p)).isDirectory()) ? [[p, at] as const] : []; }));
  const edited = blocked.edited.filter(p => !swapped.has(p)), local = [...new Set([...blocked.local_only, ...swapped.values()])];
  const contested = edited.filter(p => incoming.has(p) && !isGone(join(top, p)));
  const tried = contested.length ? tryCommit(top, contested, target) : null, committed = entriesAt(top, 'HEAD', edited);
  const kindOf = (p: string): BlockKind => onDisk.has(p) && inIndex.has(p) ? 'staged' : isGone(join(top, p)) ? 'removed_here' : !incoming.has(p) ? (committed.has(p) ? 'removed_upstream' : 'added') : tried?.partly.has(p) ? 'filtered' : !committed.has(p) ? 'added' : !tried ? 'edited' : tried.conflicts.has(p) ? 'conflicts' : 'merges';
  return [...edited.map(path => ({ path, kind: kindOf(path) })), ...local.map(path => ({ path, kind: 'untracked' as const }))]
    .map(({ path, kind }) => ({ path, kind, next: nextStep(top, kind, [path]) }));
}

/** The files in the way, one line for each kind: how many, which (the first 20) and the next step. */
export function blockingLines(root: string, blocking: Blocking[]): string[] {
  const top = topOf(root);
  return KINDS.flatMap(kind => {
    const paths = blocking.filter(b => b.kind === kind).map(b => b.path);
    return paths.length ? [`${countOf(kind, paths.length)}: ${nameFiles(paths)}. ${nextStep(top, kind, paths)}`] : [];
  });
}

export const ageMs = (behind: Behind, now = Date.now()): number => {
  const at = behind.missing_since ?? behind.since;
  return at ? Math.max(0, now - Date.parse(at)) : 0;
};
/** "7 hours", "3 days": whole units, rounded down. */
export function ageText(ms: number): string {
  const hours = Math.floor(ms / HOUR_MS), days = Math.floor(hours / 24);
  const [n, unit] = days >= 2 ? [days, 'day'] : hours >= 1 ? [hours, 'hour'] : [Math.floor(ms / 60_000), 'minute'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

/** The step that fits most of the files: commit what can be committed, else look at what differs. */
function blockedFix(top: string, blocking: Blocking[], user_message: string): Action {
  const commit = blocking.filter(b => b.kind === 'merges').map(b => b.path);
  const shared = { ask_user: true as const, consent: [], actor: 'user' as const, requires_exclusive: false, docs: 'docs/guides/shared-checkout-git.md#checkout_behind', user_message,
    verify: { argv: ['gbrain', 'doctor', '--only', 'checkout_lagging', '--json'] } };
  return commit.length && commit.length <= 20
    ? { ...shared, argv: ['gbrain', 'git', 'commit-push', '--path', top, '-m', 'Local edits', '--', ...commit], why: `Commits ${commit.length} ${commit.length === 1 ? 'file' : 'files'} whose local edits merge with the incoming version. Only the user can say whether they should be on the remote.` }
    : { ...shared, argv: ['git', '-C', top, 'status', '--short'], why: 'Read-only: lists what differs here. Only the user can say which version of each file stays.' };
}

/** The question for the user once files have kept a checkout behind for BEHIND_ASK_MS; null before that. */
export function behindNotice(root: string, behind: Behind, blocking: Blocking[], now = Date.now()): Notice | null {
  const age = ageMs(behind, now);
  if (!blocking.length || age < BEHIND_ASK_MS) return null;
  const top = topOf(root), files = `${blocking.length} ${blocking.length === 1 ? 'file' : 'files'}`;
  const late = age >= BEHIND_LIMIT_MS;
  const one = blocking.length === 1;
  const sorted = KINDS.flatMap(kind => {
    const paths = blocking.filter(b => b.kind === kind).map(b => b.path), more = paths.length - 5;
    return paths.length ? [`${countOf(kind, paths.length)} (${paths.slice(0, 5).join(', ')}${more > 0 ? ` and ${more} more` : ''}).`] : [];
  });
  const aside = blocking.some(b => b.kind === 'untracked' || b.kind === 'added') ? ', keep both by giving the one here another name,' : '';
  const user_message = `${late ? `${top} is out of date: it` : `The folder ${top}`} has been missing changes from its remote for ${ageText(age)}${late ? ', and everything that reads it sees old versions' : ''}. It cannot catch up by itself, because gbrain never overwrites a file that was changed here: ${sorted.join(' ')} `
    + `${one ? 'Should I save this change to the remote' : 'For each of them, should I save the change made here to the remote'}${aside || ','} or may I throw it away and take the remote's version?`;
  return { code: 'checkout_behind', kind: 'ask', dedupe_key: top, why: `${top} is ${behind.commits} ${behind.commits === 1 ? 'commit' : 'commits'} behind its remote for ${ageText(age)}${late ? ` (the limit is ${BEHIND_LIMIT_MS / HOUR_MS} hours)` : ''}; ${files} ${blocking.length === 1 ? 'is' : 'are'} in the way.`,
    fix: blockedFix(top, blocking, user_message), user_message };
}

/** What to report for a checkout that did not move to `target` because of `blocked`. */
export function lagOf(root: string, target: string, blocked: BlockedFiles | null): Lag {
  const behind = behindTarget(root, target);
  let blocking: Blocking[] = [];
  try { if (blocked) blocking = explainBlocked(root, blocked, target); } catch { /* the move's own outcome stands; `blocked_files` still names the files */ }
  const notice = behindNotice(root, behind, blocking);
  return { behind, ...(blocking.length ? { blocking } : {}), ...(notice ? { notices: [notice] } : {}) };
}

/** {@link lagOf} without trying the move; null when the checkout is level with `target`. `unread`: git could not say which files are in the way. */
export function lagBehind(root: string, target: string, timeoutMs?: number): (Lag & { unread?: true }) | null {
  if (!behindTarget(root, target).commits) return null;
  try { return lagOf(root, target, wouldBlock(root, target, timeoutMs)); } catch { return { ...lagOf(root, target, null), unread: true }; }
}

/** How far behind the checkout is, each file in the way with its next step, and the command that moves it afterwards. */
export function lagText(root: string, lag: Partial<Lag>, then: string): string {
  const blocking = lag.blocking ?? [];
  const files: BlockedFiles = lag.blocked_files ?? { local_only: blocking.filter(b => b.kind === 'untracked').map(b => b.path), edited: blocking.filter(b => b.kind !== 'untracked').map(b => b.path) };
  const lines = blocking.length ? blockingLines(root, blocking) : [blockedNextStep(files)];
  return [staysBehind(files, lag.behind!), ...lines.map(line => `\n  - ${line}`), `\n${then}`].join('');
}

/** The question for the user, as the CLI prints it. */
export const askText = (notices: Notice[] | undefined): string =>
  (notices ?? []).filter(n => n.code === 'checkout_behind').map(n => `${noticeBlock(renderNotice(n, cliRenderContext()))}\n`).join('');

/** What an agent that just wrote a page should know about a checkout that has been behind for BEHIND_ASK_MS, in one sentence; null before that. */
export function behindWarning(root: string): string | null {
  try {
    const behind = behindTarget(root, '@{u}'), age = ageMs(behind);
    return age < BEHIND_ASK_MS ? null : `checkout_behind: ${root} has been missing ${behind.commits} ${behind.commits === 1 ? 'commit' : 'commits'} from its remote for ${ageText(age)}, so what is read there is old. Run ${shellQuote(['gbrain', 'git', 'commit-push', '--pull', '--path', root])}: it brings the checkout up to date, or names each file in the way with its next step`;
  } catch { return null; }
}

/**
 * Asks the remote for the branch's newest commit, writing nothing. `same`: it is the one last fetched. `moved`: there are
 * changes this machine has not read. `refused`: the host did not accept the credentials. `unreachable`: no answer.
 */
export function remoteState(root: string, timeoutMs: number): 'same' | 'moved' | 'refused' | 'unreachable' | null {
  const branch = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim();
  const setting = (key: string) => git(root, ['config', '--get', `branch.${branch}.${key}`]).stdout.trim();
  const remote = branch && setting('remote'), ref = branch && setting('merge');
  if (!remote || remote === '.' || !ref) return null;
  const asked = git(root, [...ownRemoteTransportFlags(), 'ls-remote', '--quiet', '--', remote, ref], { auth: true, timeoutMs, returnStopped: true });
  if (asked.code !== 0) return credentialRefusal(asked.stderr) || /Authentication failed|could not read (?:Username|Password)|Permission denied \(/i.test(asked.stderr) ? 'refused' : 'unreachable';
  const tip = asked.stdout.split('\n').find(line => line.endsWith(`\t${ref}`))?.split('\t')[0];
  return !tip ? null : tip === git(root, ['rev-parse', '@{u}']).stdout.trim() ? 'same' : 'moved';
}

const fetchedNote = (upstream: string) => `brain-fetched/${upstream}`;
/** Notes a fetch of the remote branch this checkout follows that worked: git leaves no trace of one that brought nothing and wrote no FETCH_HEAD. */
export function noteFetched(root: string): void {
  const upstream = upstreamRef(root);
  if (upstream) try { const file = absGitPath(root, fetchedNote(upstream)); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, ''); } catch { /* best-effort: the age of the last fetch is then read from git's own files */ }
  noteLevel(root, new Date());
}

/** Notes a move that worked: the checkout has what the remote had when it was last read. */
export const noteMoved = (root: string): void => noteLevel(root, lastFetched(root));

/** When the remote branch this checkout follows was last read here, as far as this machine can tell; null when it cannot. */
export function lastFetched(root: string): Date | null {
  const upstream = upstreamRef(root), branch = git(root, ['config', '--get', `branch.${git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).stdout.trim()}.merge`]).stdout.trim().replace(/^refs\/heads\//, '');
  const times = ['FETCH_HEAD', ...(upstream ? [fetchedNote(upstream), `logs/${upstream}`, `logs/${upstream.split('/').slice(0, 3).join('/')}/HEAD`] : [])].flatMap(name => {
    // git empties FETCH_HEAD before it reads the remote, and then lists what it read: without this branch in it, the fetch failed, still runs or was for another branch
    try { const file = absGitPath(root, name), read = name === 'FETCH_HEAD' ? readFileSync(file, 'utf8') : null; return read === '' || (read && branch && !read.includes(`branch '${branch}' of `)) ? [] : [statSync(file).mtimeMs]; } catch { return []; } // silent-read-ok: no such trace, so the time comes from the others, or is unknown
  });
  return times.length ? new Date(Math.max(...times)) : null;
}
