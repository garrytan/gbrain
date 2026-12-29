/**
 * codex-plugin-source.ts: `gbrain post-upgrade` moves a Codex plugin installed
 * from `garrytan/gbrain@codex-plugin` onto a source Codex can update from.
 *
 * At each start Codex clones the plugin's marketplace in full and stops after
 * 30 seconds. This repository is gigabytes with all its branches, so the plugin
 * stayed on the version it was installed with. The release also publishes the
 * same tree as a small static git repository (scripts/assemble-plugin-git.sh),
 * and only the `source` line has to change: Codex fetches the plugin from there
 * at its next start.
 *
 * Only the entry the documented command wrote moves. Another ref, no ref, sparse
 * paths, an ssh URL or another repository is the user's own choice and stays.
 */
import { readCodexTomlTable, setCodexTomlTableKeys } from '../bootstrap/codex-toml.ts';
import { codexConfigPath } from '../bootstrap/host-specs.ts';

export const CODEX_PLUGIN_SOURCE = 'https://raw.githubusercontent.com/garrytan/gbrain/codex-plugin-git/gbrain.git';
const MARKETPLACE = ['marketplaces', 'gbrain'];
const OLD_SOURCE = /^https:\/\/github\.com\/garrytan\/gbrain(\.git)?\/?$/;

/** Best-effort; never throws. */
export function moveCodexPluginSource(log: (line: string) => void = console.log): void {
  const path = codexConfigPath();
  let entry: Record<string, unknown> | undefined;
  try { entry = readCodexTomlTable(path, MARKETPLACE) as Record<string, unknown> | undefined; } catch (e) {
    log(`Codex plugin: ${path} could not be read (${(e as Error).message.split('\n')[0]}), so the source of its gbrain plugin was not checked. Fix the file, then run gbrain post-upgrade.`);
    return;
  }
  if (typeof entry?.source !== 'string' || !OLD_SOURCE.test(entry.source)) return;
  if (entry.source_type !== 'git' || entry.ref !== 'codex-plugin' || entry.sparse_paths !== undefined) return;
  let why = 'its [marketplaces.gbrain] table is written in a way gbrain does not edit';
  try {
    if (setCodexTomlTableKeys(path, MARKETPLACE, { source: CODEX_PLUGIN_SOURCE }) === 'written') {
      log(`Codex plugin: Codex could not download its updates in the 30 seconds it allows, so ${path} now names a small copy of the plugin as the source. Codex updates the plugin the next time it starts.`);
      return;
    }
  } catch (e) { why = (e as Error).message; }
  log(`Codex plugin: Codex cannot update the gbrain plugin from its current source, and ${path} was left as is (${why}). To fix that, run: codex plugin marketplace remove gbrain && codex plugin marketplace add ${CODEX_PLUGIN_SOURCE} && codex plugin add gbrain@gbrain`);
}
