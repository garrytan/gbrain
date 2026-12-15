/** Absolute gbrain binary resolution for harness registrations and hook commands. */
import { basename, isAbsolute } from 'node:path';
import { isHostAbsolutePath, msysToNativePath } from './path-confine.ts';
import { stableGbrainExecPath } from '../cli/bun-global-bytecode-paths.ts';

/** The launcher setup registers, or null when it is not absolute on this host. Git Bash's /c/... is healed to C:\\..., which Bun can spawn (#10775). */
export function absoluteGbrainBin(path: string | null, platform: NodeJS.Platform = process.platform): string | null {
  const native = path ? msysToNativePath(path, platform) : null;
  return native && isHostAbsolutePath(native, platform) ? native : null;
}

/** Absolute gbrain binary path for registrations/hook commands [CX-P1.4].
 * GUI hosts inherit no PATH, so a bare name is never acceptable. */
export function resolveGbrainBin(): string | null {
  try {
    const which = Bun.which('gbrain');
    if (which && isAbsolute(which)) return which;
  } catch {
    /* fall through */
  }
  // Compiled-binary case: this process IS the gbrain binary (prefer the stable global bin link when bun-global compiled).
  if (basename(process.execPath).startsWith('gbrain')) return stableGbrainExecPath(process.execPath);
  return null;
}
