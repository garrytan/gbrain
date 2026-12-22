/**
 * The `gbrain post-upgrade` recovery banner (fix wave 3, Lane D). Runs every
 * wave check once (the full checks, not `doctor --fast`) and, when any has a
 * finding, prints one `[AGENT] Relay this to your operator` block naming the
 * selected brain, the count per finding, the read-only preview command and
 * the instruction to ask the user before applying anything. It never prints
 * an applying command (`--yes`, `--apply`): applying is the user's decision.
 * A finding cleared by an explicit-only repair kind names that kind's own
 * read-only preview (`explicit_kind_required`), because the remediation plan
 * never runs it. A clean brain prints nothing.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { findingSource, runWaveChecks, waveRepairKind, type WaveFinding } from './wave-checks.ts';
import { repairPreviewCommand, repairSpec } from '../../core/repair/registry.ts';
import { readConnectorSourceStatuses } from '../../core/persistence/connector-status.ts';
import { legacyDefaultSpendBannerNote, legacyJobAuthorityBannerNote } from './checks/legacy-job-authority.ts';
import { fenceHoldsBannerNote, frontmatterHoldsBannerNote } from './checks/git-holds.ts';

/** #5686: connector sources that re-walk their window once, or resumed from a pre-upgrade checkpoint. */
async function connectorRewalkNote(engine: BrainEngine): Promise<string | null> {
  const statuses = [...(await readConnectorSourceStatuses(engine)).values()];
  const rewalking = statuses.filter(status => status.upgrade_recovery === 'rewalking_once').length;
  const resumed = statuses.filter(status => status.upgrade_recovery === 'resumed').length;
  if (!rewalking && !resumed) return null;
  return `connector_rewalk: ${rewalking} connector source(s) re-walk their window once on the next run (a one-time admission spike, not new churn)`
    + `${resumed ? `; ${resumed} resumed from a pre-upgrade checkpoint` : ''}. Check with: gbrain sources status`;
}

/**
 * Extra banner lines contributed by other subsystems (for example the count
 * of connector sources that will re-walk once after a checkpoint migration).
 * Each returns null when it has nothing to say.
 */
export const POST_UPGRADE_NOTES: Array<(engine: BrainEngine) => Promise<string | null>> = [connectorRewalkNote, legacyJobAuthorityBannerNote, legacyDefaultSpendBannerNote, frontmatterHoldsBannerNote, fenceHoldsBannerNote];

/** One banner line for a non-ok wave finding (a check's `bannerHow` refines the parenthetical, e.g. fences the maintenance run repairs). */
export function bannerFindingLine({ spec, check, state }: WaveFinding, opts: { human?: boolean } = {}): string {
  const prefix = opts.human ? '  ' : '[AGENT]   ';
  if (state === 'unknown') return `${prefix}${spec.id}: could not be checked (health unknown)`;
  const kind = waveRepairKind(spec, check);
  const source = findingSource({ check });
  const how = kind && repairSpec(kind).explicit_only ? `explicit_kind_required; preview with: ${repairPreviewCommand(kind, { source })}`
    : spec.resolution === 'repair' ? 'repairable after the user agrees' : spec.resolution === 'operator' ? 'needs an operator action' : 'reported only; no command clears it yet';
  return `${prefix}${spec.id}: ${spec.count(check.details ?? {})} (${spec.bannerHow ? spec.bannerHow(check.details ?? {}, how, source) : how})`;
}

export async function postUpgradeRecoveryBanner(engine: BrainEngine, brainLabel: string, opts: { human?: boolean } = {}): Promise<string[]> {
  const findings = (await runWaveChecks(engine)).filter(f => f.state !== 'ok');
  const notes = (await Promise.all(POST_UPGRADE_NOTES.map(note => note(engine).catch(() => null)))).filter((n): n is string => !!n);
  if (!findings.length && !notes.length) return [];
  const human = opts.human === true;
  const lines = ['', human
    ? `Brain ${brainLabel} has residual state to review after the upgrade:`
    : `[AGENT] Relay this to your operator: brain ${brainLabel} has residual state to review after the upgrade.`];
  for (const finding of findings) lines.push(bannerFindingLine(finding, opts));
  for (const note of notes) lines.push(`${human ? '  ' : '[AGENT]   '}${note}`);
  lines.push(human ? 'Preview (read-only): gbrain doctor --remediation-plan' : '[AGENT] Preview (read-only): gbrain doctor --remediation-plan');
  lines.push(human
    ? 'Review the plan before applying any repair; it prints the exact commands. Recipe: docs/guides/repair.md#recover-after-upgrading-to-this-release'
    : '[AGENT] Ask the user before applying any repair; the plan prints the exact commands. Recipe: docs/guides/repair.md#recover-after-upgrading-to-this-release');
  return lines;
}
