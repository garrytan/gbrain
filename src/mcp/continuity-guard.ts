/**
 * Fail-closed worker MCP authority guard (HARNESS-287038 CF-1 / NC-7).
 *
 * Owner-only continuity verbs (task_correct, action_approve, action_claim_execute,
 * action_confirm, task_complete) are never advertised in tools/list and return
 * an explicit 403 WORKER_APPROVAL_FORBIDDEN (NC-7) refusal if invoked via MCP.
 * Also intercepts self-approval fields on action_propose before strict unknown-param
 * validation so callers always receive 403 WORKER_APPROVAL_FORBIDDEN (NC-7).
 */
import {
  OWNER_ONLY_CONTINUITY_OPS,
  WORKER_FORBIDDEN_PROPOSE_KEYS,
  buildContinuityProblemDetails,
} from '../core/continuity/types.ts';

function workerForbiddenResult(detail: string): { content: { type: 'text'; text: string }[]; isError: true } {
  const problem = buildContinuityProblemDetails({
    code: 'WORKER_APPROVAL_FORBIDDEN',
    detail,
  });
  return {
    isError: true,
    content: [{
      type: 'text',
      text: JSON.stringify({
        error: problem.code,
        code: problem.code,
        status: problem.status,
        invariant: problem.invariant,
        message: problem.detail,
        problem,
      }),
    }],
  };
}

export function continuityWorkerRefusal(
  name: string,
  remote: boolean | undefined,
  params?: Record<string, unknown>,
): { content: { type: 'text'; text: string }[]; isError: true } | null {
  if (remote === false) return null;
  if (OWNER_ONLY_CONTINUITY_OPS.has(name)) {
    return workerForbiddenResult(`Owner-only continuity operation "${name}" cannot be called over worker MCP (NC-7).`);
  }
  if (name === 'action_propose' && params && typeof params === 'object') {
    for (const key of Object.keys(params)) {
      if (WORKER_FORBIDDEN_PROPOSE_KEYS.has(key) && params[key] !== undefined) {
        return workerForbiddenResult(`Worker action_propose cannot set owner-only field "${key}" (NC-7).`);
      }
    }
  }
  return null;
}
