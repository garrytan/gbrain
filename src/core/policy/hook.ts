/**
 * The harness hook's decision and its output per harness (three-features plan PR 3, item 9; R2-E, R2-I, R2-J).
 * Engine-free: gbrain hook pre-tool asks gbrain serve over its socket first (hook-serve.ts decides there, with the
 * database, budgets and approvals), and only when serve cannot answer falls back to served.json (served.ts) here.
 *
 * The file fallback keeps denies and never lets a mapped call through (R2-E): a rule that denies answers deny, and
 * everything else answers ask, because an allow needs authoritative freshness the file cannot prove. In advisory and
 * host mode the hook stays silent, so the owner's host is never overridden (R94). A missing or unreadable file gates
 * the calls the shipped default map names; a stale one gates the calls its own map names.
 *
 * Per harness: Claude Code gets deny, ask or no opinion. Codex's PreToolUse can only block, so every ask (and every
 * missing, stale or timed-out answer) is a deny whose reason names the code and the fix. OpenClaw's plugin gets a JSON
 * answer it turns into block or requireApproval. Every reason starts with its code. No answer is ever an allow: an
 * unmapped or permitted call gets no opinion, and the harness's own approvals still apply.
 */
import type { AgentVerb } from '../agent-verbs.ts';
import { evaluatePolicy } from './evaluate.ts';
import { describeEffect } from './approvals.ts';
import { DEFAULT_TOOL_MAP, matchToolCall, type MappedCall } from './tool-map.ts';
import type { ServedRead } from './served.ts';
import type { PolicyScope } from './store.ts';

export const HOOK_HARNESSES = ['claude-code', 'codex', 'openclaw'] as const;
export type HookHarness = (typeof HOOK_HARNESSES)[number];
export type HookPhase = 'pre' | 'post';
export const isHookHarness = (h: unknown): h is HookHarness => (HOOK_HARNESSES as readonly unknown[]).includes(h);

/** Under every harness's own hook timeout (Claude Code 60 s, Codex 600 s, OpenClaw's plugin 5 s). */
export const HOOK_DEADLINE_MS = 3000;

export const HOOK_CODES = ['policy_denied', 'policy_budget_exhausted', 'policy_ask', 'policy_served_missing', 'policy_served_stale', 'policy_hook_timeout'] as const;
export type HookCode = (typeof HOOK_CODES)[number];

export interface ToolCall { harness: HookHarness; tool: string; input: unknown; tool_use_id?: string; session?: string; failed?: boolean }

export interface HookAnswer {
  decision: 'none' | 'ask' | 'deny';
  code?: HookCode;
  reason?: string;
  /** The verb the map gave this call, when mapped. */
  verb?: AgentVerb;
  /** The ledger action the serve reserved, settled or recorded. */
  action_id?: string;
  /** Answered by serve (authoritative) or from served.json; a post serve could not take is spooled for it (post-spool.ts). */
  via?: 'serve' | 'file' | 'deadline' | 'spool';
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

/** Parse the hook JSON each harness sends: tool_name and tool_input (OpenClaw: toolName and params), ids when present. */
export function toolCallOf(harness: HookHarness, raw: Record<string, unknown> | null): ToolCall | null {
  const tool = str(raw?.tool_name ?? raw?.toolName, 256);
  if (!raw || !tool) return null;
  const id = str(raw.tool_use_id ?? raw.toolCallId ?? raw.call_id, 200);
  const session = str(raw.session_id ?? raw.sessionId, 200);
  const response = raw.tool_response as Record<string, unknown> | undefined;
  const failed = raw.error !== undefined && raw.error !== null ? true : response && typeof response === 'object' && (response.is_error === true || response.success === false) ? true : undefined;
  return { harness, tool, input: raw.tool_input ?? raw.params ?? {}, ...(id ? { tool_use_id: id } : {}), ...(session ? { session } : {}), ...(failed ? { failed } : {}) };
}

const PUBLISH_FIX = 'run gbrain policy show in your own terminal (or start gbrain serve), then retry';

function gate(m: MappedCall, code: HookCode, why: string, fixLine: string): HookAnswer {
  return { decision: 'ask', code, verb: m.effect.verb, via: 'file', reason: code + ': ' + why + ' (' + describeEffect(m.effect) + '). Fix: ' + fixLine + '.' };
}

/** The scopes a local hook reads (check.ts callerScopes for a local caller). */
const LOCAL_SCOPES: readonly PolicyScope[] = ['owner', 'company'];

/** The file fallback (R2-E, R2-O): deny keeps; everything mapped asks; advisory and host stay silent. */
export function decideFromFile(read: ServedRead, call: ToolCall): HookAnswer {
  if (!('snapshot' in read)) {
    const m = matchToolCall(DEFAULT_TOOL_MAP, call.tool, call.input);
    return m ? gate(m, 'policy_served_missing', 'gbrain has no usable served policy on this machine (' + read.detail + ')', PUBLISH_FIX) : { decision: 'none', via: 'file' };
  }
  const s = read.snapshot;
  if (read.state === 'stale') {
    const m = matchToolCall(s.tool_map, call.tool, call.input);
    return m ? gate(m, 'policy_served_stale', 'the served policy on this machine is stale (' + read.detail + ')', PUBLISH_FIX) : { decision: 'none', via: 'file' };
  }
  if (s.enforcement.mode !== 'enforced') return { decision: 'none', via: 'file' };
  const m = matchToolCall(s.tool_map, call.tool, call.input);
  if (!m) return { decision: 'none', via: 'file' };
  for (const scope of s.scopes.filter(x => x.authoritative)) {
    const v = evaluatePolicy(scope.rules, m.effect);
    if (v.decision === 'deny') return { decision: 'deny', code: 'policy_denied', verb: m.effect.verb, via: 'file',
      reason: 'policy_denied: the ' + scope.scope + ' agent policy denies ' + describeEffect(m.effect) + ' (rule ' + (v.rule_id ?? 'none') + ', revision ' + (scope.revision ?? 'none') + '). Fix: only the owner can change the rule, with gbrain policy in their own terminal.' };
  }
  // Caller-scope parity: a snapshot projected for fewer scopes than this hook's caller reads still never allows.
  const partial = LOCAL_SCOPES.some(sc => !s.scopes.some(x => x.scope === sc));
  return gate(m, 'policy_ask', 'gbrain serve is not answering' + (partial ? ' and this snapshot does not carry every policy that applies' : '') + ', so this hook cannot check budgets or approvals and lets no mapped call through on its own',
    'start gbrain serve, or ' + (call.harness === 'codex' ? 'ask the owner to run the command themselves' : 'approve this call here'));
}

export function timeoutAnswer(): HookAnswer {
  return { decision: 'ask', code: 'policy_hook_timeout', via: 'deadline', reason: 'policy_hook_timeout: gbrain\'s policy hook did not answer within ' + (HOOK_DEADLINE_MS / 1000) + ' s. Fix: run gbrain doctor to see why, then retry.' };
}

/** What the harness reads: stdout and the exit code. A post-tool answer and a no-opinion answer print nothing (OpenClaw: an ack). */
export function renderHookOutput(harness: HookHarness, phase: HookPhase, a: HookAnswer): { stdout: string; exit: number } {
  if (harness === 'openclaw') {
    return { stdout: JSON.stringify({ gbrain_policy: 1, decision: phase === 'post' ? 'none' : a.decision, ...(a.code ? { code: a.code } : {}), ...(a.reason ? { reason: a.reason } : {}) }) + '\n', exit: 0 };
  }
  if (phase === 'post' || a.decision === 'none') return { stdout: '', exit: 0 };
  const decision = harness === 'codex' ? 'deny' : a.decision;
  const reason = harness === 'codex' && a.decision === 'ask'
    ? (a.reason ?? a.code ?? 'policy_ask') + ' Codex cannot ask, so gbrain blocked it; tell the user what you wanted to run.'
    : (a.reason ?? a.code ?? 'policy_ask');
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }) + '\n', exit: 0 };
}
