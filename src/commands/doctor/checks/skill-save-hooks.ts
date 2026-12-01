/**
 * SKILL check: `skill_save_hooks`, the doctor face of `gbrain skills hooks`
 * (core/skills/save-hooks.ts). Lists the skill-saved hooks and each one's last
 * outcome. Warns when the hook folder or a hook in it is unsafe (so it never
 * runs), or a hook's last run failed or timed out; a folder that does not
 * exist is not applicable. Reads local files only, so it runs the same on
 * repo-less brains and with no brain.
 */

import { lastHookOutcomes, listSaveHooks } from '../../../core/skills/save-hooks.ts';
import type { Check } from '../../doctor.ts';
import type { DoctorEntry } from '../context.ts';
import { checkError, infoCheck } from '../check-fix.ts';

async function runSkillSaveHooks(): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    const listing = listSaveHooks(process.env);
    if (listing.state === 'absent' || listing.state === 'unsupported') {
      checks.push(infoCheck('skill_save_hooks', listing.state === 'absent' ? 'No skill-saved hooks (GBRAIN_HOME/.gbrain/hooks/skill-saved.d/ does not exist)' : listing.why ?? 'skill-saved hooks are not supported here', 'not_applicable'));
      return checks;
    }
    const last = lastHookOutcomes(process.env);
    const hooks = listing.hooks.map(h => ({ name: h.name, runs: h.runs, ...(h.why ? { why: h.why } : {}), last: last.get(h.name) ?? null }));
    const details = { dir: listing.dir, state: listing.state, hooks };
    const unsafe = hooks.filter(h => !h.runs && h.why && /symlink|owned by|writable by/.test(h.why));
    const failing = hooks.filter(h => h.runs && h.last && h.last.outcome !== 'ok');
    const issues = [
      ...unsafe.map(h => ({ type: 'hook_unsafe', skill: h.name, action: 'It does not run because ' + h.why + '; fix its owner or mode (chmod 700), or remove it.' })),
      ...failing.map(h => ({ type: 'hook_' + h.last!.outcome, skill: h.name, action: 'Its last run (' + h.last!.cursor + ') ended ' + h.last!.outcome + (h.last!.exit_code !== undefined ? ' with exit ' + h.last!.exit_code : '') + '; check the hook.' })),
    ];
    const summary = hooks.filter(h => h.runs).length + ' skill-saved hook(s) run after each save';
    if (listing.state === 'unsafe') checks.push({ name: 'skill_save_hooks', status: 'warn', message: (listing.why ?? 'The skill-saved hook folder is unsafe') + '. Run: gbrain skills hooks', details });
    else if (issues.length) checks.push({ name: 'skill_save_hooks', status: 'warn', message: summary + '; ' + issues.length + ' need attention. Run: gbrain skills hooks', issues, details });
    else checks.push({ name: 'skill_save_hooks', status: 'ok', message: summary, details });
  } catch (err) {
    checks.push(checkError('skill_save_hooks', 'read the skill-saved hooks', err, { status: 'warn' }));
  }
  return checks;
}

export const skillSaveHooksEntry: DoctorEntry = {
  name: 'skill_save_hooks',
  emits: ['skill_save_hooks'],
  run: runSkillSaveHooks,
};
