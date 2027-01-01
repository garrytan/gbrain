/**
 * What a cloud sandbox session says when it does not push the agent workspace (#13412).
 *
 * Each cloud session starts on an empty machine with a fresh clone, so the install receipt that lets a hook push the
 * workspace (#8427) is gone until `gbrain bootstrap attach` runs. The session has to say so: unpushed work is lost with
 * the machine.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { shellQuote } from '../core/shell-quote.ts';
import { githubOwnerRepoString } from '../core/repo-visibility.ts';
import { stripUrlSecrets } from '../core/url-redact.ts';
import { readManifest, readReceiptState } from '../core/bootstrap/format.ts';
import { detectExecutionEnvironment } from '../core/execution-env.ts';
import { realpathOrResolve } from '../core/path-confine.ts';
import { isManagedFilesystemPath } from '../core/persistence/filesystem-guard.ts';
import { readPushStatusForRoot } from '../core/workspace-push.ts';
import { ensureGbrainHome, resolveGbrainHome } from '../core/gbrain-home.ts';

/** The initialized agent workspace `dir` is in, found from files alone: git must not run in a checkout nobody vouched for (#8427). */
export function initializedWorkspaceAbove(dir: string): string | null {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, '.git'))) return readManifest(at).state === 'initialized' ? at : null;
    if (dirname(at) === at) return null;
  }
}

/** What the hooks lend this file: a bounded, fail-open child process, and their own test that pushes may run. */
export interface CloudPushProbes {
  exec: (bin: string, args: string[]) => Promise<string | null>;
  repoPhaseComplete: (root: string) => Promise<boolean>;
}

/**
 * #13412: in a cloud session, why this workspace's work is not being pushed, or that it goes to a branch of its own
 * (#13529), and the command that changes it; null when it goes to origin's default branch, or when this is no agent
 * workspace. Unpushed work there is gone with the machine. Without a receipt for the workspace this reads files only (#8427).
 */
export async function cloudPushOffNote(ws: string, { exec, repoPhaseComplete }: CloudPushProbes, opts: { atStart?: boolean } = {}): Promise<string | null> {
  try {
    if (detectExecutionEnvironment() !== 'cloud-sandbox') return null;
    const root = initializedWorkspaceAbove(realpathOrResolve(ws));
    if (!root || isManagedFilesystemPath(root)) return null;
    const lost = 'This cloud session does not push your work, so it is lost when the machine is removed.';
    const dir = shellQuote(root);
    const attach = `gbrain bootstrap attach --workspace ${dir}`;
    const state = readReceiptState(resolveGbrainHome());
    if (state.state === 'newer') return `${lost} A newer gbrain wrote its install receipt: update gbrain, then run \`${attach}\`.`;
    if (state.state !== 'ok' || realpathOrResolve(state.receipt.workspace_dir) !== root) {
      return `${lost} If ${root} is the user's own agent workspace, run \`${attach}\` now.`;
    }
    if (!(await repoPhaseComplete(root))) {
      const origin = await exec('git', ['-C', root, 'remote', 'get-url', 'origin']);
      if (!origin) return `${lost} It has no origin: run \`git -C ${dir} remote add origin <URL of the user's private repository>\`, then \`${attach}\`.`;
      const attached = state.receipt.repo_url;
      if (!attached) return `${lost} Run \`${attach}\` now.`;
      if (origin === attached || (githubOwnerRepoString(attached) !== null && githubOwnerRepoString(origin) === githubOwnerRepoString(attached))) {
        return `${lost} Git would push it to another address than the repository it was attached to: \`git -C ${dir} remote get-url --push --all origin\` lists them. Remove the setting that adds it, usually with \`git -C ${dir} config --unset-all remote.origin.pushurl\`.`;
      }
      const plain = !attached.includes('://') || /^[\w+.-]+:\/\/(?:[^\s/?#@]*@)?[^\s/?#@]*(?:\/[^\s?#@]*)?(?:[?#][^\s@]*)?$/.test(attached);
      if (!plain) return `${lost} Its origin is not the repository it was attached to. That address is \`repo_url\` in ${shellQuote(join(resolveGbrainHome(), 'bootstrap', 'receipt.json'))} and is not shown here, because it can hold a login: set it again with \`git -C ${dir} remote set-url origin <URL>\`.`;
      const sshUser = /^ssh:\/\/([\w.-]+)@/i.exec(attached)?.[1]; // over SSH a user alone is no secret, and the address needs it
      const url = shellQuote(stripUrlSecrets(attached).replace(/^ssh:\/\//i, m => sshUser ? `${m}${sshUser}@` : m));
      return `${lost} Its origin is not the repository it was attached to: run \`git -C ${dir} remote set-url origin ${url}\`.`;
    }
    if (opts.atStart && process.env.GBRAIN_STOP_PUSH === '0') {
      return `Pushes after each turn are off (GBRAIN_STOP_PUSH=0), so work is lost if this cloud machine is removed mid-session. Run \`gbrain sources push --path ${dir}\` to push now, or remove the variable.`;
    }
    const ref = (await exec('git', ['-C', root, 'symbolic-ref', '--quiet', 'HEAD']))?.replace(/^refs\/heads\//, '');
    const main = (await exec('git', ['-C', root, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD']))?.replace(/^refs\/remotes\/origin\//, '');
    // A push that failed has its own notice, one that still runs isn't done, and work that is on the default branch by now needs none.
    const only = ref && main && ref !== main && readPushStatusForRoot(root)?.ok !== false
      ? await exec('git', ['-C', root, 'rev-list', '--count', 'HEAD', '--not', `refs/remotes/origin/${main}`]) : null;
    if (ref && main && only && only !== '0' && await exec('git', ['-C', root, 'for-each-ref', '--contains', 'HEAD', '--count', '1', ...['remotes', 'gbrain/had', 'worktree/gbrain/had'].map(kind => `refs/${kind}/origin/${ref}`)])) {
      return `Your work in this cloud session is pushed to the branch ${ref}, not to ${main}, so a later session that starts from ${main} does not have it. Ask the user whether it belongs on ${main}: merge it there, or run \`gbrain sources push --path ${dir} --branch ${shellQuote(main)}\`.`;
    }
    return null;
  } catch { // silent-read-ok: a hook fails open; the push itself keeps its own checks
    return null;
  }
}

/** #13412: cloudPushOffNote on the banner rail, for the model and the user: once per reason, then every `refireMs`. */
export async function cloudPushOffBanner(ws: string, probes: CloudPushProbes, refireMs: number): Promise<{ text: string; record: () => void } | null> {
  const text = await cloudPushOffNote(ws, probes);
  if (!text) return null;
  const file = join(resolveGbrainHome(), 'bootstrap', 'push-off.announced');
  try {
    const last = JSON.parse(readFileSync(file, 'utf8')) as { text?: string; at?: number };
    if (last.text === text && Date.now() - (last.at ?? 0) < refireMs) return null;
  } catch { // silent-read-ok: not announced yet
  }
  const record = () => {
    try {
      mkdirSync(join(ensureGbrainHome(), 'bootstrap'), { recursive: true, mode: 0o700 });
      writeFileSync(file, JSON.stringify({ text, at: Date.now() }) + '\n', { mode: 0o600 });
    } catch {
      /* fail-open: the banner repeats */
    }
  };
  return { text, record };
}
