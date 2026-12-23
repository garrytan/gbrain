/**
 * The settings a source keeps when a backup restore detaches it. A restore replaces the config of a source whose
 * connector or checkout it detaches (quarantine.ts), so nothing of the old machine can run. Besides the display settings
 * these survive: `owner_only` (written out, because the source kind that can imply it is dropped with the connector), an
 * `extract_atoms` opt-out, and the kind of a skills source, which keeps it out of automatic routing (#13025). They only
 * narrow what gbrain does with the source, and none starts anything.
 */
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG } from '../access/owner-only.ts';
import { extractAtomsOffConfig } from '../cycle/source-atom-policy.ts';
import type { BrainEngine } from '../engine.ts';
import { parseSourceConfig } from '../sources-load.ts';

/** The kinds of a source that holds skill bundles, not pages. */
export const SKILL_SOURCE_KINDS: ReadonlySet<unknown> = new Set(['personal_skills', 'shared_skills']);

export function settingsKeptOnRestore(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(isOwnerOnlySourceConfig(config) ? { [OWNER_ONLY_FLAG]: true } : {}),
    ...(extractAtomsOffConfig(config) ? { extract_atoms: false } : {}),
    ...(SKILL_SOURCE_KINDS.has(config.kind) ? { kind: config.kind } : {}),
  };
}

/**
 * The skills kind that a restore by v0.60.882.0 or older took from this source, read from the restore's own record of
 * what it detached (#13602). Null when the source has a kind or never was a skills source, so a memory source is never
 * turned into one. A brain restored more than once leads from one record to the one before.
 */
export async function skillsKindLostOnRestore(engine: Pick<BrainEngine, 'getConfig'>, sourceId: string, config: unknown): Promise<string | null> {
  let current = parseSourceConfig(config);
  if (current.kind !== undefined) return null;
  for (const seen = new Set<string>(); current.kind === undefined;) {
    const restore = current.restore_detached;
    if (typeof restore !== 'string' || seen.has(restore)) return null;
    seen.add(restore);
    const record = parseRecord(await engine.getConfig(`restore.${restore}.detached_execution`));
    const source = record?.sources?.find(row => row.id === sourceId);
    if (!source) return null;
    current = parseSourceConfig(source.config);
  }
  return SKILL_SOURCE_KINDS.has(current.kind) ? String(current.kind) : null;
}

/** Put that kind back on every source that lost it, after an upgrade. Returns the sources it changed. */
export async function putBackSkillsKinds(engine: Pick<BrainEngine, 'getConfig' | 'listAllSources' | 'updateSourceConfig'>): Promise<string[]> {
  const changed: string[] = [];
  for (const source of await engine.listAllSources()) {
    const kind = await skillsKindLostOnRestore(engine, source.id, source.config);
    if (kind && await engine.updateSourceConfig(source.id, { kind })) changed.push(source.id);
  }
  return changed;
}

function parseRecord(text: string | null): { sources?: Array<{ id: string; config: unknown }> } | null {
  try { return text === null ? null : JSON.parse(text); } catch { return null; }
}
