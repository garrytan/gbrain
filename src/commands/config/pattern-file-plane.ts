/**
 * The host file-plane step of `gbrain config unset --pattern <prefix>`.
 *
 * The pattern lane lists DB rows; the single-key `unset` lane also clears
 * keys the DB never holds, or holds only as one of two planes. This sweeps
 * the same keys for a prefix so the pattern removes everything the
 * single-key lane would:
 *
 * - `embedding_disabled`'s host mirror. Runtime gates treat `true` on EITHER
 *   plane as disabled, so a DB-only delete reported success while embedding
 *   stayed off.
 * - File-plane keys: the FILE_PLANE_DOTTED_KEYS list, each `self_upgrade.*`
 *   leaf present in the file, and the consent preapprovals. They are removed
 *   through the single-key lane's own `unsetFilePlaneKey`.
 *
 * `skills.resolver.*`, `skills.follow.*` and `skills.save_dir` keep their own
 * store and lane (core/setup/skill-resolver-config.ts) and are not swept.
 * A mounted brain never touches the host's machine-local file plane, the
 * same rule the pattern lane applies to the memory mirrors.
 *
 * Returns the keys the file actually held.
 */
import { loadConfigFileOnly, saveConfig } from '../../core/config.ts';
import { PREAPPROVE_PAID_MAX_USD_PER_RUN, PREAPPROVE_PERSISTENT_INSTALL } from '../../core/consent-preapproval.ts';

export interface FilePlanePatternDeps {
  hostBrainSelected: () => Promise<boolean>;
  embeddingDisabledKey: string;
  fileKeys: ReadonlySet<string>;
  selfUpgradePrefix: string;
  unsetFilePlaneKey: (key: string) => Promise<boolean>;
}

export async function sweepFilePlanePattern(prefix: string, deps: FilePlanePatternDeps): Promise<string[]> {
  if (!(await deps.hostBrainSelected())) return [];
  const swept: string[] = [];

  if (deps.embeddingDisabledKey.startsWith(prefix)) {
    const cfg = loadConfigFileOnly();
    if (cfg && deps.embeddingDisabledKey in cfg) {
      delete (cfg as unknown as Record<string, unknown>)[deps.embeddingDisabledKey];
      saveConfig(cfg);
      swept.push(deps.embeddingDisabledKey);
    }
  }

  const cfg = loadConfigFileOnly() as unknown as Record<string, unknown> | null;
  const top = deps.selfUpgradePrefix.slice(0, -1);
  const selfUpgrade = cfg?.[top];
  const selfUpgradeKeys = selfUpgrade && typeof selfUpgrade === 'object' && !Array.isArray(selfUpgrade)
    ? Object.keys(selfUpgrade).map((leaf) => `${deps.selfUpgradePrefix}${leaf}`)
    : [];
  const candidates = [...deps.fileKeys, ...selfUpgradeKeys, PREAPPROVE_PAID_MAX_USD_PER_RUN, PREAPPROVE_PERSISTENT_INSTALL]
    .filter((k) => k.startsWith(prefix));
  for (const key of candidates) {
    if (await deps.unsetFilePlaneKey(key)) swept.push(key);
  }
  return swept;
}
