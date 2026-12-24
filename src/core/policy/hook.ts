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
import type { PolicyHookSessionScope } from '../context/policy-hook-ipc.ts';
import { evaluatePolicy } from './evaluate.ts';
import { describeEffect } from './approvals.ts';
import { UNKNOWN_BRAIN } from './enforcement.ts';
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

export interface ToolCall {
  harness: HookHarness;
  tool: string;
  input: unknown;
  tool_use_id?: string;
  session?: string;
  session_scope?: PolicyHookSessionScope;
  failed?: boolean;
}

export interface HookAnswer {
  decision: 'none' | 'ask' | 'deny';
  code?: HookCode;
  reason?: string;
  /** The verb the map gave this call, when mapped. */
  verb?: AgentVerb;
  /** The ledger action or approval id the serve reserved, settled or recorded. */
  action_id?: string;
  /** Explicit side-effect guarantee when a pre-tool hook blocks or asks. */
  side_effects?: 'none';
  /** Documentation anchor for refusal/ask recovery. */
  docs?: string;
  /** Answered by serve (authoritative) or from served.json; a post serve could not take is spooled for it (post-spool.ts). */
  via?: 'serve' | 'file' | 'deadline' | 'spool';
}

const str = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v ? v.slice(0, max) : undefined);

const strictStr = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined;
  return typeof v === 'string' && v.trim() ? v.trim().slice(0, 256) : '__malformed__';
};

const strictBool = (v: unknown, malformedValue: boolean): boolean | undefined => {
  if (v === undefined || v === null) return undefined;
  return typeof v === 'boolean' ? v : malformedValue;
};

const pickScopeField = (nested: Record<string, unknown> | null, raw: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (nested && nested[k] !== undefined) return nested[k];
  for (const k of keys) if (raw[k] !== undefined) return raw[k];
  return undefined;
};

function extractHostSessionScope(raw: Record<string, unknown>): PolicyHookSessionScope | undefined {
  const nested = raw.session_scope && typeof raw.session_scope === 'object' && !Array.isArray(raw.session_scope)
    ? (raw.session_scope as Record<string, unknown>)
    : null;
  const agent_id = str(nested?.agent_id ?? raw.agent_id ?? raw.agentId, 256);
  const agent_conflict = strictBool(pickScopeField(nested, raw, 'agent_conflict', 'agentConflict'), true);
  const session_key = str(nested?.session_key ?? raw.session_key ?? raw.sessionKey, 256);
  const room_key = str(nested?.room_key ?? raw.room_key ?? raw.roomKey, 256);
  const project_id = str(nested?.project_id ?? raw.project_id ?? raw.projectId, 256);
  const sender_is_owner = strictBool(pickScopeField(nested, raw, 'sender_is_owner', 'senderIsOwner'), false);
  const owner_brain_allowed = strictBool(pickScopeField(nested, raw, 'owner_brain_allowed', 'ownerBrainAllowed'), false);
  const trigger = strictStr(pickScopeField(nested, raw, 'trigger'));
  const memory_audience = strictStr(pickScopeField(nested, raw, 'memory_audience'));
  const input_provenance = strictStr(pickScopeField(nested, raw, 'input_provenance'));
  const chat_type = strictStr(pickScopeField(nested, raw, 'chat_type'));
  const owner_sender_verified = strictBool(pickScopeField(nested, raw, 'owner_sender_verified'), false);
  const owner_sender_required = strictBool(pickScopeField(nested, raw, 'owner_sender_required'), true);
  const plugin_agent_excluded = strictBool(pickScopeField(nested, raw, 'plugin_agent_excluded'), true);
  const state_usable = strictBool(pickScopeField(nested, raw, 'state_usable'), false);
  const rawOwners = pickScopeField(nested, raw, 'plugin_owner_agent_ids');
  const plugin_owner_agent_ids = rawOwners === undefined
    ? undefined
    : Array.isArray(rawOwners)
      ? rawOwners.filter((v): v is string => typeof v === 'string').slice(0, 64).map((v) => v.slice(0, 256))
      : [];
  const rawPatterns = pickScopeField(nested, raw, 'plugin_owner_session_patterns');
  const plugin_owner_session_patterns = rawPatterns === undefined
    ? undefined
    : Array.isArray(rawPatterns)
      ? rawPatterns.map((v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, 256) : '__malformed__')).slice(0, 64)
      : ['__malformed__'];
  const plugin_strict_owner_scope = strictBool(pickScopeField(nested, raw, 'plugin_strict_owner_scope'), true);
  const rawLineage = pickScopeField(nested, raw, 'lineage_keys');
  const lineage_keys = rawLineage === undefined
    ? undefined
    : Array.isArray(rawLineage)
      ? rawLineage.map((v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim().slice(0, 256) : '__malformed__')).slice(0, 64)
      : ['__malformed__'];
  const out: PolicyHookSessionScope = {
    ...(agent_id !== undefined ? { agent_id } : {}),
    ...(agent_conflict !== undefined ? { agent_conflict } : {}),
    ...(session_key !== undefined ? { session_key } : {}),
    ...(room_key !== undefined ? { room_key } : {}),
    ...(project_id !== undefined ? { project_id } : {}),
    ...(sender_is_owner !== undefined ? { sender_is_owner } : {}),
    ...(owner_brain_allowed !== undefined ? { owner_brain_allowed } : {}),
    ...(trigger !== undefined ? { trigger } : {}),
    ...(memory_audience !== undefined ? { memory_audience } : {}),
    ...(input_provenance !== undefined ? { input_provenance } : {}),
    ...(chat_type !== undefined ? { chat_type } : {}),
    ...(owner_sender_verified !== undefined ? { owner_sender_verified } : {}),
    ...(owner_sender_required !== undefined ? { owner_sender_required } : {}),
    ...(plugin_owner_agent_ids !== undefined ? { plugin_owner_agent_ids } : {}),
    ...(plugin_owner_session_patterns !== undefined ? { plugin_owner_session_patterns } : {}),
    ...(plugin_strict_owner_scope !== undefined ? { plugin_strict_owner_scope } : {}),
    ...(plugin_agent_excluded !== undefined ? { plugin_agent_excluded } : {}),
    ...(state_usable !== undefined ? { state_usable } : {}),
    ...(lineage_keys !== undefined && lineage_keys.length > 0 ? { lineage_keys } : {}),
  };
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Parse the hook JSON each harness sends: tool_name and tool_input (OpenClaw: toolName and params), ids and host session scope when present. */
export function toolCallOf(harness: HookHarness, raw: Record<string, unknown> | null): ToolCall | null {
  const tool = str(raw?.tool_name ?? raw?.toolName, 256);
  if (!raw || !tool) return null;
  const id = str(raw.tool_use_id ?? raw.toolCallId ?? raw.call_id, 200);
  const session = str(raw.session_id ?? raw.sessionId, 200);
  const session_scope = extractHostSessionScope(raw);
  const response = raw.tool_response as Record<string, unknown> | undefined;
  const failed = raw.error !== undefined && raw.error !== null ? true : response && typeof response === 'object' && (response.is_error === true || response.success === false) ? true : undefined;
  return {
    harness,
    tool,
    input: raw.tool_input ?? raw.params ?? {},
    ...(id ? { tool_use_id: id } : {}),
    ...(session ? { session } : {}),
    ...(session_scope ? { session_scope } : {}),
    ...(failed ? { failed } : {}),
  };
}

const PUBLISH_FIX = 'run gbrain policy show in your own terminal (or start gbrain serve), then retry';
const DOCTOR_FIX = 'start gbrain serve for the brain that is enforced, or run gbrain doctor --only policy_hook_missing in your own terminal, which says what is out of date';

function gate(m: MappedCall, code: HookCode, why: string, fixLine: string): HookAnswer {
  return { decision: 'ask', code, verb: m.effect.verb, via: 'file', reason: code + ': ' + why + ' (' + describeEffect(m.effect) + '). Fix: ' + fixLine + '.' };
}

/** The scopes a local hook reads (check.ts callerScopes for a local caller). */
const LOCAL_SCOPES: readonly PolicyScope[] = ['owner', 'company'];

/**
 * The file fallback (R2-E, R2-O): deny keeps; everything mapped asks; advisory and host stay silent. `enforcedFor`: the
 * brain_ref the hook's own command says the owner's policy is enforced for (#13626). Then only an enforced snapshot of that
 * brain knows which calls the policy covers. With any other, or none, every call asks.
 */
export function decideFromFile(read: ServedRead, call: ToolCall, enforcedFor: string | null = null): HookAnswer {
  if (enforcedFor !== null) {
    const s = 'snapshot' in read ? read.snapshot : null;
    const [code, why, fixLine] = !s ? ['policy_served_missing', 'gbrain has no usable served policy on this machine (' + (read as { detail: string }).detail + ')', PUBLISH_FIX] as const
      : (s.brain ?? UNKNOWN_BRAIN) !== enforcedFor ? ['policy_served_stale', 'the served policy on this machine belongs to another brain', DOCTOR_FIX] as const
      : s.enforcement.mode !== 'enforced' ? ['policy_served_stale', 'the served policy on this machine says ' + s.enforcement.mode, DOCTOR_FIX] as const
      : [];
    if (code) return { decision: 'ask', code, via: 'file', reason: code + ': this hook says your agent policy is enforced, but ' + why + ', so it cannot tell whether the policy covers this call. Fix: ' + fixLine + '.' };
  }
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
    return {
      stdout: JSON.stringify({
        gbrain_policy: 1,
        decision: phase === 'post' ? 'none' : a.decision,
        ...(a.code ? { code: a.code } : {}),
        ...(a.reason ? { reason: a.reason } : {}),
        ...(a.side_effects ? { side_effects: a.side_effects } : {}),
        ...(a.docs ? { docs: a.docs } : {}),
      }) + '\n',
      exit: 0,
    };
  }
  if (phase === 'post' || a.decision === 'none') return { stdout: '', exit: 0 };
  const decision = harness === 'codex' ? 'deny' : a.decision;
  const reason = harness === 'codex' && a.decision === 'ask'
    ? (a.reason ?? a.code ?? 'policy_ask') + ' Codex cannot ask, so gbrain blocked it; tell the user what you wanted to run.'
    : (a.reason ?? a.code ?? 'policy_ask');
  return { stdout: JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: decision, permissionDecisionReason: reason } }) + '\n', exit: 0 };
}
