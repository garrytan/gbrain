/**
 * An off switch of a paid step and the old way to turn that step off, its dollar setting at 0.
 *
 * A version before the switch only knows the 0. So turning a step off with its switch also writes the 0, and the 0 stays
 * while the switch is off: after going back a version the step is still off. Turning the switch on removes the 0, because
 * the step would otherwise stay off with its switch on. Both say what they did.
 */
import type { BrainEngine } from '../../core/engine.ts';
import { syncMovedCap } from '../../core/spend-hook/move-caps.ts';
import { settingEndsLine } from '../../core/spend-hook/removal.ts';
import { DECIDE_SLOTS } from '../../core/ai/decide/types.ts';
import { CALIBRATION_PROFILE_SWITCH, DREAM_TRIAGE_SWITCH, EXTRACT_ATOMS_SWITCH, GRADE_TAKES_SWITCH, MAINTENANCE_EMBED_SWITCH, STANDING_QUESTIONS_REFRESH_SWITCH, paidStepOff } from '../../core/paid-step-switch.ts';

const OLD_ZERO: Readonly<Record<string, string>> = {
  [MAINTENANCE_EMBED_SWITCH]: 'maintenance.embed_daily_usd',
  [GRADE_TAKES_SWITCH]: 'cycle.grade_takes.budget_usd',
  [CALIBRATION_PROFILE_SWITCH]: 'cycle.calibration_profile.budget_usd',
  [STANDING_QUESTIONS_REFRESH_SWITCH]: 'cycle.standing_questions.budget_usd',
  [EXTRACT_ATOMS_SWITCH]: 'cycle.extract_atoms.budget_usd',
  'decide.remote': 'decide.budget.remote_share',
};
/** Switches with no setting an older version would read as off. */
const NO_OLD_ZERO: Readonly<Record<string, string>> = {
  [DREAM_TRIAGE_SWITCH]: 'dream.synthesize.enabled false',
  'cycle.synthesize_concepts.enabled': '',
};
/** Switches older than this rule, and the settings whose 0 keeps the step off beside them. They are only named, never changed. */
const OTHER_ZEROS: Readonly<Record<string, readonly string[]>> = {
  'fences.repair.llm': ['fences.repair.max_usd_per_page', 'fences.repair.max_usd_per_day'],
  'loops.extraction_enabled': ['loops.extraction_max_usd_per_day'],
  'dream.synthesize.enabled': ['dream.synthesize.budget_usd'],
  'cycle.propose_takes.enabled': ['cycle.propose_takes.budget_usd'],
  'dream.edge_contradictions.mode': ['dream.edge_contradictions.max_usd'],
  'dream.drift.enabled': ['dream.drift.budget'],
  'autopilot.auto_drain.enabled': ['autopilot.auto_drain.max_usd_per_day'],
  'cycle.enrich_thin.enabled': ['cycle.enrich_thin.max_cost_usd', 'cycle.enrich_thin.max_total_cost_usd', 'cycle.enrich_thin.max_daily_cost_usd'],
  'cycle.conversation_facts_backfill.enabled': ['cycle.conversation_facts_backfill.max_cost_usd', 'cycle.conversation_facts_backfill.max_total_cost_usd'],
  'cycle.synthesize_people.enabled': ['cycle.synthesize_people.max_daily_cost_usd'],
  'decide.provider': ['decide.budget.daily_usd'],
  'autopilot.nightly_quality_probe.enabled': ['autopilot.nightly_quality_probe.max_usd'],
  'takes.bootstrap_enabled': ['takes.bootstrap_budget_usd'],
  'dedupe.exa': ['dedupe.exa_total_cap_usd'],
};

type ConfigStore = Pick<BrainEngine, 'getConfig' | 'setConfig' | 'unsetConfig' | 'kind'>;

/** Whether a stored amount spends nothing: 0, a negative number, or text the budget parsers can't read. */
export function readsAsZero(raw: string | null | undefined): boolean {
  const text = raw?.trim().toLowerCase() ?? '';
  if (!text || ['off', 'none', 'unlimited', 'infinity'].includes(text)) return false;
  return !(Number(text) > 0);
}

/** Whether every version reads `raw` as 0. An older version runs text it can't read (`0,00`) or a negative number at the default amount. */
const isZero = (raw: string): boolean => raw.trim() !== '' && Number(raw) === 0;

const switchOf = (key: string): string | undefined => Object.keys(OLD_ZERO).find(name => name === key || OLD_ZERO[name] === key);

/** Why `config set`/`unset` of a dollar setting must not run now: its step is off, and the 0 keeps it off in older versions. */
async function paidSwitchRefusal(engine: ConfigStore, key: string, value: string | null): Promise<string | null> {
  const name = switchOf(key);
  if (!name || name === key || (value !== null && isZero(value)) || !await paidStepOff(engine, name)) return null;
  return `${name} is off, and ${key} stays 0 while it is, so an older gbrain version keeps the step off too. Nothing was changed. Turn the step on first: gbrain config set ${name} true`;
}

/**
 * Brings the old setting in line after `config set`/`unset` changed `key`. `wasOff`: the switch was off before the change.
 * Returns the lines to print.
 */
async function alignOldZero(engine: ConfigStore, key: string, change: { set: string | null; wasOff: boolean }): Promise<string[]> {
  const others = change.set !== null ? OTHER_ZEROS[key] : undefined;
  if (others && !['false', '0', 'no', 'off', 'none'].includes(change.set!.trim().toLowerCase())) {
    const zeros: string[] = [];
    for (const old of others) if (readsAsZero(await engine.getConfig(old))) zeros.push(old);
    return zeros.map(old => `Still off: ${old} is 0. Clear it to let the step spend: gbrain config unset ${old}`);
  }
  if (key in NO_OLD_ZERO && change.set !== null && await paidStepOff(engine, key)) {
    const instead = NO_OLD_ZERO[key];
    return [`An older gbrain version doesn't know ${key}, so going back a version turns this step on again${instead ? ` (there, ${instead} stops it)` : ''}.`];
  }
  const old = OLD_ZERO[key];
  if (!old) return [];
  const stored = await engine.getConfig(old);
  if (await paidStepOff(engine, key)) {
    const lines: string[] = [];
    if (stored?.trim() !== '0') {
      await engine.setConfig(old, '0');
      lines.push(`Also set ${old} = 0, so an older gbrain version keeps the step off too.${stored && !readsAsZero(stored) ? ` It was ${stored}; turning the step on again removes the 0 but doesn't bring ${stored} back.` : ''}`);
    }
    const llm = key === 'decide.remote' ? await llmDecideKeys(engine) : [];
    if (llm.length) lines.push(`That 0 doesn't stop the llm: model you use for decisions: an older version still asks it for MCP clients. Before you go back a version, run: ${llm.map(k => `gbrain config set ${k} none`).join('; ')}`);
    return lines;
  }
  if (!readsAsZero(stored) || (change.set === null && !change.wasOff)) return [];
  await engine.unsetConfig(old);
  return [`Also removed ${old} = ${stored}, which kept the step off. The default limit applies again.`];
}

/** The provider settings an older version still pays for MCP clients: it checks the remote share only for typesafe: ones, so its 0 doesn't stop an llm: one. */
async function llmDecideKeys(engine: ConfigStore): Promise<string[]> {
  const found: string[] = [];
  for (const key of ['decide.provider', 'decide.egress_fallback', ...DECIDE_SLOTS.map(slot => `decide.slots.${slot}.provider`)]) if ((await engine.getConfig(key))?.trim().toLowerCase().startsWith('llm:')) found.push(key);
  return found;
}

/** What `config set <old setting> 0` answers: the switch that does the same. */
function zeroHint(key: string, value: string): string[] {
  const name = readsAsZero(value) ? switchOf(key) : undefined;
  return name && name !== key ? [`This turns the step off. Its switch is clearer: gbrain config set ${name} false`] : [];
}

const print = (lines: readonly string[]) => { for (const line of lines) console.log(line); };

/** The user's own copy of a limit he changed himself (spend-limits.json); a switch that sets or clears its old 0 leaves it alone. A mounted brain's limits aren't in there. */
async function alignOwnLimits(engine: ConfigStore, keys: readonly string[], hostBrain: boolean): Promise<string[]> {
  const lines: string[] = [];
  for (const key of hostBrain ? keys : []) {
    const line = await syncMovedCap(engine, key);
    if (line) lines.push(line);
  }
  return lines;
}

/** Refuses (exit 1) a `config set` (`value`) or `unset` (null) the step's switch rules out; the returned call finishes the change and says so. */
export async function beforePaidSwitchChange(engine: ConfigStore, key: string, value: string | null, hostBrain: boolean): Promise<() => Promise<void>> {
  const refusal = await paidSwitchRefusal(engine, key, value);
  if (refusal) { console.error(`[config] ${refusal}`); process.exit(1); }
  const wasOff = value === null && key in OLD_ZERO && await paidStepOff(engine, key);
  return async () => {
    print([...await alignOldZero(engine, key, { set: value, wasOff }), ...(value === null ? [] : zeroHint(key, value))]);
    const ends = value === null ? null : settingEndsLine(key, value);
    if (ends) console.error(ends);
    print(await alignOwnLimits(engine, [key], hostBrain));
  };
}

/** Around a bulk unset (`--pattern`): a step whose switch is still off gets its 0 back; one whose switch went loses it. */
export async function beforeBulkUnset(engine: ConfigStore, keys: readonly string[], hostBrain: boolean): Promise<() => Promise<void>> {
  const names = [...new Set(keys.map(switchOf).filter((n): n is string => n !== undefined))];
  const off = new Set<string>();
  for (const name of names) if (await paidStepOff(engine, name)) off.add(name);
  return async () => {
    for (const name of names) print(await alignOldZero(engine, name, { set: null, wasOff: off.has(name) }));
    print(await alignOwnLimits(engine, keys, hostBrain));
  };
}
