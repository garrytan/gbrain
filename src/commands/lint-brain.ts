/**
 * Standalone CLI `gbrain lint` brain/mount resolution and connection helpers.
 * Extracted from src/commands/lint.ts to keep the lint module focused and
 * reuse shared thin-client, mount, and missing-brain guards cleanly.
 */
import { realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { gbrainPath, loadConfig, isThinClient, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { overlayMountConfig, tryLoadConfig } from '../cli/safe-config.ts';
import { redactConnectionInfo } from '../core/audit/redact-connection-info.ts';
import { redactUrlsInText } from '../core/url-redact.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { isManagedBrain } from '../core/cycle/phase-table.ts';
import { suppressConnectRootRefresh } from '../core/persistence/filesystem-guard.ts';

export interface SelectedLintBrain {
  brainId: string;
  baseCfg: GBrainConfig | null;
  engineCfg: EngineConfig | null;
  isMount: boolean;
  explicitlySelected: boolean;
  envSelected: boolean;
}

export function formatLintWarningReason(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactConnectionInfo(redactUrlsInText(raw));
}

export function hostHasConfiguredEngine(cfg: GBrainConfig | null): cfg is GBrainConfig {
  if (!cfg) return false;
  if (cfg.database_url || cfg.database_path) return true;
  if (!cfg.engine) return false;
  switch (cfg.engine) {
    case 'pglite':
    case 'rust':
      return true;
    case 'postgres':
      return false;
    default: {
      const unreachable: never = cfg.engine;
      return unreachable;
    }
  }
}

function normalizeHostConfigForEngine(cfg: GBrainConfig): GBrainConfig {
  if (cfg.database_path || cfg.database_url || !cfg.engine) return cfg;
  switch (cfg.engine) {
    case 'pglite':
      return { ...cfg, database_path: gbrainPath('brain.pglite') };
    case 'rust':
    case 'postgres':
      return cfg;
    default: {
      const unreachable: never = cfg.engine;
      return unreachable;
    }
  }
}

function relativeStrictlyInside(rel: string): boolean {
  return rel !== '' && rel !== '.' && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../');
}

async function probeNaturalTargetBrainId(targetPath: string, targetIsFile: boolean): Promise<string> {
  const { __testing } = await import('../core/brain-resolver.ts');
  const { HOST_BRAIN_ID, loadMounts } = await import('../core/brain-registry.ts');
  const { checkMountPathBoundary, unsafeMountRoutingError } = await import('../core/mount-boundary-guard.ts');
  const probeOne = (dir: string): string => {
    const dotfile = __testing.readDotfileWalk(dir);
    if (dotfile) return dotfile;
    const matched = __testing.longestPathPrefixMount(loadMounts(), dir);
    if (matched) {
      const boundary = checkMountPathBoundary(matched.path);
      if (boundary.unsafe) throw unsafeMountRoutingError(matched, boundary);
      return matched.id;
    }
    return HOST_BRAIN_ID;
  };
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- probing target path against .gbrain-mount and mounts.json
  const probeDir = targetIsFile ? dirname(resolve(targetPath)) : resolve(targetPath);
  let naturalId = probeOne(probeDir);
  if (naturalId === HOST_BRAIN_ID) {
    try {
      const realTarget = realpathSync.native(targetPath);
      const realProbeDir = targetIsFile ? dirname(realTarget) : realTarget;
      if (realProbeDir !== probeDir) {
        naturalId = probeOne(realProbeDir);
      }
    } catch { // silent-read-ok: missing or unreadable target falls back to lexical mount probe
      // keep lexical probe result
    }
  }
  return naturalId;
}

/**
 * Resolve which brain standalone `gbrain lint` targets, reusing the shared CLI
 * thin-client and mount-resolution semantics (src/cli/main.ts:607-648):
 * 1. Thin clients refuse explicit `--brain` and ignore ambient `GBRAIN_BRAIN_ID` / `.gbrain-mount`.
 * 2. When a target path is supplied and neither `--brain` nor `GBRAIN_BRAIN_ID` is set,
 *    resolve from the target directory (or realpath target directory when symlinks/.. cross
 *    into a mounted worktree) BEFORE `process.cwd()` so a CWD inside mount A never hijacks
 *    linting a host or mount B path.
 * 3. Mount configs overlay caller settings via `overlayMountConfig` so host `database_path`
 *    never leaks into a mounted brain's config.
 */
export async function resolveLintBrainTarget(
  targetPath?: string,
  targetIsFile = false,
  explicitBrain?: string | null,
  strictHostConfig = false,
): Promise<SelectedLintBrain> {
  const hostCfg = tryLoadConfig();
  const { getCliOptions, THIN_CLIENT_BRAIN_FLAG_MESSAGE } = await import('../core/cli-options.ts');
  const cliBrain = explicitBrain ?? getCliOptions().brain;
  if (isThinClient(hostCfg)) {
    if (cliBrain) {
      throw opError('invalid_params', THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).');
    }
    return {
      brainId: 'host',
      baseCfg: hostCfg,
      engineCfg: null,
      isMount: false,
      explicitlySelected: false,
      envSelected: false,
    };
  }

  const { resolveBrainId } = await import('../core/brain-resolver.ts');
  const { HOST_BRAIN_ID, loadMounts, mountToEngineConfig, UnknownBrainError } = await import('../core/brain-registry.ts');
  const explicitlySelected = Boolean(cliBrain);
  const envSelected = !explicitlySelected && Boolean(process.env.GBRAIN_BRAIN_ID);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing caller target path to probe .gbrain-mount / mount path-prefix
  const probeDir = targetPath ? (targetIsFile ? dirname(resolve(targetPath)) : resolve(targetPath)) : undefined;
  let brainId = resolveBrainId(cliBrain, probeDir);
  if (brainId === HOST_BRAIN_ID && !explicitlySelected && !envSelected && targetPath) {
    try {
      const realTarget = realpathSync.native(targetPath);
      const realProbeDir = targetIsFile ? dirname(realTarget) : realTarget;
      if (realProbeDir !== probeDir) {
        brainId = resolveBrainId(null, realProbeDir);
      }
    } catch { // silent-read-ok: broken or unreadable symlink leaf falls back to host resolution
      // keep host resolution
    }
  }

  if (brainId === HOST_BRAIN_ID) {
    const resolvedHost = strictHostConfig ? loadConfig() : hostCfg;
    const effectiveHost = resolvedHost && hostHasConfiguredEngine(resolvedHost)
      ? normalizeHostConfigForEngine(resolvedHost)
      : resolvedHost;
    const engineCfg = hostHasConfiguredEngine(effectiveHost) ? toEngineConfig(effectiveHost) : null;
    return {
      brainId,
      baseCfg: effectiveHost,
      engineCfg,
      isMount: false,
      explicitlySelected,
      envSelected,
    };
  }

  const enabled = loadMounts().filter(m => m.enabled !== false);
  const mount = enabled.find(m => m.id === brainId);
  if (!mount) {
    throw new UnknownBrainError(brainId, [HOST_BRAIN_ID, ...enabled.map(m => m.id).sort()]);
  }
  const engineCfg = mountToEngineConfig(mount);
  const baseCfg = overlayMountConfig(
    { engine: mount.engine, database_url: mount.database_url, database_path: mount.database_path },
    hostCfg,
  );
  return {
    brainId,
    baseCfg,
    engineCfg,
    isMount: true,
    explicitlySelected,
    envSelected,
  };
}

export async function selectStandaloneLintBrain(
  target: string,
  targetIsFile: boolean,
  explicitBrain: string | null,
  applyFixes: boolean,
): Promise<SelectedLintBrain> {
  try {
    return await resolveLintBrainTarget(target, targetIsFile, explicitBrain, true);
  } catch (err) {
    const reasonCode = (err as { reason?: string } | null)?.reason;
    const isExplicitOrBrainRefusal =
      (err instanceof OperationError && err.code === 'invalid_params') ||
      reasonCode === 'unknown_brain' ||
      reasonCode === 'invalid_brain_id';
    if (applyFixes || isExplicitOrBrainRefusal) throw err;
    console.error(`[lint] warning: could not load brain configuration (${formatLintWarningReason(err)}); running report-only without DB-backed sync scope.`);
    return {
      brainId: 'host',
      baseCfg: null,
      engineCfg: null,
      isMount: false,
      explicitlySelected: false,
      envSelected: false,
    };
  }
}

export async function openStandaloneLintEngine(
  selectedBrain: SelectedLintBrain,
  applyFixes: boolean,
): Promise<BrainEngine | undefined> {
  if (!selectedBrain.engineCfg) return undefined;
  let probed: BrainEngine | undefined;
  let releaseGuard: (() => void) | undefined;
  const noRetry = process.argv.includes('--no-retry-connect') || process.env.GBRAIN_NO_RETRY_CONNECT === '1';
  try {
    const { missingBrainRefusal, guardMissingBrainAtLock } = await import('./doctor/missing-brain.ts');
    const missing = missingBrainRefusal(selectedBrain.brainId);
    if (missing) throw missing;
    const { createEngine } = await import('../core/engine-factory.ts');
    // Managed Postgres coordinator publication needs poolLongHoldCapacity >= 1 (max >= 2);
    // read-only / dry-run runs keep a minimal single-connection isolated pool.
    const connectCfg = selectedBrain.engineCfg.database_url
      ? { ...selectedBrain.engineCfg, poolSize: applyFixes ? 2 : 1 } as EngineConfig & { poolSize: number }
      : selectedBrain.engineCfg;
    probed = await createEngine(connectCfg);
    if (!applyFixes) suppressConnectRootRefresh(probed);
    if (noRetry) {
      const { withPgliteClosingWaitCap } = await import('../core/pglite-lifecycle.ts');
      withPgliteClosingWaitCap(probed, 0);
    }
    releaseGuard = guardMissingBrainAtLock(selectedBrain.brainId);
    await probed.connect(connectCfg);
    return probed;
  } catch (err) {
    if (probed) {
      await probed.disconnect().catch(() => { /* best-effort cleanup */ });
    }
    if (applyFixes) throw err;
    console.error(`[lint] warning: could not open configured brain database (${formatLintWarningReason(err)}); running report-only without DB-backed sync scope.`);
    return undefined;
  } finally {
    if (probed && noRetry) {
      const { withPgliteClosingWaitCap } = await import('../core/pglite-lifecycle.ts');
      withPgliteClosingWaitCap(probed, undefined);
    }
    releaseGuard?.();
  }
}

export async function resolveStandaloneOwner<T>(
  target: string,
  targetIsFile: boolean,
  targetProbeDir: string,
  findOwner: (dir: string) => Promise<T | null>,
): Promise<T | null> {
  let owner = await findOwner(targetProbeDir);
  if (!owner) {
    // If targetProbeDir traverses an interior symlink pointing outside a registered source
    // (e.g. <managedRoot>/escape_link/../victim.md or <managedRoot>/notes/linked-dir/evil.md),
    // walk lexical ancestors starting at resolve(targetProbeDir) itself so paths that collapse
    // lexically onto a registered source root are still attributed and refused by runLintCore.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walking upward from caller targetProbeDir only to check registered source ownership
    let anc = resolve(targetProbeDir);
    for (;;) {
      const ancOwner = await findOwner(anc);
      if (ancOwner) {
        owner = ancOwner;
        break;
      }
      const next = dirname(anc);
      if (next === anc) break;
      anc = next;
    }
  }
  if (!owner) {
    try {
      const realTarget = realpathSync.native(target);
      const realDir = targetIsFile ? dirname(realTarget) : realTarget;
      owner = await findOwner(realDir);
    } catch { // silent-read-ok: unreadable symlink target falls back to unscoped report-only
      // leave owner null
    }
  }
  return owner;
}

export interface UnownedTargetCheckOpts {
  target: string;
  targetIsFile: boolean;
  targetProbeDir: string;
  applyFixes: boolean;
  selectedBrain: SelectedLintBrain;
  standaloneEngine?: BrainEngine;
  isManaged: boolean;
  listSourceRoots: (engine: BrainEngine, managed: boolean) => Promise<Array<{ id: string; root: string }>>;
  findOwner: (engine: BrainEngine, dir: string, managed: boolean) => Promise<{ id: string; root: string } | null>;
  prefixCrossesGitBoundary: (root: string, prefix: string) => boolean;
}

function findEnclosedRoot(
  realTarget: string,
  roots: Array<{ id: string; root: string }>,
  prefixCrossesGitBoundary: (root: string, prefix: string) => boolean,
): { id: string; root: string } | null {
  for (const r of roots) {
    const rel = relative(realTarget, r.root);
    if (!relativeStrictlyInside(rel)) continue;
    if (prefixCrossesGitBoundary(realTarget, rel.split(sep).join('/'))) continue;
    return r;
  }
  return null;
}

/**
 * Guard standalone `gbrain lint` when `owner === null` in `selectedBrain`:
 * 1. Explicit `--brain <id>` targeting an unregistered path refuses on `--fix` instead of
 *    silently dropping the selected brain and mutating disk unscoped.
 * 2. Ambient `GBRAIN_BRAIN_ID=A` targeting a path owned by brain B (mount or host) refuses
 *    on `--fix` and warns on read-only instead of bypassing brain B's sync/managed guards.
 * 3. A directory target enclosing a registered source root or mounted worktree without an
 *    intervening `.git` boundary refuses on `--fix` and warns on read-only.
 */
export async function checkStandaloneUnownedTarget(opts: UnownedTargetCheckOpts): Promise<void> {
  const {
    target,
    targetIsFile,
    targetProbeDir,
    applyFixes,
    selectedBrain,
    standaloneEngine,
    isManaged,
    listSourceRoots,
    findOwner,
    prefixCrossesGitBoundary,
  } = opts;

  if (isThinClient(selectedBrain.baseCfg)) return;

  if (selectedBrain.explicitlySelected) {
    if (applyFixes) {
      throw opError(
        'source_changed',
        `Target "${target}" does not match any registered source in selected brain "${selectedBrain.brainId}".`,
        `Target a path inside brain "${selectedBrain.brainId}", or omit --brain to route from the target path.`,
      );
    }
    const naturalId = await probeNaturalTargetBrainId(target, targetIsFile);
    if (naturalId !== selectedBrain.brainId) {
      console.error(`[lint] warning: target belongs to brain "${naturalId}" while --brain selected "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    }
    return;
  }

  let realTarget: string | null = null;
  try {
    realTarget = realpathSync.native(target);
  } catch { // silent-read-ok: target existence already verified; skip realpath enclosing check on race
    realTarget = null;
  }

  if (!targetIsFile && realTarget) {
    if (standaloneEngine) {
      const roots = await listSourceRoots(standaloneEngine, isManaged);
      const enclosed = findEnclosedRoot(realTarget, roots, prefixCrossesGitBoundary);
      if (enclosed) {
        if (applyFixes) {
          throw opError(
            'source_changed',
            `Target directory "${target}" encloses registered source "${enclosed.id}" at "${enclosed.root}".`,
            `Run gbrain lint "${enclosed.root}" --fix directly against the registered source root.`,
          );
        }
        console.error(`[lint] warning: target directory encloses registered source "${enclosed.id}" at "${enclosed.root}"; run gbrain lint on the source root directly for DB-backed sync scope.`);
      }
    }

    const { loadMounts } = await import('../core/brain-registry.ts');
    const mountRoots: Array<{ id: string; root: string }> = [];
    for (const m of loadMounts()) {
      if (m.enabled === false) continue;
      let mountRoot: string;
      try {
        mountRoot = realpathSync.native(m.path);
      } catch { // silent-read-ok: fall back to lexical mount path when mount dir is absent
        // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing configured mount path
        mountRoot = resolve(m.path);
      }
      mountRoots.push({ id: m.id, root: mountRoot });
    }
    const enclosedMount = findEnclosedRoot(realTarget, mountRoots, prefixCrossesGitBoundary);
    if (enclosedMount) {
      if (applyFixes) {
        throw opError(
          'source_changed',
          `Target directory "${target}" encloses mounted brain "${enclosedMount.id}" at "${enclosedMount.root}".`,
          `Run gbrain lint "${enclosedMount.root}" --fix directly against the mounted brain.`,
        );
      }
      console.error(`[lint] warning: target directory encloses mounted brain "${enclosedMount.id}" at "${enclosedMount.root}"; run gbrain lint on the mounted path directly for DB-backed sync scope.`);
    }
  }

  if (!selectedBrain.envSelected) return;

  const { HOST_BRAIN_ID } = await import('../core/brain-registry.ts');
  const naturalId = await probeNaturalTargetBrainId(target, targetIsFile);
  if (naturalId === selectedBrain.brainId) return;

  if (naturalId !== HOST_BRAIN_ID) {
    if (applyFixes) {
      throw opError(
        'source_changed',
        `Target "${target}" belongs to mounted brain "${naturalId}", but GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}".`,
        `Re-run with --brain ${naturalId} or unset GBRAIN_BRAIN_ID.`,
      );
    }
    console.error(`[lint] warning: target belongs to mounted brain "${naturalId}" while GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    return;
  }

  // GBRAIN_BRAIN_ID forced a mounted brain while the target lies outside all mounts;
  // check whether the host brain owns or encloses this target before allowing unscoped writes.
  const hostTarget = await resolveLintBrainTarget(target, targetIsFile, HOST_BRAIN_ID, applyFixes);
  if (!hostTarget.engineCfg) return;
  const hostEngine = await openStandaloneLintEngine(hostTarget, applyFixes);
  if (!hostEngine) return;
  try {
    const hostManaged = await isManagedBrain(hostEngine);
    const hostOwner = await resolveStandaloneOwner(
      target,
      targetIsFile,
      targetProbeDir,
      (dir) => findOwner(hostEngine, dir, hostManaged),
    );
    const hostEnclosed = !hostOwner && !targetIsFile && realTarget
      ? findEnclosedRoot(realTarget, await listSourceRoots(hostEngine, hostManaged), prefixCrossesGitBoundary)
      : null;
    if (hostOwner || hostEnclosed) {
      if (applyFixes) {
        throw opError(
          'source_changed',
          `Target "${target}" belongs to brain "${HOST_BRAIN_ID}", but GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}".`,
          `Re-run with --brain ${HOST_BRAIN_ID} or unset GBRAIN_BRAIN_ID.`,
        );
      }
      console.error(`[lint] warning: target belongs to brain "${HOST_BRAIN_ID}" while GBRAIN_BRAIN_ID selected "${selectedBrain.brainId}"; running report-only without DB-backed sync scope.`);
    }
  } finally {
    await hostEngine.disconnect().catch(() => { /* best-effort cleanup */ });
  }
}
