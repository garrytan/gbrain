/**
 * The policy_hook IPC kind (GST-4183 3c-B, three-features plan PR 3 items 6 and 9; R2-E, R2-O, R2-P): the harness
 * pre-tool and post-tool hooks ask the running gbrain serve, which holds the database, for an authoritative answer.
 * Secret-gated like the sync kinds; the request carries the tool call only, and the serve decides with its own copy of
 * the policy, tool map, budgets and approvals. A leaf module: types only, no engine import.
 */

export type PolicyHookPhase = 'pre' | 'post';

/**
 * Host-derived session/room scope attached by the harness hook envelope (never parsed from tool input or message text).
 * Used to fail closed when evaluating owner-private scoped corrections in shared/wrong rooms.
 */
export interface PolicyHookSessionScope {
  agent_id?: string;
  agent_conflict?: boolean;
  session_key?: string;
  room_key?: string;
  project_id?: string;
  sender_is_owner?: boolean;
  owner_brain_allowed?: boolean;
  /** Raw factual OpenClaw host signals delegated to canonical classifySessionOwnerScope() on serve. */
  trigger?: string;
  memory_audience?: string;
  input_provenance?: string;
  chat_type?: string;
  owner_sender_verified?: boolean;
  owner_sender_required?: boolean;
  plugin_owner_agent_ids?: string[];
  plugin_owner_session_patterns?: string[];
  plugin_strict_owner_scope?: boolean;
  plugin_agent_excluded?: boolean;
  state_usable?: boolean;
  lineage_keys?: string[];
}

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
  /** Optional host-derived session/room scope for room-gated draft_only correction narrowing. */
  session_scope?: PolicyHookSessionScope;
  /** post only: whether the tool call failed, as the harness reported it. */
  failed?: boolean;
  /** pre only: the brain_ref the hook's command is enforced for (or `unknown`); a serve of another brain refuses. */
  brain?: string;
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
  /** The ledger action or one-time approval id bound to this decision. */
  action_id?: string;
  /** The brain_ref the request named, when it is this serve's brain. An older serve does not check it and leaves it out. */
  brain?: string;
  /** Explicit side-effect guarantee when a pre-tool hook blocks or asks before execution. */
  side_effects?: 'none';
  /** Documentation anchor explaining recovery for this refusal/ask. */
  docs?: string;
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
  if (req.brain !== undefined && (typeof req.brain !== 'string' || !/^[0-9a-z]{1,32}$/.test(req.brain))) return 'invalid_request:brain';
  if (req.session_scope !== undefined) {
    const sc = req.session_scope;
    if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return 'invalid_request:session_scope';
    for (const k of ['agent_id', 'session_key', 'room_key', 'project_id', 'trigger', 'memory_audience', 'input_provenance', 'chat_type'] as const) {
      const v = sc[k];
      if (v !== undefined && (typeof v !== 'string' || v.length > 256)) return 'invalid_request:session_scope';
    }
    for (const k of ['agent_conflict', 'sender_is_owner', 'owner_brain_allowed', 'owner_sender_verified', 'owner_sender_required', 'plugin_strict_owner_scope', 'plugin_agent_excluded', 'state_usable'] as const) {
      const v = sc[k];
      if (v !== undefined && typeof v !== 'boolean') return 'invalid_request:session_scope';
    }
    for (const k of ['plugin_owner_agent_ids', 'plugin_owner_session_patterns', 'lineage_keys'] as const) {
      const v = sc[k];
      if (v !== undefined) {
        if (!Array.isArray(v) || v.length > 64 || v.some((x) => typeof x !== 'string' || x.length > 256)) {
          return 'invalid_request:session_scope';
        }
      }
    }
  }
  try { if (JSON.stringify(req.input ?? {}).length > POLICY_HOOK_MAX_INPUT_BYTES) return 'invalid_request:input'; } catch { return 'invalid_request:input'; }
  return null;
}
