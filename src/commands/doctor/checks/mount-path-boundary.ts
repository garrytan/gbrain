/**
 * mount_path_boundary check: flags any registered mount in mounts.json whose
 * path captures $HOME, the gbrain config directory, /, or an ancestor.
 *
 * Filesystem-first (runs without a live DB connection and under --fast) so
 * installations blocked by a pre-existing unsafe mount retain working
 * diagnostics and non-destructive recovery guidance.
 */

import { existsSync } from 'node:fs';
import type { Check } from '../../doctor.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';
import { inspectMountsFileBoundary } from '../../../core/mount-boundary-guard.ts';
import { getMountsPath } from '../../../core/brain-registry.ts';
import { parseOnlyChecks } from '../registry.ts';

const CHECK_NAME = 'mount_path_boundary';

export function buildMountPathBoundaryCheck(
  opts?: { mountsPath?: string; home?: string; configDir?: string; explicitOnly?: boolean },
): Check | null {
  const mountsPath = opts?.mountsPath ?? getMountsPath();
  const inspection = inspectMountsFileBoundary(mountsPath, {
    home: opts?.home ?? process.env.HOME,
    configDir: opts?.configDir,
    exists: existsSync(mountsPath),
  });
  if (!inspection.exists) {
    if (!opts?.explicitOnly) return null;
    return {
      name: CHECK_NAME,
      status: 'ok',
      message: 'No mounts.json registered; all commands route to the host brain.',
    };
  }
  if (inspection.parseError) {
    return {
      name: CHECK_NAME,
      status: 'fail',
      message: `mounts.json at ${inspection.mountsPath} could not be parsed (${inspection.parseError}). Fix the JSON syntax or remove the broken entry before relying on mount routing; no databases or files were moved.`,
      details: { mounts_path: inspection.mountsPath, parse_error: inspection.parseError },
    };
  }
  const activeUnsafe = inspection.unsafeMounts.filter((u) => u.mount.enabled !== false);
  const disabledUnsafe = inspection.unsafeMounts.filter((u) => u.mount.enabled === false);
  if (activeUnsafe.length === 0 && disabledUnsafe.length === 0) {
    return {
      name: CHECK_NAME,
      status: 'ok',
      message: `All ${inspection.mounts.length} registered mount(s) use dedicated paths outside $HOME and the gbrain config directory.`,
      details: { mounts_count: inspection.mounts.length },
    };
  }
  const list = [...activeUnsafe, ...disabledUnsafe];
  const summary = list.map((u) => `"${u.mount.id}" (${u.mount.path}: ${u.check.reason})`).join(', ');
  const removeCmds = list.map((u) => `gbrain mounts remove ${u.mount.id}`).join(' && ');
  return {
    name: CHECK_NAME,
    status: activeUnsafe.length > 0 ? 'fail' : 'warn',
    message:
      `Unsafe mount path boundary detected in ${inspection.mountsPath}: ${summary}. ` +
      `Ambient directory routing is blocked for unsafe mounts so personal writes cannot route into a mounted brain. ` +
      `No files, pages, or databases were moved or deleted. ` +
      `Inspect with 'gbrain mounts list', remove the unsafe registration with '${removeCmds}', and re-add using a dedicated directory.`,
    details: {
      mounts_path: inspection.mountsPath,
      unsafe_mounts: list.map((u) => ({
        id: u.mount.id,
        path: u.mount.path,
        enabled: u.mount.enabled !== false,
        reason: u.check.reason,
        boundary_path: u.check.boundaryPath,
        recovery_command: `gbrain mounts remove ${u.mount.id}`,
      })),
    },
  };
}

async function runMountPathBoundary(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const only = parseOnlyChecks(ctx.args);
  const check = buildMountPathBoundaryCheck({ explicitOnly: only?.has('mount_path_boundary') === true });
  if (check) checks.push({ ...check, name: 'mount_path_boundary' });
  return checks;
}

export const mountPathBoundaryEntry: DoctorEntry = {
  name: 'mount_path_boundary',
  emits: ['mount_path_boundary'],
  run: runMountPathBoundary,
};
