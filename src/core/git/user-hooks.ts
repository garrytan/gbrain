/**
 * The hooks a user put into a brain repository are obeyed where gbrain commits or pushes without `git commit` or a plain
 * `git push` (#295631). Those paths build commits by plumbing and push with an empty hooks directory, so Git itself would
 * run none. Each asks here first: the hook git would run (`core.hooksPath` honored) gets the arguments, input and index it
 * gets from git, and a non-zero exit refuses with `git_hook_refused` and what the hook printed. Only a new
 * save, or the user's own retry, asks it again.
 *
 * Left out are gbrain's own frontmatter check, whose work these paths already do, as long as the file is exactly what
 * gbrain wrote, and on the paths that ran no hook before a file the repository itself tracks: whoever can push there could
 * run code here. A verdict is all a hook gives: a change it makes to the index is dropped.
 */
import { accessSync, chmodSync, closeSync, constants, copyFileSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { atomicStagingPath } from '../atomic-write.ts';
import { execFileBounded } from '../bounded-child-exec.ts';
import { gitChildEnv } from '../git-env.ts';
import { GIT_ENV, GIT_ENV_AUTH } from '../git-transport.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { hashFile } from '../persistence/large-file.ts';
import { execFileSync } from '../spawn.ts';
import { isGeneratedFrontmatterHook } from './frontmatter-hook.ts';

type UserHook = 'pre-commit' | 'pre-merge-commit' | 'pre-push';
export interface HookInput { args?: string[]; stdin?: string; env?: NodeJS.ProcessEnv }
/** One branch update: `sha` goes to `ref`, which holds `tip` ('' for a new branch) at the remote's fetch URL. */
export interface Push { remote: string; branch: string; sha: string; ref: string; tip: string }

/** A commit hook runs while a page write holds its locks; a push holds only the publish lock. */
const TIMEOUT_MS: Record<UserHook, number> = { 'pre-commit': 60_000, 'pre-merge-commit': 60_000, 'pre-push': 300_000 };
/** What `git commit` asks, and exits 1 for when one refuses. */
const COMMIT_HOOKS = ['pre-commit', 'prepare-commit-msg', 'commit-msg'];
const GENERATED_MAX_BYTES = 64 * 1024;
const SAID_MAX_BYTES = 6000;
/** `NOTE` holds the last commit (or staged tree) a hook refused, so work nobody asked for does not bring it to the hook again. */
const NOTE = 'gbrain-hook-refused.json';
const QUERY = ['rev-parse', '--show-toplevel', '--git-path', 'hooks', '--git-path', NOTE];

interface Hook { name: string; path: string; top: string; note: string }

function pick(root: string, listed: string, name: string, own = false): Hook | null {
  const [top, dir, note] = listed.split('\n');
  if (!top || !dir || !note) throw lookupFailed(root, name);
  const path = join(resolve(root, dir), name);
  let size: number;
  try {
    const found = statSync(path);
    if (!found.isFile()) return null;
    size = found.size;
  } catch (error) { // silent-read-ok: a missing file is no hook; anything else stops the write
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null;
    throw lookupFailed(root, name);
  }
  try { accessSync(path, constants.X_OK); } catch { return null; } // silent-read-ok: git passes over a hook it may not execute
  if (!own && name === 'pre-commit' && size <= GENERATED_MAX_BYTES) {
    try { if (isGeneratedFrontmatterHook(readFileSync(path, 'utf8'))) return null; } catch { /* silent-read-ok: a hook gbrain can't read isn't gbrain's own */ }
  }
  return { name, path, top, note: resolve(root, note) };
}

/** Without an answer from git nobody knows whether there is a hook, so nothing is committed or pushed past it. */
const lookupFailed = (root: string, name: string) => opError('git_unavailable', `The hooks folder of ${root} could not be read, so gbrain does not know whether you have a ${name} hook there and stopped.`,
  `Check that git -C ${root} rev-parse --git-path hooks names a folder this user may open, then repeat the write or push.`);

/**
 * Whether a pull can bring or change this hook: the file, or a link on the way to it, is tracked in this repository (any of
 * its worktrees). Names are compared without case, as some disks do. A hook in `.git` or outside the repository never is.
 */
function tracked(root: string, hook: Hook): boolean {
  const git = (at: string, ...args: string[]) => execFileSync('git', ['-C', at, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: 1 << 30, env: gitChildEnv({ ...GIT_ENV }) }).toString();
  const fold = (path: string) => path.normalize('NFC').toLowerCase();
  const place = (at: string): [common: string, prefix: string, top: string] | null => {
    try {
      const [top, common, prefix] = git(at, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--show-prefix').split('\n');
      return [realpathSync(common!), prefix!, top!];
    } catch { return null; } // silent-read-ok: a folder in no working tree holds no tracked file
  };
  try {
    const links: string[] = [];
    for (let at = hook.path; at !== dirname(at); at = dirname(at)) if (lstatSync(at).isSymbolicLink()) links.push(at);
    let common: string | undefined;
    return [realpathSync(hook.path), ...links].some(file => {
      const found = place(dirname(file));
      if (!found) return false;
      common ??= realpathSync(git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir').trim());
      if (found[0] !== common) return false;
      const name = fold(found[1] + basename(file));
      let head = '';
      try { head = git(found[2], 'ls-tree', '-r', '-z', '--name-only', '--full-tree', 'HEAD'); } catch { /* silent-read-ok: no commit yet */ }
      return `${git(found[2], 'ls-files', '-z')}${head}`.split('\0').some(path => fold(path) === name);
    });
  } catch { throw lookupFailed(root, hook.name); }
}

const lookup = async (root: string, name: UserHook, signal?: AbortSignal): Promise<Hook | null> => {
  const listed = await execFileBounded('git', ['-C', root, ...QUERY], { timeout: 20_000, env: gitChildEnv({ ...GIT_ENV }), signal });
  signal?.throwIfAborted();
  if (listed.error) throw lookupFailed(root, name);
  const hook = pick(root, listed.stdout, name);
  return hook && !tracked(root, hook) ? hook : null;
};

function listSync(root: string, name: string): string {
  try { return execFileSync('git', ['-C', root, ...QUERY], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, env: gitChildEnv({ ...GIT_ENV }) }).toString(); }
  catch { throw lookupFailed(root, name); }
}

/**
 * `sh` starts the hook, so one without a `#!` line runs as it does under git; its input comes from a pipe. What it prints
 * goes to a file: however much that is, and whatever the hook leaves running, only its exit decides.
 */
const argv = (hook: Hook, out: string, input: HookInput) => ['-c', 'refs=$1; out=$2; hook=$3; shift 3; printf %s "$refs" | "$hook" "$@" >"$out" 2>&1', 'gbrain', input.stdin ?? '', out, hook.path, ...input.args ?? []];
const options = (hook: Hook, input: HookInput) => ({ cwd: hook.top, timeout: TIMEOUT_MS[hook.name as UserHook],
  env: gitChildEnv({ ...(hook.name === 'pre-push' ? GIT_ENV_AUTH : GIT_ENV), GIT_EDITOR: ':', ...input.env }) });

/** The end of what the hook printed. */
function said(out: string): string {
  let fd: number;
  try { fd = openSync(out, 'r'); } catch { return ''; }
  try {
    const { size } = fstatSync(fd), buffer = Buffer.alloc(Math.min(size, SAID_MAX_BYTES));
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, size - buffer.length)).toString('utf8');
  } finally { closeSync(fd); }
}

export function hookRefusal(root: string, name: string, path: string, printed: string, also = ''): OperationError {
  const push = name === 'pre-push';
  const words = printed.trim().slice(-1500) || 'It printed nothing.';
  return opError('git_hook_refused', `Your ${name} hook (${path}) refused this ${push ? 'push' : 'commit'}: ${words}${also}`,
    `${push ? 'Nothing was pushed, and the commits stay in the checkout.' : 'Nothing was committed.'} gbrain obeys the hooks you set and does not try again by itself. Fix what the hook names, or change the hook, then repeat the ${push ? 'push' : 'write'}.`,
    { detail: `${name}: ${words.slice(0, 300)}`, fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false,
      why: 'The hook is the user\'s own rule for this repository; only the user decides whether the change or the rule gives way.',
      user_message: `Your ${name} hook in ${root} refused gbrain's ${push ? 'push; the commits are kept there' : 'commit'}. It said: ${words.slice(0, 500)} Should the content or the hook change?`,
      verify: { argv: ['git', '-C', root, 'status', '--short', '--branch'] }, docs: 'docs/guides/shared-checkout-git.md#git_hook_refused' } });
}

const timedOut = (hook: Hook) => `It did not finish within ${TIMEOUT_MS[hook.name as UserHook] / 1000} seconds and was stopped.`;

const scratch = () => mkdtempSync(join(tmpdir(), 'gbrain-hook-'));

/** Runs the hook; its words when it refuses, else null. */
async function run(hook: Hook, dir: string, input: HookInput, signal?: AbortSignal): Promise<string | null> {
  const out = join(dir, 'said');
  const { error } = await execFileBounded('sh', argv(hook, out, input), { ...options(hook, input), signal, killTree: true });
  signal?.throwIfAborted();
  return error ? error.killed ? timedOut(hook) : said(out) : null;
}

function runSync(hook: Hook, dir: string, input: HookInput): string | null {
  const out = join(dir, 'said');
  try { execFileSync('sh', argv(hook, out, input), { ...options(hook, input), stdio: 'ignore' }); return null; }
  catch (error) { return (error as { code?: string }).code === 'ETIMEDOUT' ? timedOut(hook) : said(out); }
}

/** Refs that keep page text gbrain replaced while a hook ran: the hook may have written it, or the user in an editor. */
const KEPT_REFS = 'refs/gbrain/hook-kept/';

/** `files` as they are before a hook runs; `putBack` restores the ones changed since, once a ref keeps the other version. */
function kept(root: string, files: string[], dir: string): { putBack: () => string } {
  const copies = files.flatMap((path, i) => {
    try {
      const { mode } = statSync(path), copy = join(dir, `file-${i}`);
      copyFileSync(path, copy, constants.COPYFILE_FICLONE);
      return [{ path, copy, mode }];
    } catch { return []; }
  });
  return { putBack: () => copies.flatMap(({ path, copy, mode }) => {
    const rel = relative(root, path);
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, env: gitChildEnv({ ...GIT_ENV }) }).toString().trim();
    const left = [` While it ran, ${rel} changed; gbrain left the file as it is now.`];
    let now: string | null, other = '';
    try { now = hashFile(path); } catch { return left; }
    if (now !== null && now === hashFile(copy)) return [];
    if (now) try {
      const blob = git('hash-object', '-w', '--no-filters', '--', path);
      git('update-ref', other = `${KEPT_REFS}${blob}`, blob);
    } catch { return left; } // silent-read-ok: a version that can't be kept is not replaced
    const staged = atomicStagingPath(path);
    copyFileSync(copy, staged); chmodSync(staged, mode); renameSync(staged, path);
    return [` While it ran, ${rel} changed; gbrain put the text it was saving back${other ? ` and kept the other version: git cat-file -p ${other}` : ''}.`];
  }).join('') };
}

/**
 * Asks the user's `name` hook of the checkout at `root`, if there is one, about a commit gbrain builds without `git commit`,
 * and throws `git_hook_refused` when it refuses. `prepare` builds the index it reads (`GIT_INDEX_FILE`). `files` are the absolute paths being committed: they stay as gbrain wrote them, whatever the
 * hook does to them, or the page's next save would find a file it doesn't know.
 */
export async function obeyCommitHook(root: string, name: 'pre-commit' | 'pre-merge-commit', files: string[], prepare: () => Promise<HookInput> | HookInput, signal?: AbortSignal): Promise<void> {
  const hook = await lookup(root, name, signal);
  if (!hook) return;
  const dir = scratch();
  try {
    const input = await prepare(), before = kept(root, files, dir);
    let words: string | null;
    try { words = await run(hook, dir, input, signal); } catch (error) { before.putBack(); throw error; }
    const also = before.putBack();
    if (words !== null) throw hookRefusal(root, hook.name, hook.path, words, also);
    if (also) process.stderr.write(`[gbrain] Your ${hook.name} hook in ${root} agreed.${also}\n`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** What git gives a pre-push hook for one URL. */
const pushInput = ({ remote, branch, sha, ref }: Push, url: string, tip: string): HookInput =>
  ({ args: [remote, url], stdin: `refs/heads/${branch} ${sha} ${ref} ${tip || '0'.repeat(sha.length)}\n` });
const urlsOf = (root: string, remote: string) => [['-C', root, 'remote', 'get-url', '--push', '--all', remote], ['-C', root, 'remote', 'get-url', remote]];
const tipAt = (root: string, url: string, ref: string) => ['-C', root, 'ls-remote', '--', url, ref];
/** A push goes to every push URL of the remote (a branch can also name a bare URL as its remote), and git asks the hook for each. One whose branch already holds the commit gets nothing. */
const questions = (push: Push, urls: string[], tips: string[]) => urls.flatMap((url, i) => tips[i] === push.sha ? [] : [pushInput(push, url, tips[i]!)]);
const lines = (text: string) => text.split('\n').filter(Boolean);

/** Asks the user's pre-push hook about `push`, once per URL it goes to, and throws `git_hook_refused` when it refuses. */
export async function obeyPrePush(root: string, push: Push, signal?: AbortSignal): Promise<void> {
  const hook = await lookup(root, 'pre-push', signal);
  if (!hook) return;
  const git = async (args: string[]) => {
    const out = await execFileBounded('git', args, { timeout: 60_000, env: gitChildEnv({ ...GIT_ENV_AUTH }), signal });
    signal?.throwIfAborted();
    return out.error ? '' : out.stdout;
  };
  const [all, fetched] = urlsOf(root, push.remote), from = (await git(fetched!)).trim() || push.remote, listed = lines(await git(all!)), urls = listed.length ? listed : [push.remote];
  const tips: string[] = [];
  for (const url of urls) tips.push(url === from ? push.tip : (await git(tipAt(root, url, push.ref))).split('\t')[0]!.trim());
  const dir = scratch();
  try {
    for (const input of questions(push, urls, tips)) {
      const words = await run(hook, dir, input, signal);
      if (words !== null) throw noted(hook, push.sha, hookRefusal(root, hook.name, hook.path, words));
    }
    agreed(hook, push.sha);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * {@link obeyPrePush} for the synchronous shared-checkout commands. `asked` is the local commit the push started from, when
 * `push.sha` is a merge built on it. With `unattended` a commit the hook already refused stops here without asking it again.
 * `git push` ran a hook the repository tracks on these paths, so it still runs, except with `ownOnly`.
 */
export function obeyPrePushSync(root: string, push: Push, asked = push.sha, unattended = false, ownOnly = false): void {
  const hook = pick(root, listSync(root, 'pre-push'), 'pre-push');
  if (!hook || (ownOnly && tracked(root, hook))) return;
  const git = (args: string[]) => {
    try { return execFileSync('git', args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, env: gitChildEnv({ ...GIT_ENV_AUTH }) }).toString(); } catch { return ''; }
  };
  const [all, fetched] = urlsOf(root, push.remote), from = git(fetched!).trim() || push.remote, listed = lines(git(all!)), urls = listed.length ? listed : [push.remote];
  const tips = urls.map(url => url === from ? push.tip : git(tipAt(root, url, push.ref)).split('\t')[0]!.trim());
  const inputs = questions(push, urls, tips), held = unattended && inputs.length ? refusedBefore(root, asked) : null;
  if (held) throw held;
  const dir = scratch();
  try {
    for (const input of inputs) {
      const words = runSync(hook, dir, input);
      if (words !== null) throw noted(hook, asked, hookRefusal(root, hook.name, hook.path, words));
    }
    agreed(hook, asked);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The refusal behind a failed `git commit`, which ran the hooks itself: it exits 1 when one of them refuses. Null when none is there or it failed otherwise. `tree` is what it was to commit. */
export function commitHookRefusal(root: string, commit: { code: number | null; stdout: string; stderr: string }, tree?: string): OperationError | null {
  if (commit.code !== 1) return null;
  try {
    const listed = listSync(root, 'pre-commit'), there = COMMIT_HOOKS.flatMap(name => pick(root, listed, name, true) ?? []);
    if (!there.length) return null;
    return noted(there[0]!, tree, hookRefusal(root, there.map(h => h.name).join(' or '), there.map(h => h.path).join(', '), `${commit.stderr}\n${commit.stdout}`));
  } catch { return null; } // silent-read-ok: the caller then reports the failed commit itself
}

function noted(hook: Hook, asked: string | undefined, refusal: OperationError): OperationError {
  if (asked) try { writeFileSync(hook.note, `${JSON.stringify({ hook: hook.name, asked, message: refusal.message, suggestion: refusal.suggestion, detail: refusal.detail })}\n`, { mode: 0o600 }); } catch { /* the hook is asked once more */ }
  return refusal;
}

/** The hook now lets `asked` through, so its earlier refusal says nothing any more. */
function agreed(hook: Hook, asked: string): void {
  try { if ((JSON.parse(readFileSync(hook.note, 'utf8')) as { asked?: string }).asked === asked) rmSync(hook.note); } catch { /* silent-read-ok: no note, or one the next refusal replaces */ }
}

/** The refusal of `asked` (a commit to push, or a staged tree) by a hook that is still there. Work nobody asked for stops at it instead of asking the hook again. */
export function refusedBefore(root: string, asked: string): OperationError | null {
  const listed = listSync(root, 'pre-push');
  try {
    const last = JSON.parse(readFileSync(resolve(root, listed.split('\n')[2] ?? ''), 'utf8')) as { hook: string; asked: string; message: string; suggestion?: string; detail?: string };
    if (last.asked !== asked || !pick(root, listed, last.hook, true)) return null;
    return opError('git_hook_refused', last.message, last.suggestion ?? '', last.detail ? { detail: last.detail } : {});
  } catch { return null; } // silent-read-ok: without a readable note the hook is asked once more
}

/** Whether a `git_hook_refused` came from the push, so every later push of the same commits would be refused too. */
export const pushRefused = (code: string | undefined, detail: string | undefined): boolean => code === 'git_hook_refused' && !detail?.startsWith('pre-commit');
