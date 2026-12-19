/**
 * Host-OS filesystem, LaunchAgent, and config bindings for macOS removable-volume
 * TCC checks (#12680). Keeps `src/core/macos-removable-volume.ts` pure and
 * embeddable-core compliant (zero direct fs/env/config reads in core).
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { loadConfig } from '../core/config.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { getWorktreeBinding, readManagedMode } from '../core/persistence/ownership.ts';
import { launchdPlistPath } from '../core/serve-service.ts';
import {
  assessMacOsLaunchAgentUpgradeRisk,
  assertRemovableVolumeReadable,
  classifyRemovableVolumeTccFailure,
  findRemovableVolumeTccFailures,
  probeDirectoryReadAccess,
  removableVolumeTccOpError,
  resolveMacOsVolumeProbe,
  type ConfiguredLocalPath,
  type DirectoryReadProbeResult,
  type InstallMethodKind,
  type MacOsRemovableVolumeUpgradeRisk,
  type MacOsVolumeProbeOpts,
  type RemovableVolumeTccFailure,
} from '../core/macos-removable-volume.ts';

function readServeLauncherExternal(): boolean {
  try {
    return loadConfig()?.self_upgrade?.serve_launcher === 'external';
  } catch { // silent-read-ok: unreadable or missing config.json simply means no external serve launcher is declared
    return false;
  }
}

/** Build default host probes (fs + LaunchAgent plist + serve_launcher config), overridable per call or via test seam. */
export function hostMacOsVolumeProbe(
  overrides?: MacOsVolumeProbeOpts,
): MacOsVolumeProbeOpts & { statSync: NonNullable<MacOsVolumeProbeOpts['statSync']>; readdirSync: NonNullable<MacOsVolumeProbeOpts['readdirSync']> } {
  const merged = resolveMacOsVolumeProbe(overrides);
  const platform = merged.platform ?? process.platform;
  const home = merged.home ?? process.env.HOME ?? homedir();
  return {
    ...merged,
    platform,
    lstatSync: merged.lstatSync ?? lstatSync,
    readlinkSync: merged.readlinkSync ?? readlinkSync,
    statSync: merged.statSync ?? statSync,
    readdirSync: merged.readdirSync ?? ((p: string) => readdirSync(p)),
    hasLaunchAgent: merged.hasLaunchAgent ?? (platform === 'darwin' && existsSync(launchdPlistPath(home))),
    serveLauncherExternal: merged.serveLauncherExternal ?? readServeLauncherExternal(),
  };
}

export function probeHostDirectoryReadAccess(targetPath: string, overrides?: MacOsVolumeProbeOpts): DirectoryReadProbeResult {
  return probeDirectoryReadAccess(targetPath, hostMacOsVolumeProbe(overrides));
}

export function assertHostRemovableVolumeReadable(
  targetPath: string,
  opts: { sourceId?: string; operation?: string; probe?: MacOsVolumeProbeOpts } = {},
): void {
  assertRemovableVolumeReadable(targetPath, {
    sourceId: opts.sourceId,
    operation: opts.operation,
    probe: hostMacOsVolumeProbe(opts.probe),
  });
}

/** Throw a structured removable-volume TCC OperationError when `err` is an EPERM/EACCES failure on a macOS removable volume. */
export function throwIfHostRemovableVolumeTcc(
  targetPath: string,
  err: unknown,
  opts: { sourceId?: string; operation?: string; probe?: MacOsVolumeProbeOpts } = {},
): void {
  if (!err) return;
  const tcc = classifyRemovableVolumeTccFailure(targetPath, err, hostMacOsVolumeProbe(opts.probe));
  if (tcc) throw removableVolumeTccOpError(tcc, { sourceId: opts.sourceId, operation: opts.operation });
}

/**
 * Collect configured local paths from a connected engine's sources (including
 * managed persistence host worktree bindings) and config.json, preserving
 * sourceId attribution whenever a source matches a bare config path.
 */
export async function collectConfiguredLocalPaths(engine?: BrainEngine | null): Promise<ConfiguredLocalPath[]> {
  const byPath = new Map<string, ConfiguredLocalPath>();
  const add = (path: string | null | undefined, sourceId?: string) => {
    if (!path || typeof path !== 'string') return;
    const trimmed = path.trim();
    if (!trimmed) return;
    const existing = byPath.get(trimmed);
    if (existing) {
      if (!existing.sourceId && sourceId) existing.sourceId = sourceId;
      return;
    }
    byPath.set(trimmed, sourceId ? { sourceId, path: trimmed } : { path: trimmed });
  };
  if (engine) {
    try {
      const rows = await engine.listAllSources();
      for (const row of rows) add(row.local_path, row.id);
      let managed = false;
      try {
        managed = await readManagedMode(engine);
      } catch (err) { // silent-read-ok: pre-migration or unmanaged engine without persistence_mode config
        rethrowCapabilityRefusal(err);
      }
      if (managed) {
        for (const row of rows) {
          let binding = null;
          try {
            binding = await getWorktreeBinding(engine, row.id);
          } catch (err) { // silent-read-ok: source without a host worktree binding or pre-migration persistence tables
            rethrowCapabilityRefusal(err);
          }
          if (binding?.local_path) {
            const boundPath = binding.relative_path && binding.relative_path !== '.'
              ? join(binding.local_path, binding.relative_path)
              : binding.local_path;
            add(boundPath, row.id);
          }
        }
      }
    } catch (err) { // silent-read-ok: pre-migration or disconnected engine may not expose sources table during advisory upgrade checks
      rethrowCapabilityRefusal(err);
    }
    try {
      const syncRepo = await engine.getConfig('sync.repo_path');
      if (syncRepo) add(syncRepo);
    } catch (err) { // silent-read-ok: pre-migration or disconnected engine may not expose config table during advisory upgrade checks
      rethrowCapabilityRefusal(err);
    }
  }
  try {
    const cfg = loadConfig() as Record<string, unknown> | null;
    if (cfg) {
      const syncCfg = cfg.sync as { repo_path?: unknown } | undefined;
      if (typeof syncCfg?.repo_path === 'string') add(syncCfg.repo_path);
      if (typeof cfg.repo_path === 'string') add(cfg.repo_path);
      if (typeof cfg.pglite_data_dir === 'string') add(cfg.pglite_data_dir);
    }
  } catch { // silent-read-ok: missing/malformed config.json still allows DB sources to be probed
  }
  return [...byPath.values()];
}

export function findHostRemovableVolumeTccFailures(
  paths: ReadonlyArray<ConfiguredLocalPath>,
  overrides?: MacOsVolumeProbeOpts,
): Array<{ sourceId?: string; failure: RemovableVolumeTccFailure }> {
  return findRemovableVolumeTccFailures(paths, hostMacOsVolumeProbe(overrides));
}

export function assessHostMacOsLaunchAgentUpgradeRisk(input: {
  sourcePaths: ReadonlyArray<ConfiguredLocalPath>;
  probe?: MacOsVolumeProbeOpts;
}): MacOsRemovableVolumeUpgradeRisk | null {
  return assessMacOsLaunchAgentUpgradeRisk({
    sourcePaths: input.sourcePaths,
    probe: hostMacOsVolumeProbe(input.probe),
  });
}

/**
 * Best-effort macOS removable-volume warning helper for `gbrain upgrade` preflight
 * and post-upgrade summary (never throws or aborts an upgrade).
 */
export async function checkUpgradeMacOsRemovableVolumeRisk(
  installMethod: InstallMethodKind,
  opts?: { engine?: BrainEngine | null; probe?: MacOsVolumeProbeOpts },
): Promise<MacOsRemovableVolumeUpgradeRisk | null> {
  const probe = hostMacOsVolumeProbe({ ...(opts?.probe ?? {}), installMethod });
  if ((probe.platform ?? process.platform) !== 'darwin') return null;
  const paths = await collectConfiguredLocalPaths(opts?.engine ?? null);
  return assessMacOsLaunchAgentUpgradeRisk({ sourcePaths: paths, probe });
}
