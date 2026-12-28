/**
 * mount_path_boundary check: flags any registered mount in mounts.json or
 * home/config-level .gbrain-mount dotfile whose path captures $HOME, the
 * gbrain config directory, /, or an ancestor.
 *
 * Filesystem-first (runs without a live DB connection and under --fast) so
 * installations blocked by a pre-existing unsafe mount retain working
 * diagnostics and non-destructive recovery guidance.
 */

import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Check } from '../../doctor.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';
import { checkMountPathBoundary, inspectMountsFileBoundary, shellQuotePath } from '../../../core/mount-boundary-guard.ts';
import { getMountsPath, HOST_BRAIN_ID } from '../../../core/brain-registry.ts';
import { configDir as defaultConfigDir } from '../../../core/config.ts';
import { diagnoseInvalidGbrainHome } from '../../../core/gbrain-home-guard.ts';
import { isTrustedDotfile, realpathOrResolve } from '../../../core/path-confine.ts';

const CHECK_NAME = 'mount_path_boundary';
const BRAIN_ID_RE = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

interface UnsafeDotfileFinding {
  path: string;
  mountId: string;
  reason: string;
  boundaryPath: string;
}

function collectBoundaryAncestors(startDir: string, out: Set<string>): void {
  let dir = startDir;
  for (let i = 0; i < 50; i++) {
    out.add(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

function findUnsafeBoundaryDotfiles(opts?: { home?: string; configDir?: string }): UnsafeDotfileFinding[] {
  const home = realpathOrResolve(resolve(opts?.home ?? process.env.HOME ?? homedir()));
  let cfg: string | undefined;
  try {
    cfg = realpathOrResolve(resolve(opts?.configDir ?? defaultConfigDir()));
  } catch { // silent-read-ok: invalid GBRAIN_HOME is diagnosed separately by connection/config checks
    cfg = undefined;
  }
  const dirSet = new Set<string>();
  collectBoundaryAncestors(home, dirSet);
  if (cfg) collectBoundaryAncestors(cfg, dirSet);
  const dirs = Array.from(dirSet);
  const findings: UnsafeDotfileFinding[] = [];
  for (const dir of dirs) {
    const candidate = join(dir, '.gbrain-mount');
    try {
      const st = lstatSync(candidate);
      if (!isTrustedDotfile(st)) continue;
      const content = readFileSync(candidate, 'utf8').trim().split('\n')[0].trim();
      if (!content || content === HOST_BRAIN_ID || !BRAIN_ID_RE.test(content)) continue;
      const boundary = checkMountPathBoundary(dir, { home, configDir: cfg });
      if (boundary.unsafe) {
        findings.push({
          path: candidate,
          mountId: content,
          reason: boundary.reason,
          boundaryPath: boundary.boundaryPath,
        });
      }
    } catch { // silent-read-ok: missing or unreadable dotfile is not an active unsafe dotfile
    }
  }
  return findings;
}



export function buildMountPathBoundaryCheck(
  opts?: { mountsPath?: string; home?: string; configDir?: string; explicitOnly?: boolean },
): Check | null {
  if (!opts?.mountsPath && !opts?.configDir && diagnoseInvalidGbrainHome()) {
    if (!opts?.explicitOnly) return null;
    return {
      name: CHECK_NAME,
      status: 'warn',
      message: 'Skipped mount path boundary check because GBRAIN_HOME is invalid (see connection check).',
    };
  }
  let mountsPath: string;
  try {
    mountsPath = opts?.mountsPath ?? getMountsPath();
  } catch { // silent-read-ok: invalid GBRAIN_HOME is diagnosed separately by connection/config checks
    if (!opts?.explicitOnly) return null;
    return {
      name: CHECK_NAME,
      status: 'warn',
      message: 'Skipped mount path boundary check because GBRAIN_HOME is invalid (see connection check).',
    };
  }
  const home = opts?.home ?? process.env.HOME;
  const inspection = inspectMountsFileBoundary(mountsPath, {
    home,
    configDir: opts?.configDir,
    exists: existsSync(mountsPath),
  });
  const unsafeDotfiles = findUnsafeBoundaryDotfiles({ home, configDir: opts?.configDir });

  if (!inspection.exists && unsafeDotfiles.length === 0) {
    if (!opts?.explicitOnly) return null;
    return {
      name: CHECK_NAME,
      status: 'ok',
      message: 'No mounts.json or unsafe home-level .gbrain-mount dotfiles found.',
    };
  }
  if (inspection.parseError && unsafeDotfiles.length === 0) {
    return {
      name: CHECK_NAME,
      status: 'warn',
      message: `mounts.json at ${inspection.mountsPath} could not be parsed (${inspection.parseError}). Ambient routing fails closed until mounts.json is repaired (pass --brain host explicitly to override); no databases or files were moved.`,
      details: { mounts_path: inspection.mountsPath, parse_error: inspection.parseError },
    };
  }
  const activeUnsafe = inspection.unsafeMounts.filter((u) => u.mount.enabled !== false);
  const disabledUnsafe = inspection.unsafeMounts.filter((u) => u.mount.enabled === false);
  if (activeUnsafe.length === 0 && disabledUnsafe.length === 0 && unsafeDotfiles.length === 0) {
    return {
      name: CHECK_NAME,
      status: 'ok',
      message: `All ${inspection.mounts.length} registered mount(s) use dedicated paths outside $HOME and the gbrain config directory.`,
      details: { mounts_count: inspection.mounts.length },
    };
  }
  const list = [...activeUnsafe, ...disabledUnsafe];
  const parts: string[] = [];
  if (list.length > 0) {
    parts.push(`mounts.json: ${list.map((u) => `"${u.mount.id}" (${u.mount.path}: ${u.check.reason})`).join(', ')}`);
  }
  if (unsafeDotfiles.length > 0) {
    parts.push(`dotfiles: ${unsafeDotfiles.map((d) => `${d.path} -> "${d.mountId}" (${d.reason})`).join(', ')}`);
  }
  const recoverySteps: string[] = [];
  if (list.length > 0) {
    recoverySteps.push(list.map((u) => `gbrain mounts remove ${u.mount.id}`).join(' && '));
  }
  if (unsafeDotfiles.length > 0) {
    recoverySteps.push(unsafeDotfiles.map((d) => `rm -- ${shellQuotePath(d.path)}`).join(' && '));
  }
  const isBlocking = activeUnsafe.length > 0 || unsafeDotfiles.length > 0;
  return {
    name: CHECK_NAME,
    status: isBlocking ? 'fail' : 'warn',
    message:
      `Unsafe mount path boundary detected (${parts.join('; ')}). ` +
      `Ambient directory routing is blocked so personal writes cannot route into a mounted brain. ` +
      `No files, pages, or databases were moved or deleted. ` +
      `Inspect with 'gbrain mounts list', clear the unsafe entry with (${recoverySteps.join(' && ')}), and re-add using a dedicated directory.`,
    details: {
      mounts_path: inspection.mountsPath,
      ...(inspection.parseError ? { parse_error: inspection.parseError } : {}),
      unsafe_mounts: list.map((u) => ({
        id: u.mount.id,
        path: u.mount.path,
        enabled: u.mount.enabled !== false,
        reason: u.check.reason,
        boundary_path: u.check.boundaryPath,
        recovery_command: `gbrain mounts remove ${u.mount.id}`,
      })),
      ...(unsafeDotfiles.length > 0 ? {
        unsafe_dotfiles: unsafeDotfiles.map((d) => ({
          path: d.path,
          mount_id: d.mountId,
          reason: d.reason,
          boundary_path: d.boundaryPath,
          recovery_command: `rm -- ${shellQuotePath(d.path)}`,
        })),
      } : {}),
    },
  };
}

async function runMountPathBoundary(ctx: DoctorContext): Promise<Check[]> {
  if (ctx.remote) return [];
  const checks: Check[] = [];
  const check = buildMountPathBoundaryCheck({ explicitOnly: ctx.only?.has(CHECK_NAME) === true });
  if (check) checks.push({ ...check, name: 'mount_path_boundary' });
  return checks;
}

export const mountPathBoundaryEntry: DoctorEntry = {
  name: 'mount_path_boundary',
  emits: ['mount_path_boundary'],
  run: runMountPathBoundary,
};
