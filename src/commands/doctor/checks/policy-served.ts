/**
 * policy_served_mismatch (R2-O): whether served.json, the file the harness policy hooks fall back to when gbrain serve is
 * not answering, matches the approvals in the database. The engine-free hook can only check the file's syntax, schema,
 * mode, owner and age; this is the out-of-band tamper and drift check. ok when it matches, or when nothing is enforced
 * and no file was written; warn when it differs (another writer changed it, or the policy changed with no serve
 * running), is missing or stale on an enforced brain, or fails its mode or owner check. Read-only: the fix republishes.
 */
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { agentFix } from '../check-fix.ts';

export async function runPolicyServedDoctor(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
  const { servedMismatch, servedPath } = await import('../../../core/policy/served.ts');
  const { readEnforcement } = await import('../../../core/policy/enforcement.ts');
  const [check, enforcement] = await Promise.all([servedMismatch(engine), readEnforcement(engine)]);
  const details = { path: servedPath(), state: check.state, enforcement: enforcement.mode, ...(check.differs.length ? { differs: check.differs } : {}) };
  const fix = agentFix(['gbrain', 'policy', 'show'], 'gbrain policy show publishes served.json again from the approved policy (gbrain serve does it every five minutes).', 'policy_served_mismatch');
  if (check.state === 'ok' || (check.state === 'missing' && enforcement.mode !== 'enforced')) {
    checks.push({ name: 'policy_served_mismatch', status: 'ok', message: check.state === 'ok' ? 'served.json matches the approved policy.' : 'No served.json yet; nothing is enforced, so the policy hooks stay silent.', details });
    return checks;
  }
  const message = check.state === 'mismatch'
    ? 'policy_served_mismatch: served.json differs from the approved policy in ' + check.differs.join(', ') + '. Another writer changed it, or the policy changed while gbrain serve was not running.'
    : check.state === 'missing' ? 'policy_served_missing: the brain is enforced but this machine has no served.json, so a policy hook without gbrain serve asks about every mapped call.'
    : check.state === 'stale' ? 'policy_served_stale: served.json is older than a day, so a policy hook without gbrain serve asks about every mapped call.'
    : 'policy_served_missing: served.json fails its checks (mode, owner or shape), so a policy hook without gbrain serve asks about every mapped call.';
  checks.push({ name: 'policy_served_mismatch', status: 'warn', message, details, fix });
  return checks;
}

export const policyServedEntry: DoctorEntry = { name: 'policy_served_mismatch', emits: ['policy_served_mismatch'], run: runPolicyServedDoctor };
