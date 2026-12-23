import { HOST_BRAIN_ID } from './brain-registry.ts';
import { resolveBrainId } from './brain-resolver.ts';
import { getCliOptions } from './cli-options.ts';
import { opError, type OperationError } from './ops/contract.ts';

let openedBrain: string | null = null;

/** Resolves the brain this process opens and records it, so a running server keeps its answer when folders change later. */
export function resolveOpenedBrain(flag: string | null | undefined): string {
  openedBrain = resolveBrainId(flag);
  return openedBrain;
}

/** Whether this process opened this computer's main brain, not a mounted one. */
export const opensHostBrain = (): boolean => (openedBrain ?? resolveBrainId(getCliOptions().brain)) === HOST_BRAIN_ID;

/**
 * File storage is a setting of this computer's main brain, and a mounted brain has none of its own. Everything that
 * opens the configured storage asks here first: null for the main brain, otherwise the refusal to throw.
 */
export function mountStorageRefusal(action: string, callerBrain?: string): OperationError | null {
  const brainId = openedBrain ?? callerBrain ?? resolveBrainId(getCliOptions().brain);
  if (brainId === HOST_BRAIN_ID) return null;
  return opError('storage_error',
    `${action} stopped: brain "${brainId}" has no file storage of its own. Nothing was uploaded, recorded or removed.`,
    'File storage is set up for this computer\'s main brain only. Ask the user which brain these files belong to before choosing another one.');
}
