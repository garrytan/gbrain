/**
 * database_url and database_path in config.json belong to the host brain: `gbrain config set` writes them to this
 * machine's config.json, engine-free. A mount's database lives in mounts.json (`gbrain mounts add --db-path` or
 * `--db-url`). With a mount selected (`--brain <mount>`, GBRAIN_BRAIN_ID, a `.gbrain-mount` file, or the mount's
 * folder) that write would repoint the host brain, not the mount the caller named, and every later command on the
 * host would read and write the other datastore. It is refused instead, as a mount-selected `config set` of any other
 * key never touches the host's config.json either (config.ts hostBrainSelected).
 */
import { resolveBrainId } from '../../core/brain-resolver.ts';
import { HOST_BRAIN_ID } from '../../core/brain-registry.ts';
import { getCliOptions } from '../../core/cli-options.ts';

/** Prints why and returns true when `config set <key>` (a host connection key) runs with a mount selected. */
export function refuseMountSelected(key: string): boolean {
  const brain = resolveBrainId(getCliOptions().brain ?? null);
  if (brain === HOST_BRAIN_ID) return false;
  console.error(`[config] ${key} in config.json belongs to the host brain, and this command selected brain "${brain}" (--brain, GBRAIN_BRAIN_ID, .gbrain-mount or the mount's folder), so ${key} was not changed.`);
  console.error(`[config] A mount's database is in mounts.json: gbrain mounts remove ${brain}, then gbrain mounts add ${brain} with its --db-path or --db-url. For the host brain: gbrain --brain host config set ${key} <value>`);
  return true;
}
