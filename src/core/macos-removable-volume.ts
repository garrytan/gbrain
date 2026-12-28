/**
 * Pure macOS removable-volume (/Volumes/<name>/...) TCC failure detection and
 * actionable operator guidance (#12680).
 *
 * When `gbrain` runs under a macOS LaunchAgent (`com.gbrain.serve` or an
 * external LaunchAgent) against a brain or source on an external SSD /
 * removable volume, macOS Removable Volumes privacy controls (TCC) can fail
 * filesystem reads with `EPERM` or `EACCES` — especially after an in-place
 * upgrade replaces an ad-hoc-signed standalone `gbrain-darwin-arm64` binary
 * and changes its Mach-O `cdhash`.
 *
 * This module is pure (embeddable-core compliant, zero direct fs/env/config
 * reads): every host probe is passed in by callers or supplied by
 * `src/commands/macos-removable-volume-host.ts`.
 */
import { posix, resolve } from 'node:path';
import type { Action } from './agent-output.ts';
import { INSTALL_PIN } from './install-ref.ts';
import { opError, type OperationError } from './ops/contract.ts';

export const MACOS_REMOVABLE_VOLUME_UPGRADE_DOCS = 'docs/guides/upgrades-auto-update.md#macos-launchagent-removable-volumes';
export const MACOS_REMOVABLE_VOLUME_TROUBLESHOOT_DOCS = 'docs/guides/troubleshooting.md#macos-removable-volume-tcc';

export type InstallMethodKind = 'binary' | 'bun' | 'bun-link' | 'unknown';

/** System / boot volume names under /Volumes that are not removable volumes. */
const SYSTEM_VOLUME_NAMES = new Set([
  'macintosh hd',
  'macintosh hd - data',
  'preboot',
  'recovery',
  'vm',
  'update',
  'xart',
  'iscpreboot',
  'hardware',
]);

export interface MacOsVolumeProbeOpts {
  platform?: NodeJS.Platform;
  /** Override boot-volume detection for a `/Volumes/<name>` mount path. */
  isBootVolume?: (volumeMount: string) => boolean;
  lstatSync?: (p: string) => { isSymbolicLink(): boolean; isDirectory(): boolean };
  readlinkSync?: (p: string) => string;
  statSync?: (p: string) => { isDirectory(): boolean };
  readdirSync?: (p: string) => string[];
  /** True when a LaunchAgent plist (`com.gbrain.serve`) is installed on this host. */
  hasLaunchAgent?: boolean;
  /** True when `self_upgrade.serve_launcher === 'external'` is configured. */
  serveLauncherExternal?: boolean;
  /** Override install method detection (`binary` vs `bun` vs `bun-link`). */
  installMethod?: InstallMethodKind;
  /** Override home directory when probing LaunchAgent plist presence. */
  home?: string;
}

export interface RemovableVolumeTccFailure {
  code: 'source_root_unreadable';
  reason: 'permission_denied';
  subreason: 'macos_removable_volume_tcc';
  path: string;
  volumeName: string;
  errno: 'EPERM' | 'EACCES';
  rawMessage: string;
  launchAgentContext: boolean;
  installMethod: InstallMethodKind;
}

export type DirectoryReadProbeResult =
  | { ok: true }
  | { ok: false; kind: 'missing'; errno: 'ENOENT' | 'ENOTDIR'; error: unknown }
  | { ok: false; kind: 'not_directory' }
  | { ok: false; kind: 'permission_denied'; errno: 'EPERM' | 'EACCES'; tcc: RemovableVolumeTccFailure | null; error: unknown }
  | { ok: false; kind: 'other'; errno: string; error: unknown };

export interface ConfiguredLocalPath {
  sourceId?: string;
  path: string;
}

export interface MacOsRemovableVolumeUpgradeRisk {
  kind: 'blocked' | 'ad_hoc_cdhash_churn';
  removablePaths: ConfiguredLocalPath[];
  blockedFailures: RemovableVolumeTccFailure[];
  installMethod: InstallMethodKind;
  launchAgentMode: 'built-in' | 'external' | 'none';
  message: string;
  docs: string;
}

let _testProbe: MacOsVolumeProbeOpts | null = null;

/** Test seam (R2-clean, no mock.module) to inject platform/fs/LaunchAgent probes. Pass null to restore. */
export function _setMacOsRemovableVolumeProbeForTests(opts: MacOsVolumeProbeOpts | null): void {
  _testProbe = opts;
}

/** True when macOS removable-volume probes are active (on darwin or under an injected darwin test probe). */
export function isMacOsVolumeCheckActive(): boolean {
  return (_testProbe?.platform ?? process.platform) === 'darwin';
}

/** Merge any active test seam with caller-supplied probe options. */
export function resolveMacOsVolumeProbe(opts?: MacOsVolumeProbeOpts): MacOsVolumeProbeOpts {
  if (!_testProbe) return opts ?? {};
  if (!opts) return _testProbe;
  return { ...opts, ..._testProbe };
}

/** Extract `<name>` from `/Volumes/<name>` or `/Volumes/<name>/...`, or null otherwise. */
export function extractMacOsVolumeName(targetPath: string): string | null {
  if (!targetPath) return null;
  const normalized = posix.normalize(targetPath);
  if (!normalized.startsWith('/Volumes/')) return null;
  const rest = normalized.slice('/Volumes/'.length);
  if (!rest) return null;
  const slash = rest.indexOf('/');
  const name = slash === -1 ? rest : rest.slice(0, slash);
  if (!name || name === '.' || name === '..') return null;
  return name;
}

function isBootVolume(volumeMount: string, volumeName: string, probe: MacOsVolumeProbeOpts): boolean {
  if (SYSTEM_VOLUME_NAMES.has(volumeName.toLowerCase())) return true;
  if (probe.isBootVolume) return probe.isBootVolume(volumeMount);
  if (probe.lstatSync && probe.readlinkSync) {
    try {
      const st = probe.lstatSync(volumeMount);
      if (st.isSymbolicLink()) {
        return probe.readlinkSync(volumeMount) === '/';
      }
    } catch { // silent-read-ok: EPERM/EACCES on /Volumes/<name> is consistent with a TCC-protected removable volume, not root symlink `/`
    }
  }
  return false;
}

/**
 * True when `targetPath` resides on a macOS removable volume (`/Volumes/<name>/...`)
 * excluding root/Data boot and APFS system volumes. Always false on non-darwin platforms.
 */
export function isMacOsRemovableVolumePath(targetPath: string, opts?: MacOsVolumeProbeOpts): boolean {
  const probe = resolveMacOsVolumeProbe(opts);
  const platform = probe.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  const volumeName = extractMacOsVolumeName(targetPath);
  if (!volumeName) return false;
  const volumeMount = `/Volumes/${volumeName}`;
  return !isBootVolume(volumeMount, volumeName, probe);
}

/** Extract `EPERM` or `EACCES` from a Node errno error, nested cause, or git/child stderr text. */
export function extractPermissionErrno(err: unknown): 'EPERM' | 'EACCES' | null {
  if (!err) return null;
  const directCode = (err as { code?: unknown }).code;
  if (directCode === 'EPERM' || directCode === 'EACCES') return directCode;
  const cause = (err as { cause?: unknown }).cause;
  if (cause && cause !== err) {
    const nested = extractPermissionErrno(cause);
    if (nested) return nested;
  }
  const stderr = typeof (err as { stderr?: unknown }).stderr === 'string'
    ? (err as { stderr: string }).stderr
    : Buffer.isBuffer((err as { stderr?: unknown }).stderr)
      ? (err as { stderr: Buffer }).stderr.toString('utf8')
      : '';
  const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const combined = `${stderr}\n${msg}`;
  if (/operation not permitted|\bEPERM\b/i.test(combined)) return 'EPERM';
  if (/permission denied|\bEACCES\b/i.test(combined)) return 'EACCES';
  return null;
}

export function detectRuntimeInstallMethod(opts?: MacOsVolumeProbeOpts): InstallMethodKind {
  const probe = resolveMacOsVolumeProbe(opts);
  if (probe.installMethod) return probe.installMethod;
  const execPath = process.execPath || '';
  const argv1 = process.argv[1] || '';
  if (execPath.includes('node_modules') || argv1.includes('node_modules')) return 'bun';
  if (execPath.endsWith('/gbrain') || execPath.endsWith('\\gbrain.exe') || /^(\/\$bunfs\/|[A-Za-z]:[\\/]~BUN[\\/])/.test(argv1)) {
    return 'binary';
  }
  return 'unknown';
}

/**
 * Classify an error reading `targetPath` as a macOS removable-volume TCC block,
 * or null when not on macOS, not a removable volume, or not EPERM/EACCES.
 */
export function classifyRemovableVolumeTccFailure(
  targetPath: string,
  err: unknown,
  opts?: MacOsVolumeProbeOpts,
): RemovableVolumeTccFailure | null {
  const probe = resolveMacOsVolumeProbe(opts);
  if (!isMacOsRemovableVolumePath(targetPath, probe)) return null;
  const errno = extractPermissionErrno(err);
  if (!errno) return null;
  const volumeName = extractMacOsVolumeName(targetPath)!;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const launchAgentContext = Boolean(probe.hasLaunchAgent || probe.serveLauncherExternal);
  return {
    code: 'source_root_unreadable',
    reason: 'permission_denied',
    subreason: 'macos_removable_volume_tcc',
    path: targetPath,
    volumeName,
    errno,
    rawMessage,
    launchAgentContext,
    installMethod: detectRuntimeInstallMethod(probe),
  };
}

/**
 * Probe whether `targetPath` is a readable directory using injected statSync + readdirSync
 * (never existsSync, which silently swallows EPERM/EACCES as false).
 */
export function probeDirectoryReadAccess(
  targetPath: string,
  opts: MacOsVolumeProbeOpts & { statSync: NonNullable<MacOsVolumeProbeOpts['statSync']>; readdirSync: NonNullable<MacOsVolumeProbeOpts['readdirSync']> },
): DirectoryReadProbeResult {
  const probe = resolveMacOsVolumeProbe(opts);
  const doStat = probe.statSync ?? opts.statSync;
  const doReaddir = probe.readdirSync ?? opts.readdirSync;
  try {
    const st = doStat(targetPath);
    if (!st.isDirectory()) return { ok: false, kind: 'not_directory' };
    doReaddir(targetPath);
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { ok: false, kind: 'missing', errno: code, error };
    }
    const perm = extractPermissionErrno(error);
    if (perm) {
      return {
        ok: false,
        kind: 'permission_denied',
        errno: perm,
        tcc: classifyRemovableVolumeTccFailure(targetPath, error, probe),
        error,
      };
    }
    return { ok: false, kind: 'other', errno: typeof code === 'string' && code ? code : 'UNKNOWN', error };
  }
}

/** Format a clear, actionable operator message for a macOS removable-volume TCC block. */
export function formatRemovableVolumeTccMessage(
  failure: RemovableVolumeTccFailure,
  opts: { sourceId?: string; operation?: string } = {},
): string {
  const subject = opts.sourceId
    ? `Source "${opts.sourceId}" at ${failure.path}`
    : failure.path;
  const opPrefix = opts.operation ? `${opts.operation} blocked: ` : '';
  return (
    `${opPrefix}cannot read ${subject} (${failure.errno}): macOS Removable Volumes / Files & Folders privacy controls (TCC) or volume permissions denied access to volume "${failure.volumeName}". ` +
    'Under a macOS LaunchAgent, upgrading an ad-hoc-signed standalone gbrain-darwin-arm64 binary changes its code signature hash (cdhash) and revokes prior Removable Volumes authorization. ' +
    'Next steps: re-authorize the upgraded executable for Removable Volumes in System Settings -> Privacy & Security -> Files & Folders (do not grant broad Full Disk Access when scoped Removable Volumes access suffices), ' +
    'or use a Bun package install (`bun install -g ' + INSTALL_PIN + '`) or a declared external launcher (`gbrain config set self_upgrade.serve_launcher external`), ' +
    'then verify background access with `gbrain doctor --only commit_notifier --json` (or `gbrain doctor --only default_source_local_path --json` for the current shell). ' +
    'See ' + MACOS_REMOVABLE_VOLUME_TROUBLESHOOT_DOCS + '.'
  );
}

/**
 * Build an AGENT_OPERATOR v1 Action for a macOS removable-volume TCC block.
 * Omits `argv` so agents relay `user_message` to the user instead of
 * self-referentially re-running `gbrain doctor`, while keeping the read-only
 * doctor check in `verify`.
 */
export function removableVolumeTccAction(opts: {
  docs?: string;
  verifyCheck?: string;
  why?: string;
  userMessage?: string;
} = {}): Action {
  const verifyCheck = opts.verifyCheck ?? 'commit_notifier';
  return {
    consent: [],
    actor: 'user',
    requires_exclusive: false,
    docs: opts.docs ?? MACOS_REMOVABLE_VOLUME_TROUBLESHOOT_DOCS,
    why: opts.why ?? 'macOS binds Removable Volumes TCC grants for ad-hoc-signed binaries to their cdhash; re-authorizing Removable Volumes in System Settings (or switching to a Bun install or external launcher) requires the host user.',
    user_message: opts.userMessage ?? (
      'Re-authorize the upgraded gbrain executable for Removable Volumes in macOS System Settings -> Privacy & Security -> Files & Folders ' +
      '(scoped to Removable Volumes; do not grant broad Full Disk Access when scoped access suffices), ' +
      'or switch to a Bun package install (`bun install -g ' + INSTALL_PIN + '`) or a declared external launcher (`gbrain config set self_upgrade.serve_launcher external`), ' +
      'then verify with `gbrain doctor --only ' + verifyCheck + ' --json`.'
    ),
    verify: { argv: ['gbrain', 'doctor', '--only', verifyCheck, '--json'] },
  };
}

/** Build a contract-compliant AGENT_OPERATOR v1 OperationError for a removable-volume TCC failure. */
export function removableVolumeTccOpError(
  failure: RemovableVolumeTccFailure,
  opts: { sourceId?: string; operation?: string } = {},
): OperationError {
  const message = formatRemovableVolumeTccMessage(failure, opts);
  const suggestion =
    'Re-authorize the executable for Removable Volumes in macOS System Settings -> Privacy & Security -> Files & Folders (scoped to Removable Volumes, not broad Full Disk Access), ' +
    'or switch to a Bun package install (`bun install -g ' + INSTALL_PIN + '`) or a declared external launcher (`gbrain config set self_upgrade.serve_launcher external`), ' +
    'then run `gbrain doctor --only default_source_local_path --json` to verify.';
  return opError('source_root_unreadable', message, suggestion, {
    reason: 'permission_denied',
    detail: `${failure.errno}:${failure.path}`,
    docs: MACOS_REMOVABLE_VOLUME_TROUBLESHOOT_DOCS,
    retryable: false,
    why: 'macOS binds Removable Volumes TCC grants for ad-hoc-signed binaries to their cdhash, so replacing a standalone binary under a LaunchAgent revokes volume access until re-authorized.',
    fix: removableVolumeTccAction({ docs: MACOS_REMOVABLE_VOLUME_UPGRADE_DOCS }),
  });
}

/** Throw a structured removable-volume TCC OperationError when `targetPath` is on a macOS removable volume and unreadable with EPERM/EACCES. */
export function assertRemovableVolumeReadable(
  targetPath: string,
  opts: {
    sourceId?: string;
    operation?: string;
    probe: MacOsVolumeProbeOpts & { statSync: NonNullable<MacOsVolumeProbeOpts['statSync']>; readdirSync: NonNullable<MacOsVolumeProbeOpts['readdirSync']> };
  },
): void {
  if (!isMacOsRemovableVolumePath(targetPath, opts.probe)) return;
  const result = probeDirectoryReadAccess(targetPath, opts.probe);
  if (!result.ok && result.kind === 'permission_denied' && result.tcc) {
    throw removableVolumeTccOpError(result.tcc, { sourceId: opts.sourceId, operation: opts.operation });
  }
}

/**
 * Handle an unreadable directory during `collectSyncableFiles`: on a macOS removable
 * volume root `EPERM`/`EACCES`, throw a clear actionable OperationError instead of
 * silently returning 0 files.
 */
export function handleRemovableVolumeWalkError(
  rootDir: string,
  currentDir: string,
  err: unknown,
  opts?: MacOsVolumeProbeOpts,
): RemovableVolumeTccFailure | null {
  const tcc = classifyRemovableVolumeTccFailure(currentDir, err, opts);
  if (!tcc) return null;
  if (resolve(currentDir) === resolve(rootDir)) {
    throw removableVolumeTccOpError(tcc, { operation: 'import' });
  }
  return tcc;
}

/** Concise one-sentence macOS TCC hint appended to uncheckable-path warnings when applicable. */
export function removableVolumeUncheckableHint(
  rootPath: string | undefined,
  entries: ReadonlyArray<{ code: string }>,
  opts?: MacOsVolumeProbeOpts,
): string {
  if (!rootPath || !isMacOsRemovableVolumePath(rootPath, opts)) return '';
  if (!entries.some((e) => e.code === 'EPERM' || e.code === 'EACCES')) return '';
  const vol = extractMacOsVolumeName(rootPath) ?? rootPath;
  return (
    ` macOS Removable Volumes TCC may have revoked access to volume "${vol}" (for example after upgrading an ad-hoc-signed binary under a LaunchAgent, which changes its cdhash). ` +
    'Re-authorize Removable Volumes in System Settings -> Privacy & Security -> Files & Folders and verify with `gbrain doctor --only default_source_local_path --json` (' + MACOS_REMOVABLE_VOLUME_TROUBLESHOOT_DOCS + ').'
  );
}

/** Probe a list of configured local paths and return every active macOS removable-volume TCC failure. */
export function findRemovableVolumeTccFailures(
  paths: ReadonlyArray<ConfiguredLocalPath>,
  opts: MacOsVolumeProbeOpts & { statSync: NonNullable<MacOsVolumeProbeOpts['statSync']>; readdirSync: NonNullable<MacOsVolumeProbeOpts['readdirSync']> },
): Array<{ sourceId?: string; failure: RemovableVolumeTccFailure }> {
  const seen = new Set<string>();
  const out: Array<{ sourceId?: string; failure: RemovableVolumeTccFailure }> = [];
  for (const item of paths) {
    if (!item.path || seen.has(item.path)) continue;
    seen.add(item.path);
    if (!isMacOsRemovableVolumePath(item.path, opts)) continue;
    const res = probeDirectoryReadAccess(item.path, opts);
    if (!res.ok && res.kind === 'permission_denied' && res.tcc) {
      out.push({ sourceId: item.sourceId, failure: res.tcc });
    }
  }
  return out;
}

/**
 * Assess macOS LaunchAgent + removable-volume TCC risk for `gbrain upgrade`
 * and `gbrain doctor` (`self_upgrade_health`). Returns null when not on macOS
 * or no configured path resides on a removable volume.
 */
export function assessMacOsLaunchAgentUpgradeRisk(input: {
  sourcePaths: ReadonlyArray<ConfiguredLocalPath>;
  probe: MacOsVolumeProbeOpts & { statSync: NonNullable<MacOsVolumeProbeOpts['statSync']>; readdirSync: NonNullable<MacOsVolumeProbeOpts['readdirSync']> };
}): MacOsRemovableVolumeUpgradeRisk | null {
  const probe = resolveMacOsVolumeProbe(input.probe);
  const platform = probe.platform ?? process.platform;
  if (platform !== 'darwin') return null;
  const removablePaths = input.sourcePaths.filter((p) => p.path && isMacOsRemovableVolumePath(p.path, probe));
  if (removablePaths.length === 0) return null;

  const builtIn = Boolean(probe.hasLaunchAgent);
  const external = Boolean(probe.serveLauncherExternal);
  const launchAgentMode: 'built-in' | 'external' | 'none' = builtIn ? 'built-in' : external ? 'external' : 'none';
  const installMethod = detectRuntimeInstallMethod(probe);
  const blocked = findRemovableVolumeTccFailures(removablePaths, { ...input.probe, ...probe }).map((b) => b.failure);

  if (blocked.length > 0) {
    const first = blocked[0]!;
    return {
      kind: 'blocked',
      removablePaths,
      blockedFailures: blocked,
      installMethod,
      launchAgentMode,
      message: formatRemovableVolumeTccMessage(first, { operation: 'macOS removable-volume access' }),
      docs: MACOS_REMOVABLE_VOLUME_TROUBLESHOOT_DOCS,
    };
  }

  if (launchAgentMode === 'none' || installMethod !== 'binary') return null;

  const sample = removablePaths.slice(0, 3).map((p) => (p.sourceId ? `${p.sourceId} (${p.path})` : p.path)).join(', ');
  const more = removablePaths.length > 3 ? ` (+ ${removablePaths.length - 3} more)` : '';
  const launcherLabel = launchAgentMode === 'built-in' ? 'the built-in com.gbrain.serve LaunchAgent' : 'a declared external LaunchAgent';
  return {
    kind: 'ad_hoc_cdhash_churn',
    removablePaths,
    blockedFailures: [],
    installMethod,
    launchAgentMode,
    message:
      `macOS LaunchAgent + removable volume warning: this host runs a standalone gbrain-darwin-arm64 binary under ${launcherLabel} with source(s) on a removable volume (${sample}${more}). ` +
      'Stock standalone binaries carry an ad-hoc signature, so replacing the binary changes its cdhash and can revoke macOS Removable Volumes TCC access (causing EPERM/EACCES in background sync). ' +
      'After upgrading and restarting, re-authorize the upgraded binary for Removable Volumes in System Settings -> Privacy & Security -> Files & Folders (do not grant broad Full Disk Access) and verify with `gbrain doctor --only default_source_local_path --json`, ' +
      'or switch to a Bun package install (`bun install -g ' + INSTALL_PIN + '`) to avoid per-release cdhash churn. See ' + MACOS_REMOVABLE_VOLUME_UPGRADE_DOCS + '.',
    docs: MACOS_REMOVABLE_VOLUME_UPGRADE_DOCS,
  };
}
