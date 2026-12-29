/**
 * GST-363: the harness config this machine holds, read for the
 * unscoped_multi_user_token warning (detection and notice in
 * src/core/grants/shared-exposure.ts): Claude Code's enabled chat-channel
 * plugins and the bot harness whose home holds a workspace. CLI-side, so the
 * embeddable core reads no file or environment for it.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { claudeConfigDir } from '../core/bootstrap/host-specs.ts';
import { resolveGbrainBin } from '../core/gbrain-bin.ts';
import { CHANNEL_PLUGINS, type ExposureServes } from '../core/grants/shared-exposure.ts';
import { readServesStatus } from './setup-serves.ts';

/** Claude Code's settings files that can enable a plugin: the user's, and those of the project setup runs in. */
function channelPlugins(dirs: string[]): { plugins: string[]; unreadable: boolean } {
  const plugins = new Set<string>();
  let unreadable = false;
  for (const path of new Set(dirs.flatMap(dir => ['settings.json', 'settings.local.json'].map(file => join(dir, file))))) {
    if (!existsSync(path)) continue;
    try {
      const enabled = (JSON.parse(readFileSync(path, 'utf8')) as { enabledPlugins?: Record<string, unknown> }).enabledPlugins ?? {};
      for (const [key, on] of Object.entries(enabled)) if (on === true && CHANNEL_PLUGINS.includes(key.split('@')[0]!.toLowerCase())) plugins.add(key);
    } catch {
      unreadable = true;
    }
  }
  return { plugins: [...plugins], unreadable };
}

/** The chat-channel plugins Claude Code has enabled (`enabledPlugins`, `<name>@<marketplace>: true`). */
export function claudeCodeChannelPlugins(configDir = claudeConfigDir(), projectDir = process.cwd()): string[] {
  return channelPlugins([configDir, join(projectDir, '.claude')]).plugins;
}

/** Other people may talk to this Claude Code: a chat-channel plugin is enabled, or a settings file can't be read to rule one out. */
export function claudeCodeMayBeShared(configDir = claudeConfigDir(), projectDir = process.cwd()): boolean {
  const { plugins, unreadable } = channelPlugins([configDir, join(projectDir, '.claude')]);
  return plugins.length > 0 || unreadable;
}

/** The bot harness whose home holds this workspace (OpenClaw's ~/.openclaw*, Hermes's $HERMES_HOME or ~/.hermes), or null. */
export function botHarnessForWorkspace(workspace: string | null | undefined, home = homedir()): string | null {
  if (!workspace) return null;
  const path = resolve(workspace);
  const under = (dir: string) => path === dir || path.startsWith(dir + sep);
  const hermesHome = process.env.HERMES_HOME?.trim() ? resolve(process.env.HERMES_HOME.trim().replace(/^~(?=$|\/)/, home)) : join(home, '.hermes');
  if (under(hermesHome)) return 'hermes';
  const first = relative(home, path).split(sep)[0] ?? '';
  return first === '.openclaw' || first.startsWith('.openclaw-') ? 'openclaw' : null;
}

/** Whom the brain behind this launcher serves, for the shared-token warning; null when it cannot be read (the warning stays on). */
export function exposureServesVia(launcher: string | null | undefined = resolveGbrainBin()): ExposureServes {
  if (!launcher || (!launcher.startsWith('/') && !isAbsolute(launcher))) return null;
  try {
    const read = readServesStatus(launcher, { timeoutMs: 5_000 });
    return 'status' in read ? read.status.serves : null;
  } catch { // silent-read-ok: unreadable serves probe keeps shared-token notice active
    return null;
  }
}
