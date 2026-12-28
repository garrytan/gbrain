/**
 * Host-OS filesystem, LaunchAgent, and config bindings for macOS removable-volume
 * TCC checks (#12680). Keeps `src/core/macos-removable-volume.ts` pure and
 * embeddable-core compliant (zero direct fs/env/config reads in core).
 */
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { gbrainPath, isThinClient, loadConfig, toEngineConfig } from '../core/config.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { hostIdFor } from '../core/persistence/identity.ts';
import { getWorktreeBinding, readManagedMode } from '../core/persistence/ownership.ts';
import { OperationError } from '../core/ops/contract.ts';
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
  if (platform !== 'darwin') {
    return {
      ...merged,
      platform,
      lstatSync: merged.lstatSync ?? lstatSync,
      readlinkSync: merged.readlinkSync ?? readlinkSync,
      statSync: merged.statSync ?? statSync,
      readdirSync: merged.readdirSync ?? ((p: string) => readdirSync(p)),
      hasLaunchAgent: merged.hasLaunchAgent ?? false,
      serveLauncherExternal: merged.serveLauncherExternal ?? false,
    };
  }
  const home = merged.home ?? process.env.HOME ?? homedir();
  return {
    ...merged,
    platform,
    lstatSync: merged.lstatSync ?? lstatSync,
    readlinkSync: merged.readlinkSync ?? readlinkSync,
    statSync: merged.statSync ?? statSync,
    readdirSync: merged.readdirSync ?? ((p: string) => readdirSync(p)),
    hasLaunchAgent: merged.hasLaunchAgent ?? existsSync(launchdPlistPath(home)),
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

/**
 * Re-throw an already-structured OperationError or a classified macOS removable-volume
 * TCC failure for a raw operator path (normalizing relative paths without calling path.resolve).
 */
export function rethrowHostRemovableVolumeTcc(
  rawPath: string,
  err: unknown,
  operation: 'import' | 'sync' | 'watch' | 'serve' | 'doctor',
  opts?: MacOsVolumeProbeOpts,
): void {
  if (err instanceof OperationError) throw err;
  const candidatePath = rawPath.startsWith('/') ? rawPath : `${process.cwd()}/${rawPath}`;
  const tcc = classifyRemovableVolumeTccFailure(candidatePath, err, hostMacOsVolumeProbe(opts));
  if (tcc) throw removableVolumeTccOpError(tcc, { operation });
}

/**
 * Collect configured local paths owned by this host from a connected engine's
 * sources (respecting managed persistence host ownership) and config.json,
 * preserving sourceId attribution whenever a source matches a bare config path.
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
      let managed = false;
      try {
        managed = await readManagedMode(engine);
      } catch (err) { // silent-read-ok: pre-migration or unmanaged engine without persistence_mode config
        rethrowCapabilityRefusal(err);
      }
      const thisHostId = managed ? hostIdFor(engine) : null;
      for (const row of rows) {
        if (managed) {
          let binding = null;
          try {
            binding = await getWorktreeBinding(engine, row.id, thisHostId);
          } catch (err) { // silent-read-ok: source without a host worktree binding or pre-migration persistence tables
            rethrowCapabilityRefusal(err);
          }
          if (binding) {
            if (binding.owner_host_id === thisHostId && binding.state === 'active' && binding.local_path) {
              const boundPath = binding.relative_path && binding.relative_path !== '.'
                ? join(binding.local_path, binding.relative_path)
                : binding.local_path;
              add(boundPath, row.id);
            }
            continue;
          }
        }
        add(row.local_path, row.id);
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
      if (typeof cfg.database_path === 'string') add(cfg.database_path);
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
 * and post-upgrade summary (never throws or aborts an upgrade). When `engine` is
 * omitted on macOS, opens a short-lived read connection to discover DB-registered
 * `sources.local_path` and managed worktree bindings (falling back to file-plane
 * `config.json` `database_path` / `repo_path` when the DB is unavailable or locked).
 */
export async function checkUpgradeMacOsRemovableVolumeRisk(
  installMethod: InstallMethodKind,
  opts?: { engine?: BrainEngine | null; probe?: MacOsVolumeProbeOpts },
): Promise<MacOsRemovableVolumeUpgradeRisk | null> {
  const probe = hostMacOsVolumeProbe({ ...(opts?.probe ?? {}), installMethod });
  if ((probe.platform ?? process.platform) !== 'darwin') return null;
  let engine: BrainEngine | null = opts?.engine ?? null;
  let opened: BrainEngine | null = null;
  if (opts?.engine === undefined) {
    try {
      const cfg = loadConfig();
      if (cfg && !isThinClient(cfg)) {
        const [{ heldLockFor }, { probeStatus }, { guardMissingBrainAtLock, missingBrainRefusal }] = await Promise.all([
          import('../core/pglite-lock.ts'),
          import('../mcp/status-mode.ts'),
          import('./doctor/missing-brain.ts'),
        ]);
        const status = probeStatus();
        const pgliteDir = cfg.database_path ?? gbrainPath('brain.pglite');
        const localDbDir = !cfg.database_url ? pgliteDir : null;
        const localMissingOrBusy = Boolean(
          heldLockFor(pgliteDir)
          || missingBrainRefusal()
          || status !== null
          || (localDbDir && !existsSync(join(localDbDir, 'PG_VERSION'))),
        );
        if (!localMissingOrBusy && (cfg.database_url || localDbDir)) {
          const releaseGuard = guardMissingBrainAtLock();
          try {
            const { createEngine } = await import('../core/engine-factory.ts');
            const engineCfg = toEngineConfig(cfg);
            const candidate = await createEngine(engineCfg);
            await candidate.connect(engineCfg);
            opened = candidate;
            engine = candidate;
          } finally {
            releaseGuard();
          }
        }
      }
    } catch { // silent-read-ok: best-effort DB discovery during upgrade preflight; locked/missing/unreachable DB falls back to config.json paths without creating a datastore
    }
  }
  try {
    const paths = await collectConfiguredLocalPaths(engine);
    return assessMacOsLaunchAgentUpgradeRisk({ sourcePaths: paths, probe });
  } finally {
    if (opened) {
      try { await opened.disconnect(); } catch { // silent-read-ok: best-effort teardown of short-lived upgrade preflight engine
      }
    }
  }
}
