/**
 * The policy_hook IPC kind (GST-4183 3c-B, three-features plan PR 3 items 6 and 9; R2-E, R2-O, R2-P): the harness
 * pre-tool and post-tool hooks ask the running gbrain serve, which holds the database, for an authoritative answer.
 * Secret-gated like the sync kinds; the request carries the tool call only, and the serve decides with its own copy of
 * the policy, tool map, budgets and approvals. A leaf module: types only, no engine import.
 */

export type PolicyHookPhase = 'pre' | 'post';

export interface PolicyHookRequest {
  kind: 'policy_hook';
  protocol: 2;
  secret: string;
  phase: PolicyHookPhase;
  harness: string;
  tool: string;
  input: unknown;
  tool_use_id?: string;
  session?: string;
  /** post only: whether the tool call failed, as the harness reported it. */
  failed?: boolean;
}

export interface PolicyHookResponse {
  ok: boolean;
  protocol: 2;
  decision?: 'none' | 'ask' | 'deny';
  code?: string;
  reason?: string;
  verb?: string;
  /** The ledger action the pre hook reserved or the post hook settled or recorded. */
  action_id?: string;
  error?: string;
}

/** Bounds on what the serve accepts, so a hook request never carries more than a tool call. */
export const POLICY_HOOK_MAX_INPUT_BYTES = 64 * 1024;

export function policyHookRequestProblem(req: Partial<PolicyHookRequest>): string | null {
  if (req.phase !== 'pre' && req.phase !== 'post') return 'invalid_request:phase';
  if (typeof req.harness !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(req.harness)) return 'invalid_request:harness';
  if (typeof req.tool !== 'string' || !req.tool || req.tool.length > 256) return 'invalid_request:tool';
  if (req.tool_use_id !== undefined && (typeof req.tool_use_id !== 'string' || !req.tool_use_id || req.tool_use_id.length > 200)) return 'invalid_request:tool_use_id';
  try { if (JSON.stringify(req.input ?? {}).length > POLICY_HOOK_MAX_INPUT_BYTES) return 'invalid_request:input'; } catch { return 'invalid_request:input'; }
  return null;
}
