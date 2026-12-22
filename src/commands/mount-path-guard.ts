/**
 * Mount target path safety guard (#12598).
 *
 * Refuses non-existent paths, non-directories (via statSync().isDirectory()),
 * the filesystem root, homedir() and its ancestors, and configDir() /
 * dirname(configDir()) (including ancestors when GBRAIN_HOME differs from homedir()),
 * comparing real paths so symlinks cannot bypass the guard.
 */
import { statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, sep } from 'node:path';
import { configDir } from '../core/config.ts';
import { canonicalizePathWithAncestors, realpathOrResolve, resolvedPrefixContained } from '../core/path-confine.ts';
import { GBrainError } from '../core/types.ts';

export function assertSafeMountPath(mountPath: string, mountId: string): void {
  let st: Stats;
  try {
    st = statSync(mountPath);
  } catch {
    throw new GBrainError(
      `Mount path does not exist: ${mountPath}`,
      'The local clone directory must exist before registering a mount',
      `Clone the repo first (git clone <repo> ${mountPath}) then re-run`,
    );
  }
  if (!st.isDirectory()) {
    throw new GBrainError(
      `Mount path is not a directory: ${mountPath}`,
      'A mount path must be a local clone directory, not a file',
      `Pass --path pointing to the mount's checkout directory`,
    );
  }

  const realTarget = realpathOrResolve(mountPath);
  const why = `A mount takes every gbrain command run in its folder or below it, so every command run there would read and write brain "${mountId}" instead of your own`;
  const fix = "Pass --path the folder where the mount's repository is checked out (the folder git clone created)";

  if (dirname(realTarget) === realTarget) {
    throw new GBrainError(`Mount path ${mountPath} is the filesystem root`, why, fix, undefined, 'unsafe_mount_boundary');
  }

  const realHome = canonicalizePathWithAncestors(homedir());
  if (realTarget === realHome) {
    throw new GBrainError(`Mount path ${mountPath} is your home folder`, why, fix, undefined, 'unsafe_mount_boundary');
  }
  if (resolvedPrefixContained(realHome, realTarget, sep)) {
    throw new GBrainError(`Mount path ${mountPath} is above your home folder (${realHome})`, why, fix, undefined, 'unsafe_mount_boundary');
  }

  const cfgDir = configDir();
  const realConfigDir = canonicalizePathWithAncestors(cfgDir);
  const realConfigParent = canonicalizePathWithAncestors(dirname(cfgDir));
  if (realTarget === realConfigDir) {
    throw new GBrainError(`Mount path ${mountPath} is your gbrain config directory`, why, fix, undefined, 'unsafe_mount_boundary');
  }
  if (resolvedPrefixContained(realConfigDir, realTarget, sep)) {
    throw new GBrainError(`Mount path ${mountPath} is above your gbrain config directory (${realConfigDir})`, why, fix, undefined, 'unsafe_mount_boundary');
  }
  if (realTarget === realConfigParent) {
    throw new GBrainError(`Mount path ${mountPath} is your GBRAIN_HOME directory`, why, fix, undefined, 'unsafe_mount_boundary');
  }
  if (resolvedPrefixContained(realConfigParent, realTarget, sep)) {
    throw new GBrainError(`Mount path ${mountPath} is above your GBRAIN_HOME directory (${realConfigParent})`, why, fix, undefined, 'unsafe_mount_boundary');
  }
}
