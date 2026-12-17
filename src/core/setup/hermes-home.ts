/**
 * hermes-home.ts — the Hermes home gbrain resolves: `$HERMES_HOME` when set
 * (with ~ and environment-variable expansion, as Hermes's own
 * `_expand_hermes_home` does), else the platform default Hermes itself uses
 * (`hermes_constants._platform_default_hermes_home`): on win32
 * `%LOCALAPPDATA%\hermes` — the Windows installer's home, which the Hermes
 * runtime reads — else `~/.hermes`. `HERMES_DATA_DIR_SUFFIX` is appended to
 * the default, like the Python side.
 *
 * Why: gbrain assumed `~/.hermes` everywhere. On Windows the live home is
 * `%LOCALAPPDATA%\hermes`, so `gbrain setup hermes` wrote SOUL.md and hooks
 * into a directory the Hermes runtime never reads, and detection sites missed
 * an installed Hermes entirely.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Expand a leading `~` and `%VAR%` references, mirroring os.path.expanduser + expandvars. */
export function expandHermesHome(path: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  let p = path;
  if (p === '~') p = home;
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(home, p.slice(2));
  return p.replace(/%([^%]+)%/g, (m, name: string) => env[name] ?? m);
}

export function resolveHermesHome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  const override = env.HERMES_HOME?.trim();
  if (override) return expandHermesHome(override, env, home);
  const suffix = env.HERMES_DATA_DIR_SUFFIX ?? '';
  if (platform === 'win32') {
    const base = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    return join(base, `hermes${suffix}`);
  }
  return join(home, `.hermes${suffix}`);
}
