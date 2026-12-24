/**
 * Rewrite the instruction text gbrain already installed on this machine: the block in each harness's instruction file
 * and the per-turn rule in OpenClaw's plugin and Hermes's hook. Claude Code and Codex render that rule on every turn.
 *
 * `gbrain post-upgrade` runs it, so an upgraded install gets the current text without another setup, and so does turning
 * saving on or off. Only text between gbrain's own markers is touched. A declined or deleted block does not come back,
 * one with edited markers stays as it is, and so does a Hermes hook the user has not approved. Never throws.
 */
import { dirname } from 'node:path';
import { brainFirstTargetAt, inspectBrainFirst, isBrainFirstHarness, isProjectSurface, readBrainFirstLedger, syncBrainFirst } from './brain-first.ts';
import { inspectHermesTurnHook, syncHermesTurnHook } from './hermes-turn-hook.ts';
import { refreshOpenclawTurnPlugin } from './openclaw-turn-plugin.ts';

export function refreshInstalledInstructions(log: (line: string) => void = console.log): void {
  const attempt = (where: string, step: () => string | null) => {
    try {
      const line = step();
      if (line) log(`Instructions: ${line}`);
    } catch (e) { log(`Instructions: ${where} was left as it is (${(e as Error).message}).`); }
  };
  for (const e of readBrainFirstLedger()) {
    if (e.status !== 'installed' || !isBrainFirstHarness(e.harness)) continue;
    const harness = e.harness;
    attempt(e.path, () => {
      const { state } = inspectBrainFirst(e.path);
      if (state !== 'current' && state !== 'stale') return null;
      const o = syncBrainFirst({ target: { ...brainFirstTargetAt(harness, e.path), project: isProjectSurface(harness, e.path) }, access: e.access, decision: { value: 'accepted', source: 'prior' }, writer: e.writer, dryRun: false });
      return o.action === 'write' ? `updated the gbrain block in ${e.path}; new sessions read it.` : o.action === 'preserve' ? o.detail : null;
    });
    if (harness === 'hermes') attempt(e.path, () => {
      const home = dirname(e.path);
      if (inspectHermesTurnHook(home).state !== 'approved') return null;
      const o = syncHermesTurnHook({ hermesHome: home, access: e.access, dryRun: false });
      return o.action === 'write' ? `updated the per-turn rule in ${o.path}.` : null;
    });
  }
  attempt('the OpenClaw per-turn rule', () => {
    const dir = refreshOpenclawTurnPlugin();
    return dir ? `updated the per-turn rule in ${dir}; restart the OpenClaw gateway to load it.` : null;
  });
}
