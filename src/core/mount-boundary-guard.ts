/**
 * Mount-path boundary guard: blocks registering or ambiently routing through a
 * mount whose path covers $HOME, the gbrain config directory, the filesystem
 * root, or any ancestor of $HOME / configDir.
 *
 * Used by `gbrain mounts add`, `resolveBrainId` (fail-closed on pre-existing
 * unsafe mounts.json entries), `gbrain mounts list`, and the
 * `mount_path_boundary` doctor check. Never mutates, relocates, or deletes any
 * database or file on disk.
 */

import { homedir } from 'node:os';
import { isAbsolute, parse, sep } from 'node:path';
import { configDir } from './config.ts';
import { getMountsPath, loadMounts, type MountEntry } from './brain-registry.ts';
import { canonicalizePathWithAncestors } from './path-confine.ts';
import { GBrainError } from './types.ts';

export type UnsafeMountPathReason =
  | 'relative_path'
  | 'filesystem_root'
  | 'home_dir'
  | 'home_ancestor'
  | 'config_dir'
  | 'config_dir_ancestor';

export interface UnsafeMountPathCheck {
  unsafe: true;
  reason: UnsafeMountPathReason;
  resolvedPath: string;
  boundaryPath: string;
  detail: string;
}

export type MountPathBoundaryResult =
  | UnsafeMountPathCheck
  | { unsafe: false; resolvedPath: string };

export interface UnsafeMountFinding {
  mount: MountEntry;
  check: UnsafeMountPathCheck;
}

export interface MountBoundaryOptions {
  home?: string;
  configDir?: string;
}

function isSameOrInside(child: string, ancestor: string): boolean {
  if (child === ancestor) return true;
  if (ancestor === parse(ancestor).root) return child.startsWith(ancestor);
  const prefix = ancestor.endsWith(sep) ? ancestor : ancestor + sep;
  return child.startsWith(prefix);
}

/** True when `cwd` is equal to or nested beneath `mountPath` (including root `/`). */
export function isPathUnderMount(cwdResolved: string, mountPathResolved: string): boolean {
  return isSameOrInside(cwdResolved, mountPathResolved);
}

function resolveHomeDir(opts?: MountBoundaryOptions): string {
  const raw = opts?.home?.trim() || homedir();
  return canonicalizePathWithAncestors(raw);
}

function resolveConfigBoundary(opts?: MountBoundaryOptions): string {
  const raw = opts?.configDir ?? configDir();
  return canonicalizePathWithAncestors(raw);
}

/** POSIX single-quote a filesystem path for copy-pasteable shell recovery commands. */
export function shellQuotePath(p: string): string {
  return "'" + p.replace(/'/g, "'\\''") + "'";
}

/** Classify whether `mountPath` dangerously captures $HOME, configDir, /, or an ancestor. */
export function checkMountPathBoundary(
  mountPath: string,
  opts?: MountBoundaryOptions,
): MountPathBoundaryResult {
  if (!isAbsolute(mountPath)) {
    const resolvedPath = canonicalizePathWithAncestors(mountPath);
    return {
      unsafe: true,
      reason: 'relative_path',
      resolvedPath,
      boundaryPath: mountPath,
      detail: `is a relative path (${mountPath}), which resolves against whatever working directory you run from`,
    };
  }
  const resolvedPath = canonicalizePathWithAncestors(mountPath);
  if (resolvedPath === parse(resolvedPath).root) {
    return {
      unsafe: true,
      reason: 'filesystem_root',
      resolvedPath,
      boundaryPath: resolvedPath,
      detail: 'points to the filesystem root, which captures every directory on this machine',
    };
  }
  const home = resolveHomeDir(opts);
  if (resolvedPath === home) {
    return {
      unsafe: true,
      reason: 'home_dir',
      resolvedPath,
      boundaryPath: home,
      detail: `points to your home directory (${home}), which captures personal projects and commands run from $HOME`,
    };
  }
  if (isSameOrInside(home, resolvedPath)) {
    return {
      unsafe: true,
      reason: 'home_ancestor',
      resolvedPath,
      boundaryPath: home,
      detail: `is an ancestor of your home directory (${home}), which captures every personal directory under $HOME`,
    };
  }
  const cfg = resolveConfigBoundary(opts);
  if (resolvedPath === cfg) {
    return {
      unsafe: true,
      reason: 'config_dir',
      resolvedPath,
      boundaryPath: cfg,
      detail: `points to the gbrain config directory (${cfg})`,
    };
  }
  if (isSameOrInside(cfg, resolvedPath)) {
    return {
      unsafe: true,
      reason: 'config_dir_ancestor',
      resolvedPath,
      boundaryPath: cfg,
      detail: `is an ancestor of the gbrain config directory (${cfg}), which captures personal gbrain state`,
    };
  }
  return { unsafe: false, resolvedPath };
}

/** Return all mounts in `mounts` whose registered path violates the mount boundary. */
export function findUnsafeMounts(
  mounts: readonly MountEntry[],
  opts?: MountBoundaryOptions,
): UnsafeMountFinding[] {
  const out: UnsafeMountFinding[] = [];
  for (const mount of mounts) {
    const check = checkMountPathBoundary(mount.path, opts);
    if (check.unsafe) out.push({ mount, check });
  }
  return out;
}

export interface MountsBoundaryInspection {
  mountsPath: string;
  exists: boolean;
  mounts: MountEntry[];
  unsafeMounts: UnsafeMountFinding[];
  parseError: string | null;
}

/** Read-only, non-throwing inspection of mounts.json for doctor and recovery surfaces. */
export function inspectMountsFileBoundary(
  mountsPath?: string,
  opts?: MountBoundaryOptions & { exists?: boolean },
): MountsBoundaryInspection {
  let displayPath = mountsPath ?? 'mounts.json';
  if (mountsPath === undefined) {
    try { displayPath = getMountsPath(); } catch { // silent-read-ok: displayPath fallback; loadMounts() below fails closed on invalid GBRAIN_HOME
    }
  }
  if (opts?.exists === false) {
    return { mountsPath: displayPath, exists: false, mounts: [], unsafeMounts: [], parseError: null };
  }
  try {
    const mounts = loadMounts(mountsPath);
    const exists = opts?.exists ?? mounts.length > 0;
    return {
      mountsPath: displayPath,
      exists,
      mounts,
      unsafeMounts: findUnsafeMounts(mounts, opts),
      parseError: null,
    };
  } catch (err) { // silent-read-ok: doctor reports malformed mounts.json as a finding rather than throwing
    return {
      mountsPath: displayPath,
      exists: true,
      mounts: [],
      unsafeMounts: [],
      parseError: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Non-destructive refusal when `gbrain mounts add` tries to register an unsafe path. */
export function unsafeMountAddError(mountId: string, check: UnsafeMountPathCheck): GBrainError {
  return new GBrainError(
    `Refused to register mount "${mountId}" at unsafe path: ${check.resolvedPath}`,
    `Mount path ${check.detail}. Mounts must point to a dedicated project or team repository directory so personal commands stay routed to your host brain.`,
    `Clone or place the team repository in a dedicated folder (for example ~/work/${mountId}) and run: gbrain mounts add ${mountId} --path ~/work/${mountId} ...`,
    undefined,
    'unsafe_mount_boundary',
  );
}

/** Fail-closed refusal when a pre-existing unsafe mount in mounts.json matches CWD. */
export function unsafeMountRoutingError(mount: MountEntry, check: UnsafeMountPathCheck): GBrainError {
  return new GBrainError(
    `Refused ambient routing: mount "${mount.id}" has an unsafe path (${mount.path})`,
    `This pre-existing mount entry ${check.detail}. GBrain stopped before routing this command so personal data cannot be sent to "${mount.id}". No files, pages, or databases were moved or deleted.`,
    `Inspect mounts with 'gbrain mounts list', remove the unsafe entry without touching any database using 'gbrain mounts remove ${mount.id}', then re-add it with a dedicated directory (or pass '--brain host' / '--brain ${mount.id}' explicitly).`,
    undefined,
    'unsafe_mount_boundary',
  );
}

/** Fail-closed refusal when a .gbrain-mount dotfile sits at $HOME, configDir, /, or an ancestor. */
export function unsafeDotfileRoutingError(dotfilePath: string, mountId: string, check: UnsafeMountPathCheck): GBrainError {
  return new GBrainError(
    `Refused ambient routing: unsafe .gbrain-mount file at ${dotfilePath} (targets "${mountId}")`,
    `The directory containing this dotfile ${check.detail}. GBrain stopped before routing this command so personal data cannot be sent to "${mountId}". No files, pages, or databases were moved or deleted.`,
    `Remove the unsafe dotfile (rm -- ${shellQuotePath(dotfilePath)}) and place '.gbrain-mount' only inside a dedicated team repository folder (or pass '--brain host' / '--brain ${mountId}' explicitly).`,
    undefined,
    'unsafe_mount_boundary',
  );
}
