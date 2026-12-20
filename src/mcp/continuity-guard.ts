/**
 * Fail-closed worker MCP authority guard (HARNESS-287038 CF-1 / NC-7).
 *
 * Owner-only continuity verbs (task_correct, action_approve, action_claim_execute,
 * action_confirm, task_complete) are never advertised in tools/list and return
 * an explicit 403 WORKER_APPROVAL_FORBIDDEN (NC-7) refusal if invoked via MCP.
 */
import {
  OWNER_ONLY_CONTINUITY_OPS,
  buildContinuityProblemDetails,
} from '../core/continuity/types.ts';

export function continuityWorkerRefusal(
  name: string,
  remote: boolean | undefined,
): { content: { type: 'text'; text: string }[]; isError: true } | null {
  if (remote === false) return null;
  if (!OWNER_ONLY_CONTINUITY_OPS.has(name)) return null;
  const problem = buildContinuityProblemDetails({
    code: 'WORKER_APPROVAL_FORBIDDEN',
    detail: `Owner-only continuity operation "${name}" cannot be called over worker MCP (NC-7).`,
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
