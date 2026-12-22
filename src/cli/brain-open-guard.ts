/**
 * The check every CLI command runs when it would build a local datastore (#12353). It starts from the brains the config
 * files name before any command reads them: a command keeps the path it chose at its start, while config.json can be
 * corrected, or go with the whole gbrain home, before that path is opened. Only the files are read here; no brain's
 * drive is touched, and the check itself (src/commands/doctor/missing-brain.ts) loads with the first brain opened.
 */
import { loadMounts, type MountEntry } from '../core/brain-registry.ts';
import { loadConfigFileOnly, type GBrainConfig } from '../core/config.ts';
import { setProcessPgliteCreateGuard } from '../core/pglite-create-guard.ts';

export interface NamedBrains { host: GBrainConfig | null; mounts: MountEntry[] }

/** The host brain config.json names (an env Postgres URL hides it from `loadConfig`, but plain init still opens it) and every mount, as the files say now. */
export function namedBrains(): NamedBrains {
  let mounts: MountEntry[] = [];
  try { mounts = loadMounts(); } catch { /* silent-read-ok: a mounts.json that does not load names no mount this process could have opened */ }
  return { host: loadConfigFileOnly(), mounts };
}

/** `command` is asked for when a brain is opened: an alias is resolved after this runs. */
export function installBrainOpenGuard(command: () => string): void {
  const atStart = namedBrains();
  setProcessPgliteCreateGuard(async (dir, stage, written) =>
    (await import('../commands/doctor/missing-brain.ts')).guardDatastoreOpen(dir, command(), stage, written, atStart));
}
