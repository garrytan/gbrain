import { HOST_BRAIN_ID } from './brain-registry.ts';
import { resolveBrainId } from './brain-resolver.ts';
import { getCliOptions } from './cli-options.ts';
import { opError, type OperationError } from './ops/contract.ts';

/**
 * File storage is a setting of this computer's main brain, and a mounted brain has none of its own. Everything that
 * opens the configured storage asks here first: null for the main brain, otherwise the refusal to throw.
 */
export function mountStorageRefusal(action: string, brainId = resolveBrainId(getCliOptions().brain)): OperationError | null {
  if (brainId === HOST_BRAIN_ID) return null;
  return opError('storage_error',
    `${action} stopped: brain "${brainId}" has no file storage of its own. Nothing was uploaded, recorded or removed.`,
    'File storage is set up for this computer\'s main brain only. Ask the user which brain these files belong to before choosing another one.');
}
