import { isManagedFilesystemPath } from '../persistence/filesystem-guard.ts';
import { githubOwnerRepoString } from '../repo-visibility.ts';
import { findMovedWorkspace, ownsGitCheckout } from './format.ts';

/**
 * Whether a moved workspace's folder still has the origin the receipt records: `none` without one, `other` when it names
 * another repository (that folder is not this workspace, whatever its agent.json says). Compared as the push gate does.
 */
export function movedWorkspaceOrigin(repoUrl: string, origin: string | null): 'same' | 'none' | 'other' {
  if (!origin) return 'none';
  const want = githubOwnerRepoString(repoUrl);
  return (want ? githubOwnerRepoString(origin) === want : origin.trim() === repoUrl) ? 'same' : 'other';
}

/** Whether gbrain manages the pages in any of these folders; null when its records cannot be read. */
function managed(folders: string[]): boolean | null {
  try { return folders.some(isManagedFilesystemPath); } catch { return null; }
}

/**
 * #14045: what to tell the user when the workspace this machine pushes was renamed or moved, else null. The hooks push
 * only the folder the receipt names (#8427: a checkout cannot name itself), so nothing is pushed until the user runs
 * attach in the new one. From inside the moved workspace the notice names it; `anywhere` (doctor) also answers from
 * another folder once the recorded one holds no workspace. Silent for a workspace that was never pushed.
 */
export async function movedWorkspaceNotice(gbrainHomeDir: string, dir: string, originOf: (dir: string) => string | null | Promise<string | null>,
  opts: { anywhere?: boolean } = {}): Promise<string | null> {
  const moved = findMovedWorkspace(gbrainHomeDir, dir);
  if (!moved) return null;
  const { receipt } = moved;
  const origin = moved.to ? movedWorkspaceOrigin(receipt.repo_url, ownsGitCheckout(moved.to) ? await originOf(moved.to) : null) : 'other';
  const to = origin === 'other' ? null : moved.to;
  if (!to && !(opts.anywhere && moved.gone)) return null;
  const manages = managed(to ? [receipt.workspace_dir, to] : [receipt.workspace_dir]);
  return `New notes ${to ? `in ${to}` : `of the agent workspace "${receipt.agent_name}"`} are NOT pushed to its private repository: gbrain pushes ${receipt.workspace_dir}, and the workspace isn't there any more. If it is on a drive that isn't connected, connect it. `
    + (origin === 'none' ? `${to} has no Git remote "origin": bring back its .git folder, or add that repository with \`git remote add origin <url>\`. Then run \`gbrain bootstrap attach\` there and follow the steps it prints. `
      : `If it was moved or renamed, run \`gbrain bootstrap attach\` in ${to ?? 'its new folder'} and follow the steps it prints. `)
    + (manages ? 'Where Git is turned on, gbrain then commits and pushes its pages from there; commit MEMORY.md and other files that are not pages with `gbrain git commit-push`.'
      : manages === false ? 'The pushes then start again.' : '')
    + (to ? '' : ' If you deleted it, there is nothing to push; attaching another workspace ends this warning.');
}
