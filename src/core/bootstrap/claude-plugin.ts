/**
 * Which gbrain plugin Claude Code has enabled, read from its settings file
 * (config, not health). A leaf module: the brain-first block reads it on every
 * turn, and plugin-lanes.ts re-exports it for doctor and setup.
 */
import { existsSync, readFileSync } from 'node:fs';

/**
 * The gbrain plugin and its persona variants (plugin-variants/), which all
 * serve the `gbrain` MCP server, in fixed per-turn hook precedence: when
 * several are enabled, only the first one's hook runs (pluginHookYields).
 */
export const PLUGIN_LANE_NAMES = ['gbrain', 'gbrain-coding', 'gbrain-daily'] as const;

export const pluginNamesFor = (name: string): readonly string[] => (name === 'gbrain' ? PLUGIN_LANE_NAMES : [name]);

/**
 * Marketplace-qualified id when an ENABLED Claude Code plugin providing
 * server `name` exists in `~/.claude/settings.json` (`enabledPlugins`:
 * `"<plugin>@<mkt>": true` — the shape verified on a live install), else
 * null (for `gbrain`, the first enabled of PLUGIN_LANE_NAMES). User-level
 * file only; project-scope enablement is out of best-effort scope.
 */
export function claudePluginProvidesName(settingsPath: string, name: string): string | null {
  for (const plugin of pluginNamesFor(name)) {
    const id = claudePluginEnabled(settingsPath, plugin);
    if (id) return id;
  }
  return null;
}

export function claudePluginEnabled(settingsPath: string, name: string): string | null {
  if (!existsSync(settingsPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as {
      enabledPlugins?: Record<string, unknown>;
    };
    const enabled = parsed.enabledPlugins;
    if (!enabled || typeof enabled !== 'object') return null;
    const prefix = `${name}@`;
    for (const [key, value] of Object.entries(enabled)) {
      if (key.startsWith(prefix) && value === true) return key;
    }
    return null;
  } catch {
    return null;
  }
}
