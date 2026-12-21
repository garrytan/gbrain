/**
 * Standalone CLI `gbrain lint` brain/mount resolution and connection helpers.
 * Extracted from src/commands/lint.ts to keep the lint module focused and
 * reuse shared thin-client, mount, and missing-brain guards cleanly.
 */
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadConfig, isThinClient, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { overlayMountConfig, tryLoadConfig } from '../cli/safe-config.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { EngineConfig } from '../core/types.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import { suppressConnectRootRefresh } from '../core/persistence/filesystem-guard.ts';

export interface SelectedLintBrain {
  brainId: string;
  baseCfg: GBrainConfig | null;
  engineCfg: EngineConfig | null;
  isMount: boolean;
}

function lstatIsSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch { // silent-read-ok: missing or unreadable path is treated as non-symlink
    return false;
  }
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

/**
 * Resolve which brain standalone `gbrain lint` targets, reusing the shared CLI
 * thin-client and mount-resolution semantics (src/cli/main.ts:607-648):
 * 1. Thin clients refuse explicit `--brain` and ignore ambient `GBRAIN_BRAIN_ID` / `.gbrain-mount`.
 * 2. When a target path is supplied and neither `--brain` nor `GBRAIN_BRAIN_ID` is set,
 *    resolve from the target directory (or symlink realpath dirname) BEFORE `process.cwd()`
 *    so a CWD inside mount A never hijacks linting a host or mount B path.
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
    return { brainId: 'host', baseCfg: hostCfg, engineCfg: null, isMount: false };
  }

  const { resolveBrainId } = await import('../core/brain-resolver.ts');
  const { HOST_BRAIN_ID, loadMounts, mountToEngineConfig, UnknownBrainError } = await import('../core/brain-registry.ts');
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizing caller target path to probe .gbrain-mount / mount path-prefix
  const probeDir = targetPath ? (targetIsFile ? dirname(resolve(targetPath)) : resolve(targetPath)) : undefined;
  let brainId = resolveBrainId(cliBrain, probeDir);
  if (
    brainId === HOST_BRAIN_ID &&
    !cliBrain &&
    !process.env.GBRAIN_BRAIN_ID &&
    targetPath &&
    targetIsFile &&
    lstatIsSymlink(targetPath)
  ) {
    try {
      brainId = resolveBrainId(null, dirname(realpathSync.native(targetPath)));
    } catch { // silent-read-ok: broken or unreadable symlink leaf falls back to host resolution
      // keep host resolution
    }
  }

  if (brainId === HOST_BRAIN_ID) {
    const resolvedHost = strictHostConfig ? loadConfig() : hostCfg;
    const engineCfg = hostHasConfiguredEngine(resolvedHost) ? toEngineConfig(resolvedHost) : null;
    return { brainId, baseCfg: resolvedHost, engineCfg, isMount: false };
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
  return { brainId, baseCfg, engineCfg, isMount: true };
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
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[lint] warning: could not load brain configuration (${reason}); running report-only without DB-backed sync scope.`);
    return { brainId: 'host', baseCfg: null, engineCfg: null, isMount: false };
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
    const reason = err instanceof Error ? err.message : String(err);
    console.error(`[lint] warning: could not open configured brain database (${reason}); running report-only without DB-backed sync scope.`);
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
    // (e.g. <managedRoot>/notes/linked-dir/evil.md), walk lexical ancestors so the path is
    // still attributed to its enclosing source and refused by runLintCore rather than
    // falling back to an unscoped direct disk write.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- walking upward from caller targetProbeDir only to check registered source ownership
    let anc = dirname(resolve(targetProbeDir));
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
  if (!owner && targetIsFile && lstatIsSymlink(target)) {
    try {
      owner = await findOwner(dirname(realpathSync.native(target)));
    } catch { // silent-read-ok: unreadable symlink target falls back to unscoped report-only
      // leave owner null
    }
  }
  return owner;
}
