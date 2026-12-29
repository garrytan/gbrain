/**
 * #12788: `database_url` and `database_path` in config.json name the host brain's datastore; a mount's datastore is its
 * mounts.json row. `gbrain config set` writes them without opening an engine, so it checks the selected brain here first.
 */
import { exitCliError } from '../../cli/cli-error.ts';
import { getMountsPath, HOST_BRAIN_ID, loadMounts } from '../../core/brain-registry.ts';
import { resolveBrainId } from '../../core/brain-resolver.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import { configPath } from '../../core/config.ts';
import { opError } from '../../core/ops/contract.ts';

/** Exit with a refusal unless this command selected the host brain; a selection that does not resolve is refused too. */
export function refuseHostConnectionKeyForMount(key: 'database_url' | 'database_path'): void {
  try {
    const brainId = resolveBrainId(getCliOptions().brain ?? null);
    if (brainId === HOST_BRAIN_ID) return;
    const hostCommand = `gbrain --brain host config set ${key} <value>`;
    const mounted = loadMounts().some((mount) => mount.id === brainId);
    throw opError('invalid_params',
      `${key} in config.json belongs to the host brain, and this command selected brain "${brainId}" (--brain, GBRAIN_BRAIN_ID, .gbrain-mount or the mount's folder). ${configPath()} was not changed.`,
      mounted
        ? `To move the mount, run \`gbrain mounts remove ${brainId}\`, then \`gbrain mounts add ${brainId}\` with its --db-path or --db-url (${getMountsPath()}). For the host brain, run \`${hostCommand}\`.`
        : `No mount is named "${brainId}"; \`gbrain mounts list\` shows the registered ones. For the host brain, run \`${hostCommand}\`.`,
      { reason: 'mount_selected' });
  } catch (error) {
    exitCliError(error, 'config');
  }
}
