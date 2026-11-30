/**
 * The harness hook's decision and its output per harness (three-features plan PR 3, item 9; R2-A, R2-E, R2-I, R2-J).
 * Engine-free: gbrain hook pre-tool asks gbrain serve over its socket first (hook-serve.ts decides there, with the
 * database, budgets and approvals), and only when serve cannot answer falls back to served.json (served.ts) here.
 *
 * The file fallback keeps denies and never lets a mapped call through (R2-E): a rule that denies answers deny, and
 * everything else answers ask, because an allow needs authoritative freshness the file cannot prove. In advisory and
 * host mode the hook stays silent, so the owner's host is never overridden (R94). A missing or unreadable file gates
 * the calls the shipped default map names; a stale one gates the calls its own map names.
 *
 * Per harness: Claude Code gets deny, ask or no opinion. Codex's PreToolUse can only block, so every ask (and every
 * missing, stale or timed-out answer) is a deny whose reason names the code and the owner's approval command.
 * OpenClaw's plugin gets a JSON answer it turns into block or requireApproval. Every reason starts with its code.
 */
import type { AgentVerb } from '../agent-verbs.ts';
import { evaluatePolicy } from './evaluate.ts';
import { describeEffect } from './approvals.ts';
import { DEFAULT_TOOL_MAP, matchToolCall, type MappedCall } from './tool-map.ts';
import type { ServedRead } from './served.ts';

export const HOOK_HARNESSES = ['claude-code', 'codex', 'openclaw'] as const;
export type HookHarness = (typeof HOOK_HARNESSES)[number];
export type HookPhase = 'pre' | 'post';

/** Under every harness's own hook timeout (Claude Code 60 s, Codex 600 s, OpenClaw's plugin 5 s). */
export const HOOK_DEADLINE_MS = 3000;
export const HOOK_SOCKET_TIMEOUT_MS = 2000;

export const HOOK_CODES = ['policy_denied', 'policy_budget_exhausted', 'policy_ask', 'policy_served_missing', 'policy_served_stale', 'policy_hook_timeout'] as const;
export type HookCode = (typeof HOOK_CODES)[number];

export interface ToolCall { harness: HookHarness; tool: string; input: unknown; tool_use_id?: string; session?: string; response?: unknown }

export interface HookAnswer {
  decision: 'none' | 'ask' | 'deny';
  code?: HookCode;
  reason?: string;
  /** The verb the map gave this call, when mapped. */
  verb?: AgentVerb;
  /** A pending owner approval (policy_ask on the socket path): approving it lets the same call through once. */
  approval_id?: string;
  /** Answered by serve (authoritative) or from served.json. */
  via?: 'serve' | 'file';
}

/** Parse the hook JSON every harness sends: tool_name and tool_input, plus tool_use_id and session_id when present. */
export function toolCallOf(harness: HookHarness, raw: Record<string, unknown> | null): ToolCall | null {
  const tool = raw?.tool_name ?? raw?.toolName;
  if (typeof tool !== 'string' || !tool) return null;
  const id = raw!.tool_use_id ?? raw!.toolCallId ?? raw!.call_id;
  const session = raw!.session_id ?? raw!.sessionId;
  return { harness, tool: tool.slice(0, 256), input: raw!.tool_input ?? raw!.params ?? {},
    ...(typeof id === 'string' && id ? { tool_use_id: id.slice(0, 200) } : {}),
    ...(typeof session === 'string' && session ? { session: session.slice(0, 200) } : {}),
    ...(raw!.tool_response !== undefined ? { response: raw!.tool_response } : raw!.result !== undefined ? { response: raw!.result } : {}) };
}

const PUBLISH_FIX = 'run gbrain policy publish (or start gbrain serve), then retry';

function gate(m: MappedCall, code: HookCode, why: string, fixLine: string): HookAnswer {
  return { decision: 'ask', code, verb: m.effect.verb, via: 'file', reason: `${code}: ${why} (${describeEffect(m.effect)}). Fix: ${fixLine}.` };
}

/** The file fallback (R2-E, R2-O): deny keeps; everything mapped asks; advisory and host stay silent. */
export function decideFromFile(read: ServedRead, call: ToolCall): HookAnswer {
  if (read.state === 'missing' || read.state === 'malformed') {
    const m = matchToolCall(DEFAULT_TOOL_MAP, call.tool, call.input);
    return m ? gate(m, 'policy_served_missing', `gbrain has no usable served policy on this machine (${read.detail})`, PUBLISH_FIX) : { decision: 'none', via: 'file' };
  }
  const s = read.snapshot;
  if (read.state === 'stale') {
    const m = matchToolCall(s.tool_map, call.tool, call.input);
    return m ? gate(m, 'policy_served_stale', `the served policy on this machine is stale (${read.detail})`, PUBLISH_FIX) : { decision: 'none', via: 'file' };
  }
  if (s.enforcement.mode !== 'enforced') return { decision: 'none', via: 'file' };
  const m = matchToolCall(s.tool_map, call.tool, call.input);
  if (!m) return { decision: 'none', via: 'file' };
  for (const scope of s.scopes.filter(x => x.authoritative)) {
    const v = evaluatePolicy(scope.rules, m.effect);
    if (v.decision === 'deny') return { decision: 'deny', code: 'policy_denied', verb: m.effect.verb, via: 'file',
      reason: `policy_denied: the ${scope.scope} agent policy denies ${describeEffect(m.effect)} (rule ${v.rule_id ?? 'none'}, revision ${scope.revision ?? 'none'}). Fix: only the owner can change the rule, with gbrain policy in their own terminal.` };
  }
  return gate(m, 'policy_ask', 'gbrain serve is not running, so this hook cannot check budgets or approvals and lets no mapped call through on its own', `start gbrain serve, or ${call.harness === 'claude-code' ? 'approve this call here' : 'ask the owner to run the command yourself'}`);
}

export function timeoutAnswer(): HookAnswer {
  return { decision: 'ask', code: 'policy_hook_timeout', reason: `policy_hook_timeout: gbrain's policy hook did not answer within ${HOOK_DEADLINE_MS / 1000} s. Fix: run gbrain policy test <tool> to see why, then retry.` };
}

/** What the harness reads: stdout and the exit code. A post-tool answer and a no-opinion answer print nothing. */
export function renderHookOutput(harness: HookHarness, phase: HookPhase, a: HookAnswer): { stdout: string; exit: number } {
  if (harness === 'openclaw') return { stdout: `${JSON.stringify({ gbrain_policy: 1, decision: a.decision, ...(a.code ? { code: a.code } : {}), ...(a.reason ? { reason: a.reason } : {}), ...(a.approval_id ? { approval_id: a.approval_id } : {}) })}\n`, exit: 0 };
  if (phase === 'post' || a.decision === 'none') return { stdout: '', exit: 0 };
  const decision = harness === 'codex' ? 'deny' : a.decision;
  return { stdout: `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: a.reason ?? a.code ?? 'policy_ask' } })}\n`, exit: 0 };
}
