/**
 * #13615: `gbrain setup <harness>` keeps its blocks in a file the user writes (CLAUDE.md, AGENTS.md, SOUL.md). When this run
 * would write that file and gbrain cannot read it exactly (saved as Windows-1252 or UTF-16), setup stops before it changes
 * anything, so no half of an install or a removal is left behind and the same command works once the file is UTF-8.
 */
import { opError, type OperationError } from '../core/ops/contract.ts';
import { brainFirstTarget, instructionFileRefusal, type BrainFirstHarness } from '../core/setup/brain-first.ts';

export function unreadableInstructions(harness: BrainFirstHarness, where: { scope?: 'user' | 'project'; projectDir?: string }, flags: { workspace?: string; instructions?: boolean; voiceHint?: boolean; remove: boolean }): OperationError | null {
  const target = brainFirstTarget(harness, { ...where, workspace: flags.workspace });
  if ('error' in target) return null;
  const unreadable = instructionFileRefusal(target, { instructions: flags.voiceHint || flags.instructions, remove: flags.remove });
  return unreadable && opError('invalid_params', `${unreadable.message} Setup changed nothing.`, 'Save the file named above as UTF-8 in the editor that wrote it, then run the same command again.');
}
