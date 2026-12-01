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
  /** The hook cut long strings out of an input too large to send whole (boundHookInput). */
  truncated?: boolean;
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
export const POLICY_HOOK_CUT_STRING = 1024;
const CUT_ITEMS = 64;

/**
 * The tool input as the hook sends it: whole when it fits POLICY_HOOK_MAX_INPUT_BYTES, otherwise with every string cut to
 * 1 KB, lists and objects to 64 items and nesting to 8 levels, marked truncated, so a padded input still reaches serve
 * (which then counts any input matcher as a hit) instead of being refused at both hooks and never counted.
 */
export function boundHookInput(input: unknown): { input: unknown; truncated?: true } {
  let size = Infinity;
  try { size = JSON.stringify(input ?? {}).length; } catch { /* a cycle or BigInt: cut below */ }
  if (size <= POLICY_HOOK_MAX_INPUT_BYTES) return { input: input ?? {} };
  const cut = (v: unknown, depth: number): unknown => typeof v === 'string' ? v.slice(0, POLICY_HOOK_CUT_STRING)
    : typeof v === 'number' || typeof v === 'boolean' || v === null ? v
    : depth >= 8 || typeof v !== 'object' ? null
    : Array.isArray(v) ? v.slice(0, CUT_ITEMS).map(x => cut(x, depth + 1))
    : Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, CUT_ITEMS).map(([k, x]) => [k.slice(0, 64), cut(x, depth + 1)]));
  const small = cut(input, 0);
  return { input: JSON.stringify(small ?? {}).length <= POLICY_HOOK_MAX_INPUT_BYTES ? small ?? {} : {}, truncated: true };
}

export function policyHookRequestProblem(req: Partial<PolicyHookRequest>): string | null {
  if (req.phase !== 'pre' && req.phase !== 'post') return 'invalid_request:phase';
  if (typeof req.harness !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(req.harness)) return 'invalid_request:harness';
  if (typeof req.tool !== 'string' || !req.tool || req.tool.length > 256) return 'invalid_request:tool';
  if (req.tool_use_id !== undefined && (typeof req.tool_use_id !== 'string' || !req.tool_use_id || req.tool_use_id.length > 200)) return 'invalid_request:tool_use_id';
  try { if (JSON.stringify(req.input ?? {}).length > POLICY_HOOK_MAX_INPUT_BYTES) return 'invalid_request:input'; } catch { return 'invalid_request:input'; }
  return null;
}
