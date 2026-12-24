/**
 * Brain resolution for CLI commands (v0.19.0, PR 0).
 *
 * Mirrors the 6-tier resolution pattern of v0.18.0's source-resolver.ts so
 * agents learn one mental model. `--brain <id>` picks WHICH DATABASE to
 * target (mounts + host). `--source <id>` (v0.18.0) picks WHICH REPO WITHIN
 * the selected brain. Orthogonal axes.
 *
 * Resolution priority (highest first):
 *   1. Explicit --brain <id> flag (caller passes this as `explicit`).
 *   2. GBRAIN_BRAIN_ID env var.
 *   3. .gbrain-mount dotfile in CWD or any ancestor directory.
 *   4. Registered mount whose `path` contains CWD (longest-prefix match).
 *   5. Brain-level default (future: ~/.gbrain/config.json `brains.default`).
 *   6. Literal 'host' fallback (backward compat for every pre-v0.19 brain).
 *
 * Consumed by src/cli.ts, src/mcp/server.ts, and any future command that
 * needs per-call brain selection. The subagent handler inherits the
 * parent's brainId instead of re-running this resolver.
 */

import { readFileSync, lstatSync, type Stats } from 'fs';
import { join, dirname, resolve } from 'path';
import { HOST_BRAIN_ID, loadMounts, validateMountId, type MountEntry } from './brain-registry.ts';
import { checkMountPathBoundary, isPathUnderMount, unsafeDotfileRoutingError, unsafeMountRoutingError } from './mount-boundary-guard.ts';
import { isTrustedDotfile, realpathOrResolve } from './path-confine.ts';
import { getCliOptions } from './cli-options.ts';
import { getDbUrlSource } from './config.ts';
import { cwdDotenvAssignsKey } from './env-trust.ts';
import { hookSessionCwd } from './session-cwd.ts';
import { GBrainError } from './types.ts';

const DOTFILE = '.gbrain-mount';
/** Same regex as brain-registry. Kept in sync. */
const BRAIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/**
 * Walk up from startDir looking for a .gbrain-mount dotfile. Returns the
 * first valid id found, or null if none. Guards against filesystem-root
 * infinite loops and malformed dotfiles (silent skip + continue walking).
 */
function readDotfileWalk(startDir: string): string | null {
  let dir = resolve(startDir);
  for (let i = 0; i < 50; i++) {
    const candidate = join(dir, DOTFILE);
    // lstatSync (NOT statSync) + isTrustedDotfile: refuse a symlink, foreign-
    // owned, or world-writable `.gbrain-mount` planted by another user in a
    // shared ancestor dir (same multi-user-host hijack as #418, applied to the
    // brain axis). Any stat error → skip and keep walking (fail-closed).
    let st: Stats | null = null;
    try { st = lstatSync(candidate); } catch { st = null; }
    if (st && isTrustedDotfile(st)) {
      let content: string | null = null;
      try {
        content = readFileSync(candidate, 'utf8').trim().split('\n')[0].trim();
      } catch {
        // Unreadable dotfile — skip and keep walking.
      }
      if (content === HOST_BRAIN_ID) return content;
      if (content && BRAIN_ID_RE.test(content)) {
        const boundary = checkMountPathBoundary(dir);
        if (boundary.unsafe) throw unsafeDotfileRoutingError(candidate, content, boundary);
        return content;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break; // filesystem root
    dir = parent;
  }
  return null;
}

/** Longest-prefix match: find the mount whose `path` contains `cwd`. */
function longestPathPrefixMount(mounts: MountEntry[], cwd: string): MountEntry | null {
  // realpath both sides so a symlinked CWD can't forge a prefix match against a
  // mount path it doesn't really live under (codex #9, brain-axis mirror of the
  // source-resolver fix). Falls back to lexical resolve() for a stale mount path.
  const cwdResolved = realpathOrResolve(cwd);
  let best: { mount: MountEntry; pathLen: number } | null = null;
  for (const m of mounts) {
    if (m.enabled === false) continue;
    const p = realpathOrResolve(m.path);
    if (isPathUnderMount(cwdResolved, p)) {
      if (!best || p.length > best.pathLen) {
        best = { mount: m, pathLen: p.length };
      }
    }
  }
  return best ? best.mount : null;
}

/**
 * Resolve the brain id for a CLI command. Never returns null — every call
 * targets exactly one brain, with 'host' as the guaranteed terminal fallback.
 *
 * @param explicit  The --brain <id> flag value, if the caller parsed one.
 * @param cwd  Working directory for .gbrain-mount walk. Defaults to process.cwd().
 * @param mountsLoader  Override for testability. Returns the list of enabled
 *                      mounts. Defaults to reading ~/.gbrain/mounts.json.
 * @returns  The resolved brain id. Always truthy. Either 'host' or a valid mount id.
 *
 * Does NOT validate that the id points at a registered mount — that is
 * BrainRegistry.getBrain's job. This resolver answers "which id is the
 * caller asking for?"; the registry answers "does that id exist?".
 */
export function resolveBrainId(
  explicit: string | null | undefined,
  cwd: string = hookSessionCwd(),
  mountsLoader: () => MountEntry[] = loadMounts,
): string {
  // 1. Explicit flag wins.
  if (explicit) {
    if (explicit === HOST_BRAIN_ID) return HOST_BRAIN_ID;
    validateMountId(explicit, '--brain value', 'invalid_brain_id');
    return explicit;
  }

  // 2. Env var.
  const env = process.env.GBRAIN_BRAIN_ID;
  if (env && env.length > 0) {
    if (env === HOST_BRAIN_ID) return HOST_BRAIN_ID;
    validateMountId(env, 'GBRAIN_BRAIN_ID', 'invalid_brain_id');
    return env;
  }

  // 3. Dotfile walk-up.
  const dotfile = readDotfileWalk(cwd);
  if (dotfile) return dotfile;

  // 4. Registered mount path-prefix (fail-closed: malformed/unreadable
  // mounts.json must propagate rather than silently routing a mount folder
  // into the private host brain; explicit --brain host / GBRAIN_BRAIN_ID=host
  // bypasses this tier above — #12588).
  const mounts = mountsLoader();
  const matched = longestPathPrefixMount(mounts, cwd);
  if (matched) {
    const boundary = checkMountPathBoundary(matched.path);
    if (boundary.unsafe) throw unsafeMountRoutingError(matched, boundary);
    return matched.id;
  }

  // 5. Brain-level default — v2. Not wired in PR 0.
  // 6. Fallback.
  return HOST_BRAIN_ID;
}

/** Whether a directory could name a brain other than host. An unreadable mounts file counts as yes. */
function hasOtherBrain(mountsLoader: () => MountEntry[]): boolean {
  try { return mountsLoader().length > 0; } catch { return true; /* silent-read-ok: the caller then refuses, so nothing is hidden */ }
}

/**
 * Why the directory's own brain can't be used, or null. resolveBrainId skips an unusable .gbrain-mount and a disabled
 * mount and falls through to host, which is wrong for a command that changes access or stores private data. A directory
 * this user can't look into counts only when another brain is mounted: a container or service account that starts in
 * one still reaches the only brain there is.
 */
export function unusableFolderBrain(cwd: string = hookSessionCwd(), mountsLoader: () => MountEntry[] = loadMounts): string | null {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- cwd is this session's own directory; the walk only goes up from it.
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- dir is that directory or a parent of it, and DOTFILE is a constant.
    const candidate = join(dir, DOTFILE);
    let st: Stats | null = null;
    try { st = lstatSync(candidate); } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') && hasOtherBrain(mountsLoader)) return `${candidate} can't be read`;
    }
    if (st) {
      if (!isTrustedDotfile(st)) return `${candidate} is a link, belongs to another user, or can be changed by anyone`;
      try {
        const id = readFileSync(candidate, 'utf8').trim().split('\n')[0]!.trim();
        return id === HOST_BRAIN_ID || BRAIN_ID_RE.test(id) ? null : `${candidate} doesn't hold a brain id`;
      } catch { return `${candidate} can't be read`; }
    }
    if (dirname(dir) === dir) break;
  }
  const mounts = mountsLoader();
  const nearest = longestPathPrefixMount(mounts.map((m) => ({ ...m, enabled: true })), cwd);
  if (!nearest || mounts.find((m) => m.id === nearest.id)!.enabled !== false) return null;
  return `this directory belongs to brain ${nearest.id}, which is disabled`;
}

/**
 * The brain a command that changes access or stores private data acts on: --brain, then GBRAIN_BRAIN_ID, then the
 * session's directory, then host. Throws when the directory names a brain that can't be used, instead of taking host.
 */
export function selectedBrainId(explicit: string | null | undefined = getCliOptions().brain): string {
  const named = explicit || process.env.GBRAIN_BRAIN_ID;
  const why = named ? null
    : named === undefined && cwdDotenvAssignsKey('GBRAIN_BRAIN_ID') ? 'a .env file in this directory sets GBRAIN_BRAIN_ID to a value gbrain did not use'
      : unusableFolderBrain();
  if (why) {
    throw new GBrainError('No brain was chosen, and nothing was changed', why,
      "Name the brain with --brain <id>, or use --brain host for this computer's own brain", undefined, 'invalid_brain_id');
  }
  return resolveBrainId(explicit);
}

/** The refusal for a command that works only on host when another brain is selected; null when host is. */
export function hostOnlyRefusal(command: string): string | null {
  const brainId = selectedBrainId();
  return brainId === HOST_BRAIN_ID ? null
    : `${command} works only on this computer's own brain (host), and this command selects brain ${brainId}. Nothing was changed.`;
}

/** How a command that changes access names the brain it opened: its id, and for host the variable that picked its database, if one did. */
export function brainLabel(brainId: string): string {
  const source = brainId === HOST_BRAIN_ID ? getDbUrlSource() : null;
  return `Brain: ${brainId}${source?.startsWith('env:') ? ` (database from ${source.slice(4)})` : ''}`;
}

/**
 * ` --brain <id>` for a hand-written command line, so it acts on this brain from any directory. Empty on an install
 * with one brain, where there is nothing to choose; an unreadable mounts file counts as more than one.
 */
export function brainFlagText(brainId: string): string {
  if (brainId === HOST_BRAIN_ID && !hasOtherBrain(loadMounts)) return '';
  return ` --brain ${brainId}`;
}

/**
 * A1 explicit routing for a recovery command: `--brain <id>` naming the brain
 * this process resolved, so the fix acts on that brain when it is run later
 * from another directory or under a different GBRAIN_BRAIN_ID / .gbrain-mount.
 * Empty when resolution fails (the fix then keeps today's ambient routing).
 */
export function brainRoutingArgs(): string[] {
  try {
    return ['--brain', resolveBrainId(getCliOptions().brain)];
  } catch {
    return [];
  }
}

/** Exposed for tests. */
export const __testing = {
  readDotfileWalk,
  longestPathPrefixMount,
  DOTFILE,
  BRAIN_ID_RE,
};
