import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isManagedFilesystemPath } from '../persistence/filesystem-guard.ts';
import { manifestPath, readReceipt, workspaceMovedTo } from './format.ts';

/**
 * #14045: what to tell the user when the workspace this machine pushes was renamed or moved, else null. The hooks push
 * only the folder the receipt names (#8427: a checkout cannot name itself), so nothing is pushed until the user runs
 * attach in the new one. From inside the moved workspace the notice names it; `anywhere` (doctor) also answers from
 * another folder once the recorded one is gone. Silent for a workspace that was never pushed. Reads files only, never git.
 */
export function movedWorkspaceNotice(gbrainHomeDir: string, dir: string, opts: { anywhere?: boolean } = {}): string | null {
  const receipt = readReceipt(gbrainHomeDir);
  if (!receipt?.repo_url) return null;
  let at = resolve(dir);
  while (!existsSync(manifestPath(at)) && dirname(at) !== at) at = dirname(at);
  const inside = workspaceMovedTo(receipt, at);
  if (!inside && !(opts.anywhere && !existsSync(receipt.workspace_dir))) return null;
  return `New notes ${inside ? `in ${at}` : `of the agent workspace "${receipt.agent_name}"`} are NOT pushed to its private repository: gbrain pushes ${receipt.workspace_dir}, and the workspace isn't there any more. `
    + `If it was moved or renamed, run \`gbrain bootstrap attach\` in ${inside ? at : 'its new folder'} and follow the steps it prints. `
    + (isManagedFilesystemPath(receipt.workspace_dir)
      ? 'Where Git is turned on, gbrain then commits and pushes its pages from there; commit MEMORY.md and other files that are not pages with `gbrain git commit-push`.'
      : 'The pushes then start again.')
    + (inside ? '' : ' If you deleted it, there is nothing to push; attaching another workspace ends this warning.');
}
