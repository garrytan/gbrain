/**
 * Monotone post-evaluatePolicy send narrowing for memory_moment.correction_mode = 'draft_only'.
 *
 * Strictly additive narrowing layer invoked ONLY after evaluatePolicy() in hook-serve.ts:
 * - Never widens a policy deny/budget-exhausted decision.
 * - Leaves PolicyRule and src/core/policy/narrowing.ts soundness untouched.
 * - Fails closed on room/privacy scope: on OpenClaw, requires positive host/sender owner
 *   verification (owner_brain_allowed === true && sender_is_owner === true) and rejects
 *   groups, channels, unverified DMs, subagents, or session-key-only claims.
 * - Fails closed (returns ask, side_effects: 'none') on correction mode/lookup/tenancy DB errors.
 * - Applies the owner's saved rules even when they are no longer live, until the owner releases them
 *   (saved-rules.ts). A reason never carries a fact id.
 */
import type { BrainEngine } from '../engine.ts';
import { POLICY_HOOK_MAX_INPUT_BYTES, type PolicyHookRequest } from '../context/policy-hook-ipc.ts';
import type { MappedCall } from './tool-map.ts';
import { getCorrectionModeStrict } from '../memory-moment/correction-mode.ts';
import {
  deriveShadowSessionContext,
  EXPLICIT_SEND_SIGNAL_TERMS,
  extractSalientStems,
  matchesScopedIdentifier,
  matchRuleRelevanceForShadow,
  SHADOW_STOPWORDS,
} from '../memory-moment/shadow-observer.ts';
import { classifyOpenClawSessionKeyClass, classifySessionOwnerScope, sessionScopePolicyFromPluginConfig } from '../context/session-scope.ts';
import { resolveOwnerDirectRules, type ActiveScopedRuleItem } from '../facts/scoped-correction-capture.ts';
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import { savedRulesFor } from './saved-rules.ts';

export const DRAFT_ONLY_DOCS_ANCHOR = 'docs/guides/standing-rules.md#draft-only-mode';

const SEND_RESTRICTING_DISPOSITIONS = new Set(['draft_only', 'ask', 'deny']);
const PRETOOL_MAX_ACTIVE_RULES = 200;
const PRETOOL_TOTAL_BUDGET_MS = 900;
const DEGRADED_DIAGNOSTICS = new Set([
  'scan_failed',
  'withdrawal_check_failed',
  'trust_enrichment_failed',
  'personal_tenancy_lookup_failed',
  'degraded_empty',
  'aborted',
  'invalid_now_timestamp',
]);
const CAP_EXCEEDED_DIAGNOSTICS = new Set([
  'scan_cap_exceeded',
  'active_rules_truncated',
]);
const CORE_GENERIC_SEND_TERMS = new Set([
  'always', 'never', 'only', 'draft', 'drafts', 'send', 'sending', 'sent', 'auto', 'autosend', 'automatically',
  'approve', 'approval', 'approved', 'confirm', 'confirmation', 'review', 'before',
  'without', 'hold', 'off', 'ask', 'asking', 'check', 'checking', 'wait', 'outbound', 'external', 'externally',
  'message', 'messages', 'email', 'emails', 'post', 'posts', 'reply', 'replies',
  'rule', 'policy', 'require', 'required', 'permission', 'deny', 'block', 'prepare', 'owner', 'first',
  'anything', 'anyone', 'someone', 'dont', 'please', 'make', 'sure', 'out',
]);
export const GENERIC_SEND_TERMS: ReadonlySet<string> = new Set([
  ...CORE_GENERIC_SEND_TERMS,
  'save', 'show', 'see', 'read', 'look', 'let', 'know', 'give', 'tell', 'write', 'compose', 'create', 'preview', 'version', 'copy', 'text',
  'explicit', 'explicitly', 'direct', 'directly', 'immediately', 'manual', 'manually', 'personally', 'silently', 'actually', 'really',
  'any', 'anybody', 'everyone', 'everybody', 'everything', 'nothing', 'nobody', 'people', 'them', 'they', 'myself', 'yourself',
  'ever', 'once', 'then', 'than', 'rather', 'until', 'unless', 'must', 'need', 'cannot', 'cant', 'wont', 'behalf', 'okay', 'consent', 'sign', 'signoff',
]);
/**
 * From one of these on, a claim says what the send waits for, not which send it is about ("... without Alice's sign-off"),
 * up to a word that names the send again ("... without approval when discussing Acme").
 */
const LEADING_SEND_CONDITION = /^\s*(?:without|unless|until)\b(?:(?!\b(?:when|whenever|if|for|to|about|regarding|concerning)\b)[^,])*/;
const SEND_CONDITION = /\b(?:without|unless|until)\b(?:(?!\b(?:when|whenever|if|for|to|about|regarding|concerning)\b).)*/gs;

export interface DraftOnlyNarrowHit {
  narrowed: true;
  decision: 'ask' | 'deny';
  code: 'policy_ask' | 'policy_denied';
  fact_id: number | null;
  disposition: string;
  source_citation: string | null;
  reason: string;
  side_effects: 'none';
  docs: string;
}

export interface DraftOnlyNarrowMiss {
  narrowed: false;
}

export type DraftOnlyNarrowResult = DraftOnlyNarrowHit | DraftOnlyNarrowMiss;

const MAX_SEND_CONTEXT_DEPTH = 12;
const MAX_SEND_CONTEXT_STRINGS = 1024;
const MAX_SEND_CONTEXT_CHARS = POLICY_HOOK_MAX_INPUT_BYTES;

interface SendContextScanState {
  out: string[];
  chars: number;
  clipped: boolean;
}

function pushScanSegment(state: SendContextScanState, segment: string): void {
  if (!segment) return;
  if (state.out.length >= MAX_SEND_CONTEXT_STRINGS) {
    state.clipped = true;
    return;
  }
  const remaining = MAX_SEND_CONTEXT_CHARS - state.chars;
  if (remaining <= 0) {
    state.clipped = true;
    return;
  }
  if (segment.length > remaining) {
    state.out.push(segment.slice(0, remaining));
    state.chars += remaining;
    state.clipped = true;
    return;
  }
  state.out.push(segment);
  state.chars += segment.length;
}

function collectStrings(value: unknown, state: SendContextScanState, depth = 0): void {
  if (value === null || value === undefined) return;
  if (depth > MAX_SEND_CONTEXT_DEPTH) {
    state.clipped = true;
    return;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) pushScanSegment(state, trimmed);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (state.clipped && (state.out.length >= MAX_SEND_CONTEXT_STRINGS || state.chars >= MAX_SEND_CONTEXT_CHARS)) break;
      collectStrings(item, state, depth + 1);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (state.clipped && (state.out.length >= MAX_SEND_CONTEXT_STRINGS || state.chars >= MAX_SEND_CONTEXT_CHARS)) break;
      if (typeof v === 'string' && v.trim()) {
        pushScanSegment(state, `${k} ${v.trim()}`);
      } else {
        collectStrings(v, state, depth + 1);
      }
    }
  }
}

function buildSendContextText(req: PolicyHookRequest, m: MappedCall): { text: string; clipped: boolean } {
  const parts: string[] = [req.tool, m.effect.verb];
  if (m.effect.merchant) parts.push(m.effect.merchant);
  const state: SendContextScanState = { out: parts, chars: 0, clipped: false };
  collectStrings(req.input, state);
  return { text: state.out.join(' '), clipped: state.clipped };
}

export function matchesSingleTargetSendRule(text: string, item: ActiveScopedRuleItem): boolean {
  if ((item.action_class !== 'send' && item.action_class !== '*') || item.entity_slug || item.project_id) return false;
  if (item.action_class === '*' && !hasExplicitSendSignalInClaim(item.claim)) return false;
  const claimStems = [...extractSalientStems(item.claim)];
  const textStems = extractSalientStems(text);
  return [GENERIC_SEND_TERMS, CORE_GENERIC_SEND_TERMS].some((generic) => {
    const specific = claimStems.filter((t) => !generic.has(t));
    return specific.length === 1 && textStems.has(specific[0]!);
  });
}

function stemSendToken(t: string): string {
  if (t.length > 5 && t.endsWith('ing')) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith('ed')) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}

function tokenIsGenericSend(t: string): boolean {
  const s = stemSendToken(t);
  return (
    GENERIC_SEND_TERMS.has(t) ||
    GENERIC_SEND_TERMS.has(s) ||
    GENERIC_SEND_TERMS.has(`${s}e`) ||
    SHADOW_STOPWORDS.has(t) ||
    SHADOW_STOPWORDS.has(s)
  );
}

function hasExplicitSendSignalInClaim(claim: string): boolean {
  const rawTokens = claim
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  return rawTokens.some((t) => {
    const s = stemSendToken(t);
    return EXPLICIT_SEND_SIGNAL_TERMS.has(t) || EXPLICIT_SEND_SIGNAL_TERMS.has(s) || EXPLICIT_SEND_SIGNAL_TERMS.has(`${s}e`);
  });
}

export function isBlanketSendRule(item: ActiveScopedRuleItem): boolean {
  if ((item.action_class !== 'send' && item.action_class !== '*') || item.entity_slug || item.project_id) return false;
  const tokens = (text: string) => text.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const claim = item.claim.toLowerCase().replace(/['\u2019]/g, '');
  if (tokens(claim).length === 0) return false;
  if (item.action_class === '*' && !hasExplicitSendSignalInClaim(item.claim)) return false;
  const about = claim.split(/[.;]\s/).map((clause) => clause.replace(LEADING_SEND_CONDITION, '').replace(SEND_CONDITION, '')).join(' ');
  const specificTokens = tokens(about).filter((t) => !tokenIsGenericSend(t));
  return specificTokens.length === 0;
}

const DIRECT_CHAT_TYPES = new Set(['private', 'direct', 'dm']);

export function resolveHookOwnerRoom(req: PolicyHookRequest): ReturnType<typeof deriveShadowSessionContext> | null {
  const sc = req.session_scope;
  if (sc?.owner_brain_allowed === false || sc?.sender_is_owner === false) return null;
  // OpenClaw runs multi-room gateways where default dmScope=main places non-owner DMs on
  // agent:main:main and subagents may spawn from groups. Evaluate raw factual host signals
  // through canonical classifySessionOwnerScope() + sessionScopePolicyFromPluginConfig()
  // rather than duplicating scope policy in the generated plugin template.
  if (req.harness === 'openclaw') {
    if (!sc) return null;
    if (sc.plugin_agent_excluded === true || sc.state_usable === false || sc.agent_conflict === true) return null;
    if (!sc.session_key || !sc.session_key.trim()) return null;

    const trigger = sc.trigger !== undefined ? sc.trigger.trim().toLowerCase() : undefined;
    if (trigger !== undefined && trigger !== 'user') return null;

    const prov = sc.input_provenance !== undefined ? sc.input_provenance.trim().toLowerCase() : undefined;
    if (prov !== undefined && prov !== 'external_user') return null;

    const chatType = sc.chat_type !== undefined ? sc.chat_type.trim().toLowerCase() : undefined;
    if (chatType !== undefined && !DIRECT_CHAT_TYPES.has(chatType)) return null;

    const audienceKind = sc.memory_audience !== undefined ? sc.memory_audience.trim().toLowerCase() : undefined;
    if (audienceKind !== undefined && audienceKind !== 'owner-private') return null;

    // Positive owner attestation (never session_key alone):
    // - Plugin factual envelope (state_usable === true): require verified owner sender when
    //   owner_sender_ids/require_owner_sender are configured; otherwise allow verified owner
    //   sender or host-attested owner-private memoryAudience on a user trigger.
    // - Direct serve IPC callers without state_usable: require explicit owner_brain_allowed && sender_is_owner.
    let positiveOwner = false;
    if (sc.state_usable === true) {
      if (sc.owner_sender_required === true) {
        positiveOwner = sc.owner_sender_verified === true;
      } else {
        positiveOwner =
          sc.owner_sender_verified === true ||
          (audienceKind === 'owner-private' && trigger === 'user');
      }
    } else if (sc.state_usable === undefined) {
      positiveOwner = sc.owner_brain_allowed === true && sc.sender_is_owner === true;
    }
    if (!positiveOwner) return null;

    const keyClass = classifyOpenClawSessionKeyClass(sc.session_key);
    if (keyClass !== 'main' && keyClass !== 'direct' && keyClass !== 'owner') return null;

    const policy = sessionScopePolicyFromPluginConfig({
      ...(sc.plugin_owner_agent_ids !== undefined ? { ownerAgentIds: sc.plugin_owner_agent_ids } : {}),
      ...(sc.plugin_owner_session_patterns !== undefined ? { ownerSessionPatterns: sc.plugin_owner_session_patterns } : {}),
      ...(sc.plugin_strict_owner_scope !== undefined ? { strictOwnerScope: sc.plugin_strict_owner_scope } : {}),
    });
    const scopeDecision = classifySessionOwnerScope({
      sessionKey: sc.session_key,
      ...(sc.agent_id ? { agentId: sc.agent_id } : {}),
      ...(audienceKind ? { memoryAudience: { kind: audienceKind } } : {}),
      ...(prov ? { inputProvenance: { kind: prov } } : {}),
      ...(chatType ? { channelContext: { chat: { type: chatType } } } : {}),
      ...(trigger ? { trigger } : {}),
      ...(sc.lineage_keys?.length ? { lineageKeys: sc.lineage_keys } : {}),
      senderIsOwner: true,
      policy,
    });
    if (!scopeDecision.ownerBrainAllowed) return null;
    return {
      room_type: 'owner_direct',
      remote: false,
      brain_audience: 'personal',
      ...(sc.room_key?.trim() ? { room_key: sc.room_key.trim() } : {}),
    };
  }
  if (sc) {
    if (sc.agent_conflict === true || sc.plugin_agent_excluded === true || sc.state_usable === false) return null;
    if (sc.trigger !== undefined && sc.trigger.trim().toLowerCase() !== 'user') return null;
    if (sc.memory_audience !== undefined && sc.memory_audience.trim().toLowerCase() !== 'owner-private') return null;
    if (sc.input_provenance !== undefined && sc.input_provenance.trim().toLowerCase() !== 'external_user') return null;
    if (sc.chat_type !== undefined && !DIRECT_CHAT_TYPES.has(sc.chat_type.trim().toLowerCase())) return null;
    if (sc.lineage_keys && sc.lineage_keys.length > 0) return null;
  }
  const sessionCtx = deriveShadowSessionContext({
    remote: false,
    sessionKey: sc?.session_key ?? undefined,
    ownerBrainAllowed: sc?.owner_brain_allowed,
    room_key: sc?.room_key ?? undefined,
  });
  return sessionCtx.room_type === 'owner_direct' ? sessionCtx : null;
}

function isSendApplicableRule(item: ActiveScopedRuleItem): boolean {
  return (item.action_class === '*' || item.action_class === 'send') && SEND_RESTRICTING_DISPOSITIONS.has(item.disposition);
}

function pickStrictestMatchingRule(
  items: readonly ActiveScopedRuleItem[],
  sendContext: string,
  explicitProjectId: boolean,
): ActiveScopedRuleItem | null {
  const matched: ActiveScopedRuleItem[] = [];
  for (const item of items) {
    if (!isSendApplicableRule(item)) continue;
    if (item.entity_slug && !matchesScopedIdentifier(sendContext, item.entity_slug)) continue;
    if (item.project_id && !explicitProjectId && !matchesScopedIdentifier(sendContext, item.project_id)) continue;
    const hasVerifiedScope = Boolean(item.entity_slug) || Boolean(item.project_id);
    if (
      isBlanketSendRule(item) ||
      (hasVerifiedScope && (item.action_class === 'send' || (item.action_class === '*' && hasExplicitSendSignalInClaim(item.claim)))) ||
      matchesSingleTargetSendRule(sendContext, item) ||
      matchRuleRelevanceForShadow(sendContext, item)
    ) {
      matched.push(item);
    }
  }
  if (matched.length === 0) return null;
  matched.sort((a, b) => dispositionRank(b.disposition) - dispositionRank(a.disposition) || b.fact_id - a.fact_id);
  return matched[0]!;
}

function dispositionRank(d: string): number {
  return d === 'deny' ? 3 : d === 'draft_only' || d === 'ask' ? 2 : 1;
}


/**
 * Evaluate owner-direct scoped corrections strictly after evaluatePolicy() for send calls.
 * Monotone: caller invokes this only when evaluatePolicy() did not already deny/exhaust budget.
 */
export async function evaluateDraftOnlySendNarrow(
  engine: BrainEngine,
  sourceId: string,
  req: PolicyHookRequest,
  m: MappedCall,
  opts?: { totalBudgetMs?: number; now?: Date },
): Promise<DraftOnlyNarrowResult> {
  if (m.effect.verb !== 'send') return { narrowed: false };

  // Room-gated privacy boundary first: never query, evaluate, or cite owner-private rules in shared/non-owner rooms.
  const ownerRoom = resolveHookOwnerRoom(req);
  if (!ownerRoom) return { narrowed: false };

  const startedAt = Date.now();
  const totalBudgetMs =
    typeof opts?.totalBudgetMs === 'number' && Number.isFinite(opts.totalBudgetMs) && opts.totalBudgetMs > 0
      ? Math.floor(opts.totalBudgetMs)
      : PRETOOL_TOTAL_BUDGET_MS;
  const ac = new AbortController();
  let resolveTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const modeRead = await getCorrectionModeStrict(engine, { timeoutMs: Math.min(350, totalBudgetMs) });
    if (!modeRead.ok) {
      // Fail-closed when correction_mode config read fails or holds an invalid value: never silently allow a send.
      const reason = modeRead.reason === 'config_invalid'
        ? 'invalid memory_moment.correction_mode value; run gbrain config set memory_moment.correction_mode off|shadow|draft_only'
        : 'correction_mode config lookup failed; refusing silent send';
      return {
        narrowed: true,
        decision: 'ask',
        code: 'policy_ask',
        fact_id: null,
        disposition: 'degraded_fail_closed',
        source_citation: null,
        reason,
        side_effects: 'none',
        docs: DRAFT_ONLY_DOCS_ANCHOR,
      };
    }
    if (modeRead.mode !== 'draft_only') return { narrowed: false };

    const remainingMs = Math.max(10, totalBudgetMs - Math.max(0, Date.now() - startedAt));
    const resolvePromise = Promise.all([savedRulesFor(engine, { room: req.session_scope?.room_key ?? ownerRoom.room_key, project: req.session_scope?.project_id, now: opts?.now ?? new Date() }), resolveOwnerDirectRules(engine, {
      source_id: sourceId,
      session: ownerRoom,
      action_class: 'send',
      max_rules: PRETOOL_MAX_ACTIVE_RULES,
      include_unfiltered_entity_and_project: true,
      skip_tenancy_when_no_rules: true,
      signal: ac.signal,
      ...(opts?.now ? { now: opts.now } : {}),
      ...(req.session_scope?.room_key ? { room_key: req.session_scope.room_key } : {}),
      ...(req.session_scope?.project_id ? { project_id: req.session_scope.project_id } : {}),
    })]);
    const raced = await Promise.race([
      resolvePromise.then((res) => ({ timedOut: false as const, res })),
      new Promise<{ timedOut: true }>((resolve) => {
        resolveTimer = setTimeout(() => {
          ac.abort();
          resolve({ timedOut: true });
        }, remainingMs);
        resolveTimer.unref?.();
      }),
    ]);
    if (raced.timedOut) {
      // silent-read-ok: suppress unhandled rejection if an in-flight DB query settles after deadline
      resolvePromise.catch(() => undefined);
      return {
        narrowed: true,
        decision: 'ask',
        code: 'policy_ask',
        fact_id: null,
        disposition: 'degraded_fail_closed',
        source_citation: null,
        reason: 'owner scoped correction lookup timed out in draft_only mode; refusing silent send',
        side_effects: 'none',
        docs: DRAFT_ONLY_DOCS_ANCHOR,
      };
    }
    const [saved, resolved] = raced.res;

    const sendContext = buildSendContextText(req, m);
    const explicitProject = Boolean(req.session_scope?.project_id?.trim());
    const liveItems = resolved.wire.outcome === 'items' ? resolved.wire.items : [];
    const kept = pickStrictestMatchingRule(saved, sendContext.text, explicitProject);
    const liveHit = pickStrictestMatchingRule(liveItems, sendContext.text, explicitProject);
    const clipped = req.truncated === true || sendContext.clipped;
    const keptAsk = !kept && clipped && saved.some(isSendApplicableRule);
    const capExceeded = resolved.internal_diagnostic !== null && CAP_EXCEEDED_DIAGNOSTICS.has(resolved.internal_diagnostic);
    // The unread part of the input, or a rule past the cap, can match a deny rule, so this call gets no one-time approval.
    if (clipped && kept?.disposition !== 'deny' && liveHit?.disposition !== 'deny' && (capExceeded || [...saved, ...liveItems].some(r => isSendApplicableRule(r) && r.disposition === 'deny'))) {
      return {
        narrowed: true,
        decision: 'ask',
        code: 'policy_ask',
        fact_id: null,
        disposition: 'truncated_input_fail_closed',
        source_citation: null,
        reason: 'send tool input was truncated while active owner deny send corrections exist; refusing silent send',
        side_effects: 'none',
        docs: DRAFT_ONLY_DOCS_ANCHOR,
      };
    }
    if ((kept && dispositionRank(kept.disposition) > dispositionRank(liveHit?.disposition ?? '')) || (keptAsk && !liveHit)) {
      const deny = kept?.disposition === 'deny';
      return {
        narrowed: true,
        decision: deny ? 'deny' : 'ask',
        code: deny ? 'policy_denied' : 'policy_ask',
        fact_id: null,
        disposition: kept?.disposition ?? 'truncated_input_fail_closed',
        source_citation: null,
        reason: 'a rule the owner saved applies to this send; only the owner can release it, with gbrain policy release in their own terminal',
        side_effects: 'none',
        docs: DRAFT_ONLY_DOCS_ANCHOR,
      };
    }
    if (resolved.wire.outcome === 'items' && resolved.wire.items.length > 0) {
      const hit = liveHit;
      if (hit) {
        const isDeny = hit.disposition === 'deny';
        if (
          !isDeny &&
          resolved.internal_diagnostic !== null &&
          CAP_EXCEEDED_DIAGNOSTICS.has(resolved.internal_diagnostic)
        ) {
          return {
            narrowed: true,
            decision: 'ask',
            code: 'policy_ask',
            fact_id: null,
            disposition: 'cap_exceeded_fail_closed',
            source_citation: null,
            reason: `owner scoped correction rule cap exceeded (${resolved.internal_diagnostic}); approve this send once or retire unused rules`,
            side_effects: 'none',
            docs: DRAFT_ONLY_DOCS_ANCHOR,
          };
        }
        const decision = isDeny ? ('deny' as const) : ('ask' as const);
        const code = isDeny ? ('policy_denied' as const) : ('policy_ask' as const);
        const citation = hit.provenance_display.replace(/ · fact #\d+(?= · )/, '');
        const reason = isDeny
          ? `owner scoped correction denies send (disposition=${hit.disposition}; source: ${citation})`
          : `owner scoped correction requires draft/approval before sending (disposition=${hit.disposition}; source: ${citation})`;

        return {
          narrowed: true,
          decision,
          code,
          fact_id: hit.fact_id,
          disposition: hit.disposition,
          source_citation: citation,
          reason,
          side_effects: 'none',
          docs: DRAFT_ONLY_DOCS_ANCHOR,
        };
      }
      if (clipped && resolved.wire.items.some(isSendApplicableRule)) {
        return {
          narrowed: true,
          decision: 'ask',
          code: 'policy_ask',
          fact_id: null,
          disposition: 'truncated_input_fail_closed',
          source_citation: null,
          reason: 'send tool input was truncated while active owner send corrections exist; refusing silent send',
          side_effects: 'none',
          docs: DRAFT_ONLY_DOCS_ANCHOR,
        };
      }
    }

    if (resolved.internal_diagnostic !== null && CAP_EXCEEDED_DIAGNOSTICS.has(resolved.internal_diagnostic)) {
      return {
        narrowed: true,
        decision: 'ask',
        code: 'policy_ask',
        fact_id: null,
        disposition: 'cap_exceeded_fail_closed',
        source_citation: null,
        reason: `owner scoped correction rule cap exceeded (${resolved.internal_diagnostic}); approve this send once or retire unused rules`,
        side_effects: 'none',
        docs: DRAFT_ONLY_DOCS_ANCHOR,
      };
    }

    if (resolved.internal_diagnostic !== null && DEGRADED_DIAGNOSTICS.has(resolved.internal_diagnostic)) {
      return {
        narrowed: true,
        decision: 'ask',
        code: 'policy_ask',
        fact_id: null,
        disposition: 'degraded_fail_closed',
        source_citation: null,
        reason: `owner scoped correction check degraded (${resolved.internal_diagnostic}); refusing silent send`,
        side_effects: 'none',
        docs: DRAFT_ONLY_DOCS_ANCHOR,
      };
    }

    return { narrowed: false };
  } catch (err) {
    const capRefusal = isEngineCapabilityRefusal(err);
    return {
      narrowed: true,
      decision: 'ask',
      code: 'policy_ask',
      fact_id: null,
      disposition: 'degraded_fail_closed',
      source_citation: null,
      reason: capRefusal
        ? 'owner scoped correction check unavailable on this engine (engine_capability_missing); refusing silent send'
        : 'owner scoped correction check failed in draft_only mode; refusing silent send',
      side_effects: 'none',
      docs: DRAFT_ONLY_DOCS_ANCHOR,
    };
  } finally {
    if (resolveTimer) clearTimeout(resolveTimer);
  }
}
