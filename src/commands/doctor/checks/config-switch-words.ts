/**
 * config_switch_words (#13349): an on/off setting holds a word that does not do what it says. Either an older release
 * stored `on` for a paid or access setting that it read as off, which stays off until someone sets it again, or the
 * value is no on/off word at all. Reads the config table once; `config set` writes neither any more.
 */
import { storedSwitchProblems, type StoredSwitchProblem } from '../../../core/config-switches.ts';
import { inertText, type Action } from '../../../core/agent-output.ts';
import type { Check } from '../../doctor.ts';
import { checkError, doctorVerify } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

/** auto_chronicle has its own check for an unreadable value. */
const COVERED_ELSEWHERE = new Set(['auto_chronicle']);

const describe = (p: StoredSwitchProblem) => {
  const set = `${p.key} is stored as '${inertText(p.value, 40)}'`;
  const on = `gbrain config set ${p.key} true`;
  const off = `gbrain config set ${p.key} false`;
  return p.kind === 'held'
    ? `${set}, which an earlier release did not read as on, so it was not turned on by the upgrade. To turn it on: \`${on}\`${p.costs ? ` (costs money: ${p.costs})` : ''}. To keep it off: \`${off}\`.`
    : `${set}, which is neither on nor off. Set it with \`${on}\`${p.costs ? ` (costs money: ${p.costs})` : ''} or \`${off}\`.`;
};

async function runConfigSwitchWords(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  let config: Record<string, string>;
  try { config = await connectedEngine(ctx).getAllConfig(); }
  catch (e) { checks.push(checkError('config_switch_words', 'the stored on/off settings', e)); return checks; }
  const problems = storedSwitchProblems(config).filter(p => !COVERED_ELSEWHERE.has(p.key));
  if (!problems.length) { checks.push({ name: 'config_switch_words', status: 'ok', message: 'Every on/off setting holds a word gbrain reads as on or off.' }); return checks; }
  const first = problems[0]!;
  const fix: Action = { argv: ['gbrain', 'config', 'set', first.key, '<ON_OR_OFF>'], consent: first.costs ? ['paid', 'egress'] : [], actor: 'user', requires_exclusive: false,
    inputs: [{ name: 'ON_OR_OFF', how: `true or false; ask the user whether ${first.key} should be on.` }],
    why: `Stores what the user wants for ${first.key}${first.costs ? `. Turning it on costs money: ${first.costs}` : ''}.`,
    user_message: `Should ${first.key} be on or off?${first.costs ? ` Turning it on costs money: ${first.costs}.` : ''}`,
    verify: doctorVerify('config_switch_words') };
  checks.push({ name: 'config_switch_words', status: 'warn', message: problems.map(describe).join(' '), fix,
    details: { settings: problems.map(p => ({ key: p.key, value: inertText(p.value, 40), kind: p.kind, paid: !!p.costs })) } });
  return checks;
}

export const configSwitchWordsEntry: DoctorEntry = { name: 'config_switch_words', emits: ['config_switch_words'], run: runConfigSwitchWords };
