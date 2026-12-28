/**
 * setup-openclaw-status.ts — GST-4377: `gbrain setup openclaw --status [--json]`. Read-only: per OpenClaw agent, the send
 * guard as the plugin applies it (cold state loss included), its --send-guard-allow list, the pinned action list's
 * version and digest, and the plugin code version installed and last run, so gskills status can say locked (ask),
 * locked (owner-direct) or reminder only.
 */
import { configDir } from '../core/config.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { openclawLoaderVersion, openclawRunningVersion, openclawSkillPluginDir, openclawSkillPluginRegistered, openclawSkillStatePath } from '../core/setup/openclaw-skill-plugin.ts';
import { OPENCLAW_SKILL_PLUGIN_CODE_VERSION } from '../core/setup/openclaw-skill-plugin-code.ts';
import { describeSendGuardStatus, sendGuardStatus } from '../core/setup/openclaw-send-guard.ts';

export async function runOpenclawSendGuardStatus(json: boolean): Promise<number> {
  const home = configDir();
  const dir = openclawSkillPluginDir();
  const installedAt = (() => { try { return statSync(join(dir, 'index.js')).mtimeMs; } catch { return Infinity; } })(); // silent-read-ok: no plugin file means no turn can count as running it
  const s = sendGuardStatus({ statePath: openclawSkillStatePath(home), home, loader: openclawLoaderVersion(), running: openclawRunningVersion(home, Date.now(), installedAt), registered: openclawSkillPluginRegistered(dir), codeVersion: OPENCLAW_SKILL_PLUGIN_CODE_VERSION });
  if (json) await writeJsonDocument(`${JSON.stringify(s, null, 2)}\n`, (t) => process.stdout.write(t));
  else for (const line of describeSendGuardStatus(s)) console.log(line);
  return 0;
}
