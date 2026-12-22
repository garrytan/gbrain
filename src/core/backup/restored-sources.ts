/**
 * The settings a source keeps when a backup restore detaches it. A restore replaces the config of a source whose
 * connector or checkout it detaches (quarantine.ts), so nothing of the old machine can run. Besides the display settings
 * these two survive: `owner_only` (written out, because the source kind that can imply it is dropped with the connector)
 * and an `extract_atoms` opt-out. Both only narrow what gbrain does with the source, and neither starts anything.
 */
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG } from '../access/owner-only.ts';
import { extractAtomsOffConfig } from '../cycle/source-atom-policy.ts';

export function settingsKeptOnRestore(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(isOwnerOnlySourceConfig(config) ? { [OWNER_ONLY_FLAG]: true } : {}),
    ...(extractAtomsOffConfig(config) ? { extract_atoms: false } : {}),
  };
}
