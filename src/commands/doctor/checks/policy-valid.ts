/**
 * policy_valid (L1): the owner and company agent policies' state. ok when there is no policy or
 * every policy is approved and parses; warn when a page is malformed, unapproved, or changed
 * outside gbrain (agents then get ask for everything, or the last approved revision), with the
 * next step from stateFix, and when the stored enforcement mode no longer verifies
 * (policy_upgrade_reapproval, with gbrain policy enforce as the step), and when an earlier rule still answers beside the
 * rule that restates it (#13485). Nothing here enforces or repairs.
 */
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { doctorVerify } from '../check-fix.ts';

export async function runPolicyValidDoctor(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
  const { POLICY_SCOPES, resolvePolicy } = await import('../../../core/policy/store.ts');
  const { stateFix } = await import('../../../core/policy/check.ts');
  const { readEnforcement, unverifiedFix } = await import('../../../core/policy/enforcement.ts');
  const enforcement = await readEnforcement(engine);
  const reset = unverifiedFix(enforcement);
  const resetRow = reset ? { status: 'warn' as const, message: reset.why, details: { enforcement: enforcement.mode, stored_mode: enforcement.unverified!.stored_mode },
    fix: { ...reset, verify: doctorVerify('policy_valid') } } : null;
  const served = (await Promise.all(POLICY_SCOPES.map(s => resolvePolicy(engine, s)))).filter(p => p.state !== 'none');
  const bad = served.filter(p => p.state !== 'ok');
  const details = { scopes: served.map(p => ({ scope: p.scope, state: p.state, served_revision: p.served_revision, page_revision: p.page_revision })) };
  const { leftoverRules } = await import('../../../core/policy/restate.ts');
  // Counted, not named: a rule can carry a merchant's name, and the policy page is private.
  const leftovers = served.reduce((n, p) => n + leftoverRules(p.authoritative ? p.rules : []).length, 0);
  if (!bad.length && !resetRow && leftovers) {
    checks.push({ name: 'policy_valid', status: 'warn', message: `${leftovers} agent policy rule(s) still answer although a later rule says the same thing with another amount or answer, so a limit you lowered may not be in force. gbrain policy show names them; setting the rule again replaces the old one.`,
      details: { ...details, leftover_rules: leftovers }, fix: { argv: ['gbrain', 'policy', 'show'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Lists the rules in force and which one was set later; only the owner changes them.', verify: doctorVerify('policy_valid') } });
    return checks;
  }
  if (!bad.length) {
    if (resetRow) checks.push({ name: 'policy_valid', ...resetRow });
    else checks.push({ name: 'policy_valid', status: 'ok', message: served.length ? `Agent policy approved and valid (${served.map(p => p.scope).join(', ')}).` : 'No agent policy is set; policy_check answers none (gbrain policy init sets one).', ...(served.length ? { details } : {}) });
    return checks;
  }
  const fix = stateFix(bad[0]);
  const pages = bad.map(p => `${p.scope} policy: ${p.state.replace(/_/g, ' ')}`).join('; ') + (fix ? `. ${fix.why}` : '');
  // Both problems in one run: the stored mode first (its fix), then every page state.
  if (resetRow) checks.push({ name: 'policy_valid', ...resetRow, message: `${resetRow.message} Also: ${pages}`, details: { ...resetRow.details, ...details } });
  else checks.push({ name: 'policy_valid', status: 'warn', message: pages, details, ...(fix ? { fix: { ...fix, verify: doctorVerify('policy_valid') } } : {}) });
  return checks;
}

export const policyValidEntry: DoctorEntry = { name: 'policy_valid', emits: ['policy_valid'], run: runPolicyValidDoctor };
