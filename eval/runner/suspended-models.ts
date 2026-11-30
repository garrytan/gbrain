/**
 * The call-time side of the gpt-4o suspension (CLAUDE.md "Choose models"; model-defaults.ts SUSPENSION_RULE). The
 * registry check refuses a suspended model listed by a new campaign; this refuses one at the moment a request would go
 * to a provider's real host, in the shared chat client and in the budget ledger's paid-request guard, so a default or an
 * ad hoc direct run cannot spend on it either. Calls a runner sends through a loopback metering proxy are not refused
 * here, and neither the proxy nor the batch lane refuses them yet. gpt-5.4-mini, which is never run, is refused the same
 * way with no exception. Cached replies and keyless fakes are not provider calls and are not refused.
 *
 * A frozen protocol or pinned harness that still names a suspended model (DEFAULT_MODEL_EXCEPTIONS, any kind but
 * pending-move, such as LongMemEval's official judge) runs only when the operator names that exception in
 * GBRAIN_EVALS_SUSPENDED_EXCEPTION (comma-separated for several), and only for the models it lists, after the Captain
 * approves the use.
 */
import { bareModelId, DEFAULT_MODEL_EXCEPTIONS, suspendedModelProblem } from './model-defaults.ts';

export const SUSPENDED_EXCEPTION_ENV = 'GBRAIN_EVALS_SUSPENDED_EXCEPTION';

const unprefixed = (model: string) => model.trim().toLowerCase().replace(/^[a-z0-9_-]+:/, '');

/** Why a provider call on `model` is refused now, or null when the model is not suspended or a named frozen protocol covers it. */
export function suspendedCallProblem(model: string, env: Record<string, string | undefined> = process.env): string | null {
  if (bareModelId(model).split('/').pop() === 'gpt-5.4-mini') return `${model}: gpt-5.4-mini is never run (CLAUDE.md "Choose models"); the ledger keeps its price only to cost published Cat 40 rows`;
  const problem = suspendedModelProblem(model);
  if (!problem) return null;
  const named = (env[SUSPENDED_EXCEPTION_ENV] ?? '').split(',').map(s => s.trim()).filter(n => Object.hasOwn(DEFAULT_MODEL_EXCEPTIONS, n));
  if (named.some(n => DEFAULT_MODEL_EXCEPTIONS[n]!.kind !== 'pending-move' && DEFAULT_MODEL_EXCEPTIONS[n]!.models.some(m => unprefixed(m) === unprefixed(model)))) return null;
  return `${problem}. A frozen protocol that names it runs only with ${SUSPENDED_EXCEPTION_ENV}=<its DEFAULT_MODEL_EXCEPTIONS name, or several comma-separated> (model-defaults.ts), after the Captain approves the use`;
}

/** Refuses a memory-qa reading run whose benchmark has no default reader or judge, where a gpt-4o fallback used to stand. */
export function noQaDefault(benchmark: string, flag: '--reader' | '--judge'): never {
  throw new Error(`${flag} is required: benchmark ${benchmark} has no default ${flag.slice(2)}, and the gpt-4o fallback is suspended (CLAUDE.md "Choose models")`);
}
