/**
 * policy_hook_missing (three-features plan item 10): with enforcement on, every harness whose settings are on this
 * machine (Claude Code, Codex) runs gbrain's policy hook, and has run it in the last 7 days. Otherwise its own tool
 * calls (another server's send, spend or publish tools, a shell gbrain purge) are not gated, whatever the policy says.
 * ok when nothing is enforced, when no harness is here, or when each one is wired and alive; warn names the harness
 * and the step: policy_hook_missing when the hook is not installed, incomplete or untrusted (gbrain policy setup),
 * policy_hook_outdated when the hook's command says another enforcement than the brain's (#13626), and
 * policy_hook_silent when it is installed but the harness has not run it for 7 days (the hook was turned off in the
 * harness, or the harness runs from another settings file). Read-only.
 */
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { agentFix } from '../check-fix.ts';
import type { PolicyHookPaths } from '../../../core/setup/policy-hook.ts';

export const POLICY_HOOK_SILENT_MS = 7 * 24 * 3600 * 1000;

export async function runPolicyHookDoctor(ctx: DoctorContext, now = Date.now(), paths: PolicyHookPaths = {}): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const { readEnforcement } = await import('../../../core/policy/enforcement.ts');
  const { nextMark, policyHookEnforcement, policyHookHealth } = await import('../../../core/setup/policy-hook.ts');
  const mode = (await readEnforcement(engine)).mode;
  const enforcement = await policyHookEnforcement(engine);
  const here = policyHookHealth(paths).filter(h => h.present);
  const details = { enforcement: mode, harnesses: here.map(h => ({ harness: h.harness, state: h.state, last_seen: h.last_seen })) };
  const missing = here.filter(h => h.state !== 'active');
  // Also a hook whose prefilter is gone: with a stale enforced mark that is the one that blocks everything.
  const outdated = here.filter(h => h.state !== 'missing' && h.state !== 'unreadable' && h.mark !== (mode === 'enforced' ? 'enforced' : 'not_enforced'));
  const old = (iso: string | null) => iso === null || now - Date.parse(iso) > POLICY_HOOK_SILENT_MS;
  const silent = here.filter(h => old(h.last_seen) && !(h.last_seen === null && !old(h.wired_at)));
  const checks: Check[] = [];
  if (mode === 'enforced' && missing.length) {
    const h = missing[0]!;
    checks.push({ name: 'policy_hook_missing', status: 'warn', details,
      message: `policy_hook_missing: enforcement is on, but ${missing.map(m => `${m.harness} (${m.state})`).join(' and ')} does not run gbrain's policy hook, so its own tool calls are not gated. ${h.detail}.`,
      fix: agentFix(['gbrain', 'policy', 'setup', '--harness', h.harness], `Installs (or repairs) gbrain's PreToolUse and PostToolUse hooks for ${h.harness}; a rerun keeps what is already done.`, 'policy_hook_missing') });
  } else if (outdated.length) {
    const h = outdated[0]!;
    const who = outdated.map(o => o.harness).join(' and ');
    const setup = ['gbrain', 'policy', 'setup', '--harness', h.harness];
    if (mode === 'enforced') checks.push({ name: 'policy_hook_missing', status: 'warn', details, message: `policy_hook_outdated: enforcement is on, but the policy hook of ${who} does not say so, so if gbrain's folder is ever deleted its tool calls may go through unchecked.`,
      fix: agentFix(setup, `Writes the enforcement into gbrain's hooks for ${h.harness}; a rerun keeps what is already done.`, 'policy_hook_missing') });
    else if (h.mark === null) checks.push({ name: 'policy_hook_missing', status: 'warn', details, message: `policy_hook_outdated: the policy hook of ${who} is from an older gbrain. Enforcement is ${mode}, but if gbrain's folder is ever deleted that hook may block every tool call there.`,
      fix: agentFix(setup, `Refreshes gbrain's hooks for ${h.harness}. It also asks the owner for a code to turn enforcement on; leave that empty to keep enforcement ${mode}, and the hooks are refreshed all the same.`, 'policy_hook_missing') });
    else if (nextMark({ mark: h.mark, brain: h.brain }, enforcement).mark === 'not_enforced') checks.push({ name: 'policy_hook_missing', status: 'warn', details, message: `policy_hook_outdated: enforcement is ${mode}, but the policy hook of ${who} still says it is on, so if gbrain's folder is ever deleted every tool call there is blocked.`,
      fix: agentFix(['gbrain', 'policy', 'enforce', mode], 'Keeps the enforcement mode as it is and writes it into gbrain\'s hooks on this machine.', 'policy_hook_missing') });
    else checks.push({ name: 'policy_hook_missing', status: 'warn', details, message: `policy_hook_outdated: this brain's enforcement is ${mode}, but the policy hook of ${who} says enforced, turned on for another brain. If gbrain's folder is ever deleted, every tool call there is blocked. If the owner wants it off, they delete the two entries that contain GBRAIN_HOOK_LANE=policy from ${h.path} by hand and run ${setup.join(' ')}.`,
      fix_unavailable_reason: 'operator_judgement' });
  } else if (mode === 'enforced' && silent.length) {
    checks.push({ name: 'policy_hook_missing', status: 'warn', details,
      message: `policy_hook_silent: ${silent.map(s => s.harness).join(' and ')} has not run gbrain's policy hook for 7 days though it is installed, so the hook may be turned off in the harness or the harness may read another settings file.`,
      fix: agentFix(['gbrain', 'policy', 'test', 'Bash', '--input', '{"command":"gbrain delete x --purge"}', '--harness', silent[0]!.harness], 'Shows what the hook answers; then run one gated tool call in the harness and run gbrain doctor again.', 'policy_hook_missing') });
  } else {
    checks.push({ name: 'policy_hook_missing', status: 'ok', details,
      message: mode !== 'enforced' ? 'Nothing is enforced, so no harness needs gbrain\'s policy hook.'
        : !here.length ? 'No Claude Code or Codex settings on this machine, so no harness hook is needed here.'
        : `Each harness here runs gbrain's policy hook: ${here.map(h => `${h.harness} (last ran ${h.last_seen ?? 'not yet'})`).join(', ')}.` });
  }
  return checks;
}

export const policyHookEntry: DoctorEntry = { name: 'policy_hook_missing', emits: ['policy_hook_missing'], run: runPolicyHookDoctor };
