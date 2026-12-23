/**
 * The hooks a user put into a brain repository are obeyed where gbrain commits or pushes without `git commit` or a plain
 * `git push` (#295631). Those paths build commits by plumbing and push with an empty hooks directory, so Git itself would
 * run none. Each asks here first: the hook git would run (`core.hooksPath` honored) gets the arguments, input and index it
 * gets from git, and a non-zero exit refuses with `git_hook_refused` and what the hook printed. Nothing runs it again on
 * its own.
 *
 * Only gbrain's own hooks are left out: the brain-durability post-commit hook, the commit guard and the frontmatter
 * check, whose work these paths already do. A verdict is all a hook gives here: a change it makes to the index is dropped.
 */
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileBounded } from '../bounded-child-exec.ts';
import { gitChildEnv } from '../git-env.ts';
import { GIT_ENV, GIT_ENV_AUTH } from '../git-transport.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { execFileSync } from '../spawn.ts';

export type UserHook = 'pre-commit' | 'pre-merge-commit' | 'pre-push';
export interface HookInput { args?: string[]; stdin?: string; env?: NodeJS.ProcessEnv }

/** A commit hook runs while a page write holds its locks; a push holds only the publish lock. */
const TIMEOUT_MS: Record<UserHook, number> = { 'pre-commit': 60_000, 'pre-merge-commit': 60_000, 'pre-push': 300_000 };
const OWN_HOOK = /^# gbrain (commit guard|brain-durability post-commit hook|frontmatter pre-commit hook)/m;
const QUERY = ['rev-parse', '--show-toplevel', '--git-path', 'hooks'];
const MAX_OUTPUT = 1024 * 1024;

interface Hook { path: string; top: string }

function pick(root: string, listed: string, name: UserHook): Hook | null {
  const [top, dir] = listed.split('\n');
  if (!top || !dir) throw lookupFailed(root, name);
  const path = join(resolve(root, dir), name);
  // Git runs a file it may execute and passes over anything else.
  try { if (!statSync(path).isFile()) return null; accessSync(path, constants.X_OK); } catch { return null; }
  try { if (OWN_HOOK.test(readFileSync(path, 'latin1'))) return null; } catch { /* a hook gbrain can't read isn't gbrain's own */ }
  return { path, top };
}

/** Without an answer from git nobody knows whether there is a hook, so nothing is committed or pushed past it. */
const lookupFailed = (root: string, name: UserHook) => opError('git_unavailable', `git could not name the hooks folder of ${root}, so gbrain does not know whether you have a ${name} hook there and stopped.`,
  `Check the checkout with git -C ${root} rev-parse --git-path hooks, then repeat the write or push.`);

/** `sh` starts the hook, so one without a `#!` line runs as it does under git; its input comes from a pipe. */
const argv = (hook: Hook, input: HookInput) => ['-c', 'refs=$1; shift; hook=$1; shift; printf %s "$refs" | "$hook" "$@"', 'gbrain', input.stdin ?? '', hook.path, ...input.args ?? []];
const options = (hook: Hook, name: UserHook, input: HookInput) => ({ cwd: hook.top, timeout: TIMEOUT_MS[name], maxBuffer: MAX_OUTPUT,
  env: gitChildEnv({ ...(name === 'pre-push' ? GIT_ENV_AUTH : GIT_ENV), GIT_EDITOR: ':', ...input.env }) });

export function hookRefusal(root: string, name: UserHook, path: string, said: string): OperationError {
  const push = name === 'pre-push';
  const words = said.trim().slice(-1500) || 'It printed nothing.';
  return opError('git_hook_refused', `Your ${name} hook (${path}) refused this ${push ? 'push' : 'commit'}: ${words}`,
    `${push ? 'Nothing was pushed, and the commits stay in the checkout.' : 'Nothing was committed.'} gbrain obeys the hooks you set and does not try again by itself. Fix what the hook names, or change the hook, then repeat the ${push ? 'push' : 'write'}.`,
    { detail: `${name}: ${words.slice(0, 300)}`, fix: { ask_user: true, consent: [], actor: 'user', requires_exclusive: false,
      why: 'The hook is the user\'s own rule for this repository; only the user decides whether the change or the rule gives way.',
      user_message: `Your ${name} hook in ${root} refused gbrain's ${push ? 'push; the commits are kept there' : 'commit'}. It said: ${words.slice(0, 500)} Should the content or the hook change?`,
      verify: { argv: ['git', '-C', root, 'status', '--short', '--branch'] }, docs: 'docs/guides/shared-checkout-git.md#git_hook_refused' } });
}

const timedOut = (name: UserHook) => `It did not finish within ${TIMEOUT_MS[name] / 1000} seconds and was stopped.`;

/** Runs the user's `name` hook of the checkout at `root`, if there is one, and throws `git_hook_refused` when it refuses. `prepare` builds its input. */
export async function obeyUserHook(root: string, name: UserHook, prepare: () => Promise<HookInput> | HookInput, signal?: AbortSignal): Promise<void> {
  const listed = await execFileBounded('git', ['-C', root, ...QUERY], { timeout: 20_000, env: gitChildEnv({ ...GIT_ENV }), signal });
  signal?.throwIfAborted();
  if (listed.error) throw lookupFailed(root, name);
  const hook = pick(root, listed.stdout, name);
  if (!hook) return;
  const input = await prepare();
  const { error, stdout, stderr } = await execFileBounded('sh', argv(hook, input), { ...options(hook, name, input), signal, killTree: true });
  signal?.throwIfAborted();
  if (error) throw hookRefusal(root, name, hook.path, error.killed ? timedOut(name) : `${stderr}\n${stdout}`);
}

/** {@link obeyUserHook} for the synchronous shared-checkout commands. */
export function obeyUserHookSync(root: string, name: UserHook, input: HookInput = {}): void {
  let listed: string;
  try { listed = execFileSync('git', ['-C', root, ...QUERY], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000, env: gitChildEnv({ ...GIT_ENV }) }).toString(); }
  catch { throw lookupFailed(root, name); }
  const hook = pick(root, listed, name);
  if (!hook) return;
  try { execFileSync('sh', argv(hook, input), { ...options(hook, name, input), stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    const e = error as { code?: string; stdout?: Buffer; stderr?: Buffer };
    throw hookRefusal(root, name, hook.path, e.code === 'ETIMEDOUT' ? timedOut(name) : `${e.stderr ?? ''}\n${e.stdout ?? ''}`);
  }
}

/** What git gives a pre-push hook for one branch: the remote's name and URL, and the line that names both ends. */
export function pushInput(remote: string, url: string, branch: string, sha: string, ref: string, tip: string): HookInput {
  return { args: [remote, url || remote], stdin: `refs/heads/${branch} ${sha} ${ref} ${tip || '0'.repeat(sha.length)}\n` };
}
