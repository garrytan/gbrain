/**
 * The settings a source keeps when a backup restore detaches it. A restore replaces the config of a source whose
 * connector or checkout it detaches (quarantine.ts), so nothing of the old machine can run. Besides the display settings
 * these survive: `owner_only` (written out, because the source kind that can imply it is dropped with the connector), an
 * `extract_atoms` opt-out, the kind of a skills source, which keeps it out of automatic routing (#13025), which account a
 * collector's source belongs to, and OWNER_CHOICES. They say how gbrain treats the source's pages and files; none names a
 * path or a key, and none starts anything: automatic sync is off until the owner turns it on.
 * The restore names every other setting it takes away.
 */
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG } from '../access/owner-only.ts';
import { COLLECTOR_KIND } from '../connectors/collector-config.ts';
import { extractAtomsOffConfig } from '../cycle/source-atom-policy.ts';
import type { BrainEngine } from '../engine.ts';
import { isMessageApp } from '../messages/types.ts';
import { parseSourceConfig } from '../sources-load.ts';

/** The kinds of a source that holds skill bundles, not pages. */
export const SKILL_SOURCE_KINDS: ReadonlySet<unknown> = new Set(['personal_skills', 'shared_skills']);

/**
 * What the owner decided about a source, kept as it was: which files a save may write, whose pages these are and how far
 * they are trusted. Dropping one changes what the next save does (without `mirror_read_only` it writes into a checkout that
 * only pulls).
 */
const OWNER_CHOICES = [
  'mirror_read_only', 'shared_skills', 'canonical', 'private_to', 'access_store', 'guest', 'trust_ceiling', 'trust_tier', 'trust_claimed_at', 'trust_claim_lifted_at',
  'precedence', 'role', 'pull_strategy', 'slug_root_mode',
] as const;

/**
 * What a collector's source is found by, with what the owner chose for it. Without them the next collecting would make a
 * second source for the same account, and what was collected between the backup and the restore would be in neither.
 * A source of chats comes back owner-only: new messages go into it at once, so its owner shares it again himself.
 */
const COLLECTOR_IDENTITY = ['kind', 'service', 'account_id', 'account_label', 'settings'] as const;

const kept = (config: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => Object.fromEntries(keys.filter(key => Object.hasOwn(config, key)).map(key => [key, config[key]]));

export function settingsKeptOnRestore(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(isOwnerOnlySourceConfig(config) || config.kind === COLLECTOR_KIND && isMessageApp(config.service) ? { [OWNER_ONLY_FLAG]: true } : {}),
    ...(extractAtomsOffConfig(config) ? { extract_atoms: false } : {}),
    ...(SKILL_SOURCE_KINDS.has(config.kind) ? { kind: config.kind } : {}),
    ...(config.kind === COLLECTOR_KIND ? kept(config, COLLECTOR_IDENTITY) : {}),
    ...kept(config, OWNER_CHOICES),
  };
}

/** The settings of a source that a restore takes away, for the owner to set again. What gbrain itself stamps is not one. */
export function settingsLostOnRestore(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return Object.keys(before).filter(key => !Object.hasOwn(after, key) && before[key] !== null && !/^(?:last_|upstream_)/.test(key)).sort();
}

/** The settings of a skills source: its kind, and `owner_only` when it held the owner's skills. */
export interface SkillsSettings { kind: string; owner_only?: true }

type Records = Map<string, Array<{ id?: unknown; config?: unknown } | null>>;

/**
 * The skills settings that a restore by v0.60.882.0 or older took from this source, read from the restore's own record of
 * what it detached (#13602). Null when the source has a kind or never was a skills source, so a memory source is never
 * turned into one. A brain restored more than once leads from one record to the one before. An `owner_only` set since
 * then stays as it is.
 */
export async function skillsSettingsLostOnRestore(engine: Pick<BrainEngine, 'getConfig'>, sourceId: string, config: unknown, records: Records = new Map()): Promise<SkillsSettings | null> {
  const now = parseSourceConfig(config);
  let then = now;
  for (const seen = new Set<string>(); then.kind === undefined;) {
    const restore = then.restore_detached;
    if (typeof restore !== 'string' || seen.has(restore)) return null;
    seen.add(restore);
    if (!records.has(restore)) records.set(restore, recordedSources(await engine.getConfig(`restore.${restore}.detached_execution`)));
    const source = records.get(restore)!.find(row => row?.id === sourceId);
    if (!source) return null;
    then = parseSourceConfig(source.config);
  }
  if (now.kind !== undefined || !SKILL_SOURCE_KINDS.has(then.kind)) return null;
  return { kind: String(then.kind), ...(isOwnerOnlySourceConfig(then) && now[OWNER_ONLY_FLAG] === undefined ? { [OWNER_ONLY_FLAG]: true } : {}) };
}

/** Every source that lost them, by id. */
export async function sourcesMissingSkillsSettings(engine: Pick<BrainEngine, 'getConfig' | 'listAllSources'>): Promise<Map<string, SkillsSettings>> {
  const missing = new Map<string, SkillsSettings>(), records: Records = new Map();
  for (const { id, config } of await engine.listAllSources()) {
    const lost = await skillsSettingsLostOnRestore(engine, id, config, records);
    if (lost) missing.set(id, lost);
  }
  return missing;
}

/** Puts them back (gbrain post-upgrade, gbrain doctor --fix). Returns the ids of the sources it changed. */
export async function putBackSkillsSettings(engine: Pick<BrainEngine, 'getConfig' | 'listAllSources' | 'updateSourceConfig'>): Promise<string[]> {
  const changed: string[] = [];
  for (const [id, lost] of await sourcesMissingSkillsSettings(engine)) if (await engine.updateSourceConfig(id, { ...lost })) changed.push(id);
  return changed;
}

/** The sources a restore record lists; none when the record is missing or damaged. */
function recordedSources(text: string | null): Array<{ id?: unknown; config?: unknown } | null> {
  try {
    const sources = text === null ? null : (JSON.parse(text) as { sources?: unknown } | null)?.sources;
    return Array.isArray(sources) ? sources : [];
  } catch { return []; }
}
