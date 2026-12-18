/**
 * advisor/collect-uninstalled-brain-pack.ts — brain-resident packs the user
 * hasn't installed.
 *
 * workspace_dependent (A1): "installed" is a property of the local install
 * ledger (skillpack-state.json) — meaningless on the server side. runAdvisor
 * drops these over MCP. Respects the nag ceiling so a long-ignored pack stops
 * appearing (consistent with the Topology-A advisory; one nag engine).
 */

import { existsSync } from 'fs';
import { join } from 'path';

import { loadAllSources } from '../sources-load.ts';
import { loadSkillpackManifest } from './../skillpack/manifest-v1.ts';
import { loadState, findEntry } from './../skillpack/state.ts';
import { loadNagState, findNag, decideNagAction } from './../skillpack/nag-state.ts';
import { deriveBrainId } from './../skillpack/brain-resident-locate.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import type { AdvisorCollector, AdvisorContext, AdvisorFinding } from './types.ts';

/**
 * Packs the active shared skill catalog publishes, keyed `source\0pack`, for
 * each source's current incarnation. Empty while the brain serves the host
 * catalog (skill bundles not enabled, or a schema from before shared skills).
 */
async function packsServedBySharedCatalog(engine: AdvisorContext['engine']): Promise<Set<string>> {
  try {
    const rows = await engine.executeRaw<{ source_id: string; pack_id: string }>(
      `SELECT p.source_id, p.pack_id FROM shared_skill_packs p
         JOIN sources s ON s.id = p.source_id AND s.incarnation = p.source_incarnation
        WHERE (SELECT skill_bundles_enabled FROM persistence_brain WHERE singleton = 1) IS TRUE`);
    return new Set(rows.map(row => `${row.source_id}\0${row.pack_id}`));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    // silent-read-ok: a schema from before shared skills has no shared catalog, so it serves no pack
    if (isMissingSchemaObject(err, 'table', ['shared_skill_packs', 'persistence_brain'])
      || isMissingSchemaObject(err, 'column', ['skill_bundles_enabled'])) return new Set();
    throw err;
  }
}

export const collectUninstalledBrainPack: AdvisorCollector = {
  id: 'uninstalled-brain-pack',
  collect: async (ctx) => {
    if (ctx.remote) return []; // A1: no workspace/install ledger over MCP
    const findings: AdvisorFinding[] = [];

    let sources;
    try {
      sources = await loadAllSources(ctx.engine);
    } catch {
      return [];
    }
    const state = loadState();
    const nag = loadNagState();
    const served = await packsServedBySharedCatalog(ctx.engine);

    for (const src of sources) {
      const localPath = src.local_path;
      if (!localPath || !existsSync(join(localPath, 'skillpack.json'))) continue;
      try {
        const manifest = loadSkillpackManifest(localPath);
        if (manifest.brain_resident !== true) continue;
        // Already served to every harness by list_skills/get_skill (the packaged
        // gbrain-memory pack of a new brain's content root): copying it with
        // scaffold would only add legacy copies of the same skills.
        if (served.has(`${src.id}\0${manifest.name}`)) continue;

        const entry = findEntry(state, manifest.name);
        const installed = !!entry && entry.version === manifest.version;
        if (installed) continue;

        // Honor the nag ceiling so a long-ignored pack goes quiet.
        const remoteUrl = (src.config as Record<string, unknown>)?.remote_url as string | undefined;
        const brainId = deriveBrainId(remoteUrl ?? null, localPath);
        const decision = decideNagAction(
          findNag(nag, { brain_id: brainId, source_id: src.id, pack_name: manifest.name }),
          { pack_version: manifest.version },
        );
        if (!decision.show) continue;

        findings.push({
          id: `uninstalled_brain_pack:${src.id}:${manifest.name}`,
          severity: 'info',
          title: `Brain source "${src.id}" ships ${manifest.skills.length} skill${manifest.skills.length === 1 ? '' : 's'} you haven't installed (${manifest.name}).`,
          detail: 'These skills were authored for this brain. Install them to get its full operating manual.',
          fix: { command_argv: ['gbrain', 'skillpack', 'scaffold', localPath] },
          collector: 'uninstalled-brain-pack',
          ask_user: true,
          workspace_dependent: true,
        });
      } catch {
        continue;
      }
    }
    return findings;
  },
};
