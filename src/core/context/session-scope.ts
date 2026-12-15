/**
 * Fail-closed session/room scope privacy gate for the OpenClaw context engine.
 *
 * Aligns with gbrain-skill-resolver structural session-key taxonomy so shared
 * groups, channels, relays, webhooks, unverified third-party DMs, non-owner
 * agents, unrecognized session keys, and subagents spawned from non-owner rooms
 * never receive owner-scoped brain memory (reflex pointers, core memory,
 * learned/at-risk notices, checkpoint manifests, live calendar/tasks, backup
 * notices, or owner-corpus compaction spooling). Per-session Context Folding
 * and unfold(id) remain active on every session because their storage is
 * strictly isolated per hashed session directory.
 */

export type OpenClawSessionClass =
  | 'owner'
  | 'main'
  | 'direct'
  | 'group'
  | 'channel'
  | 'relay'
  | 'webhook'
  | 'cron'
  | 'subagent'
  | 'conversation'
  | 'unknown';

export const DEFAULT_OWNER_AGENT_IDS: readonly string[] = ['main'];

export interface SessionScopePolicy {
  /** Allowlist of owner agent IDs (lowercased). Defaults to ['main']. */
  ownerAgentIds?: readonly string[];
  /** Agents completely opted out of GBrain context/memory (overrides allowlists). */
  excludedAgentIds?: readonly string[];
  /** Optional allowlist of owner sessionKey glob patterns (* wildcard). */
  ownerSessionPatterns?: readonly string[];
  /**
   * When true, also denies legacy calls that omit sessionKey completely and
   * subagent calls that lack verified owner parent lineage. Non-empty
   * unrecognized session keys and non-owner agents fail closed by default
   * regardless of this flag.
   */
  strictOwnerScope?: boolean;
}

export interface SessionScopeInput {
  sessionKey?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
  agentConflict?: boolean;
  parentSessionKey?: string | null;
  spawnedBy?: string | null;
  requesterSessionKey?: string | null;
  lineageKeys?: readonly string[] | null;
  memoryAudience?: { kind?: unknown } | null;
  inputProvenance?: { kind?: unknown } | null;
  channelContext?: { chat?: { type?: unknown } | null } | null;
  senderIsOwner?: boolean | null;
  trigger?: string | null;
  policy?: SessionScopePolicy;
}

export interface SessionScopeDecision {
  ownerBrainAllowed: boolean;
  sessionClass: OpenClawSessionClass;
  agentId: string | null;
  reason: string;
}

export interface PluginSessionScopeConfigInput {
  ownerAgentIds?: unknown;
  excludedAgentIds?: unknown;
  ownerSessionPatterns?: unknown;
  strictOwnerScope?: unknown;
}

const SHARED_GROUP_SEGMENTS = new Set([
  'group',
  'supergroup',
  'room',
  'space',
  'guild',
  'public',
  'shared',
  'guest',
  'external',
  'visitor',
  'broadcast',
  'community',
  'forum',
]);

const SHARED_CHAT_TYPES = new Set(['group', 'supergroup', 'channel', 'room', 'space', 'public']);

const MAX_PATTERN_LEN = 256;
const MAX_LINEAGE_DEPTH = 4;

function normalizeStringList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * Extract all runtime/hook scope signals uniformly across assemble(), compact(),
 * before_prompt_build, and before_model_request.
 */
const PARENT_LINEAGE_FIELDS = ['parentSessionKey', 'spawnedBy', 'requesterSessionKey', 'parentSession'] as const;

function readAllDistinctStrings(
  sources: Array<Record<string, unknown> | null | undefined>,
  keys: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const v = src[k];
      if (typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      const norm = trimmed.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      out.push(trimmed);
    }
  }
  return out;
}

export function readScopeContextFromRecords(
  ...sources: Array<Record<string, unknown> | null | undefined>
): Omit<SessionScopeInput, 'sessionKey' | 'sessionId' | 'policy'> {
  const lineageList = readAllDistinctStrings(sources, PARENT_LINEAGE_FIELDS);
  const distinctAgentIds = readAllDistinctStrings(sources, ['agentId']);

  // Evaluate denials across EVERY supplied record so a permissive runtime
  // field can never mask a call-level denial (fail-closed precedence).
  let senderIsOwner: boolean | undefined;
  let memoryAudience: { kind?: unknown } | undefined;
  let inputProvenance: { kind?: unknown } | undefined;
  let channelContext: { chat?: { type?: unknown } | null } | undefined;
  let trigger: string | undefined;

  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    if (typeof src.senderIsOwner === 'boolean') {
      if (src.senderIsOwner === false) senderIsOwner = false;
      else if (senderIsOwner === undefined) senderIsOwner = true;
    }
    const aud = src.memoryAudience;
    if (aud && typeof aud === 'object' && !Array.isArray(aud)) {
      const kind = typeof (aud as { kind?: unknown }).kind === 'string'
        ? ((aud as { kind: string }).kind).trim().toLowerCase()
        : '';
      if (kind && kind !== 'owner-private') {
        memoryAudience = aud as { kind?: unknown };
      } else if (!memoryAudience) {
        memoryAudience = aud as { kind?: unknown };
      }
    }
    const prov = src.inputProvenance;
    if (prov && typeof prov === 'object' && !Array.isArray(prov)) {
      const kind = typeof (prov as { kind?: unknown }).kind === 'string'
        ? ((prov as { kind: string }).kind).trim().toLowerCase()
        : '';
      if (kind === 'inter_session') {
        inputProvenance = prov as { kind?: unknown };
      } else if (!inputProvenance) {
        inputProvenance = prov as { kind?: unknown };
      }
    }
    const cc = src.channelContext;
    if (cc && typeof cc === 'object' && !Array.isArray(cc)) {
      const chatObj = (cc as { chat?: { type?: unknown } | null }).chat;
      const chatType = chatObj && typeof chatObj === 'object' && typeof chatObj.type === 'string'
        ? chatObj.type.trim().toLowerCase()
        : '';
      const existingChatType = channelContext?.chat && typeof channelContext.chat === 'object' && typeof channelContext.chat.type === 'string'
        ? channelContext.chat.type.trim().toLowerCase()
        : '';
      if (chatType && SHARED_CHAT_TYPES.has(chatType)) {
        channelContext = cc as { chat?: { type?: unknown } | null };
      } else if (!existingChatType || !SHARED_CHAT_TYPES.has(existingChatType)) {
        if (chatObj && typeof chatObj === 'object') {
          channelContext = cc as { chat?: { type?: unknown } | null };
        } else if (!channelContext) {
          channelContext = cc as { chat?: { type?: unknown } | null };
        }
      }
    }
    if (typeof src.trigger === 'string' && src.trigger.trim()) {
      const t = src.trigger.trim().toLowerCase();
      if (t === 'event') trigger = src.trigger.trim();
      else if (trigger === undefined) trigger = src.trigger.trim();
    }
  }

  return {
    agentId: distinctAgentIds[0],
    ...(distinctAgentIds.length > 1 ? { agentConflict: true } : {}),
    lineageKeys: lineageList.length > 0 ? lineageList : undefined,
    memoryAudience,
    inputProvenance,
    channelContext,
    senderIsOwner,
    trigger,
  };
}

/** Extract sanitized SessionScopePolicy from OpenClaw pluginConfig. */
export function sessionScopePolicyFromPluginConfig(input?: PluginSessionScopeConfigInput | null): SessionScopePolicy {
  if (!input || typeof input !== 'object') return {};
  const hasOwnerAgentIds = Array.isArray(input.ownerAgentIds);
  const ownerAgentIds = normalizeStringList(input.ownerAgentIds).map((id) => id.toLowerCase());
  const excludedAgentIds = normalizeStringList(input.excludedAgentIds).map((id) => id.toLowerCase());
  const ownerSessionPatterns = normalizeStringList(input.ownerSessionPatterns).map((p) => p.slice(0, MAX_PATTERN_LEN));
  const strictOwnerScope = input.strictOwnerScope === true;
  return {
    ...(hasOwnerAgentIds ? { ownerAgentIds } : {}),
    ...(excludedAgentIds.length > 0 ? { excludedAgentIds } : {}),
    ...(ownerSessionPatterns.length > 0 ? { ownerSessionPatterns } : {}),
    ...(strictOwnerScope ? { strictOwnerScope: true } : {}),
  };
}

function splitSessionKeyParts(sessionKey?: string | null): string[] {
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) return [];
  return sessionKey.trim().toLowerCase().split(':').map((s) => s.trim());
}

function extractAgentIdFromSessionKey(sessionKey?: string | null): string | null {
  const parts = splitSessionKeyParts(sessionKey);
  if (parts[0] === 'agent' && parts.length >= 2 && parts[1]) {
    return parts[1];
  }
  return null;
}

/** Parse lowercased agentId from explicit value or OpenClaw agent:<id>:... sessionKey. */
export function parseOpenClawAgentId(sessionKey?: string | null, explicitAgentId?: string | null): string | null {
  if (typeof explicitAgentId === 'string' && explicitAgentId.trim()) {
    return explicitAgentId.trim().toLowerCase();
  }
  return extractAgentIdFromSessionKey(sessionKey);
}

/**
 * Structural OpenClaw session-key classifier aligned with
 * openclaw-skill-plugin-code.ts keyClassOf() and agent-noise-scrubber.ts.
 *
 * Hard-deny channel/room segments (webhook, relay, group, channel, direct/dm,
 * thread) are checked BEFORE privileged owner shapes, and cron/subagent match
 * ONLY at canonical agent:<id>:(cron|subagent):<slug> positions so a DM peer
 * named "subagent" or a bare "subagent:..." key cannot elevate privileges.
 */
export function classifyOpenClawSessionKeyClass(sessionKey?: string | null): OpenClawSessionClass {
  const parts = splitSessionKeyParts(sessionKey);
  if (parts.length === 0) return 'unknown';
  if (parts[0] === 'hook' || parts[0] === 'webhook') return 'webhook';
  const hasAgentPrefix = parts[0] === 'agent' && parts.length >= 3 && Boolean(parts[1]);
  const rest = parts[0] === 'agent' ? parts.slice(2) : parts;
  if (rest.length === 0 || !rest[0]) return 'unknown';
  if (rest[0] === 'hook' || rest[0] === 'webhook' || rest.includes('hook') || rest.includes('webhook')) {
    return 'webhook';
  }
  if (rest[0] === 'relay' || rest[0].startsWith('relay-') || rest.includes('relay')) {
    return 'relay';
  }
  if (
    rest.some(
      (seg) =>
        SHARED_GROUP_SEGMENTS.has(seg) ||
        seg.startsWith('group-') ||
        seg.startsWith('supergroup-') ||
        seg.startsWith('room-'),
    )
  ) {
    return 'group';
  }
  if (rest.includes('channel') || rest[0].startsWith('channel-')) {
    return 'channel';
  }
  if (rest.includes('direct') || rest.includes('dm')) return 'direct';
  if (rest.includes('thread')) return 'conversation';
  if (hasAgentPrefix && rest[0] === 'cron' && rest.length >= 2 && rest[1]) return 'cron';
  if (hasAgentPrefix && rest[0] === 'subagent' && rest.length >= 2 && rest[1]) return 'subagent';
  if (rest.length === 1 && rest[0] === 'main' && (parts[0] !== 'agent' || hasAgentPrefix)) return 'main';
  return 'unknown';
}

/** Iterative case-insensitive *-wildcard glob matcher (linear/bounded, ReDoS-free). */
export function matchSessionGlob(pattern: string, value: string): boolean {
  const p = pattern.trim().toLowerCase();
  const v = value.trim().toLowerCase();
  if (!p || !v) return false;
  let pi = 0;
  let vi = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (vi < v.length) {
    if (pi < p.length && p[pi] === v[vi]) {
      pi += 1;
      vi += 1;
    } else if (pi < p.length && p[pi] === '*') {
      starIdx = pi;
      matchIdx = vi;
      pi += 1;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx += 1;
      vi = matchIdx;
    } else {
      return false;
    }
  }
  while (pi < p.length && p[pi] === '*') pi += 1;
  return pi === p.length;
}

function isWildcardPattern(pattern: string): boolean {
  return pattern.includes('*');
}

function patternExplicitlyScopesCron(pattern: string): boolean {
  if (!isWildcardPattern(pattern)) return true;
  const parts = splitSessionKeyParts(pattern);
  return (
    parts[0] === 'agent' &&
    Boolean(parts[1]) &&
    !parts[1]!.includes('*') &&
    parts[2] === 'cron' &&
    parts.length >= 4 &&
    Boolean(parts[3])
  );
}

function isPresentNonString(value: unknown): boolean {
  return value !== undefined && value !== null && typeof value !== 'string';
}

function classifyInternal(input: SessionScopeInput, depth: number): SessionScopeDecision {
  const hasNonStringSessionKey = isPresentNonString(input.sessionKey);
  const rawKey = typeof input.sessionKey === 'string' ? input.sessionKey.trim() : '';
  const explicitAgentId = typeof input.agentId === 'string' && input.agentId.trim() ? input.agentId.trim().toLowerCase() : null;
  const keyAgentId = extractAgentIdFromSessionKey(rawKey);
  const keyClass = classifyOpenClawSessionKeyClass(rawKey);
  const policy = input.policy;
  if (input.agentConflict || (explicitAgentId && keyAgentId && explicitAgentId !== keyAgentId)) {
    return {
      ownerBrainAllowed: false,
      sessionClass: keyClass,
      agentId: explicitAgentId ?? keyAgentId,
      reason: 'agent_identity_conflict',
    };
  }
  const agentId = explicitAgentId ?? keyAgentId;
  const excludedAgents = normalizeStringList(policy?.excludedAgentIds).map((id) => id.toLowerCase());
  const effectiveCheckAgent = agentId ?? (keyClass === 'main' ? 'main' : null);
  if (effectiveCheckAgent && excludedAgents.includes(effectiveCheckAgent)) {
    return { ownerBrainAllowed: false, sessionClass: keyClass, agentId: effectiveCheckAgent, reason: 'agent_excluded' };
  }

  const provenanceKind =
    input.inputProvenance && typeof input.inputProvenance === 'object' && typeof input.inputProvenance.kind === 'string'
      ? input.inputProvenance.kind.trim().toLowerCase()
      : '';
  if (provenanceKind === 'inter_session') {
    return { ownerBrainAllowed: false, sessionClass: 'relay', agentId, reason: 'provenance_inter_session' };
  }

  const chatType =
    input.channelContext &&
    typeof input.channelContext === 'object' &&
    input.channelContext.chat &&
    typeof input.channelContext.chat === 'object' &&
    typeof input.channelContext.chat.type === 'string'
      ? input.channelContext.chat.type.trim().toLowerCase()
      : '';
  if (chatType && SHARED_CHAT_TYPES.has(chatType)) {
    return {
      ownerBrainAllowed: false,
      sessionClass: chatType === 'channel' ? 'channel' : 'group',
      agentId,
      reason: 'chat_type_shared',
    };
  }

  if (input.senderIsOwner === false) {
    return {
      ownerBrainAllowed: false,
      sessionClass: keyClass === 'unknown' ? 'conversation' : keyClass,
      agentId,
      reason: 'sender_not_owner',
    };
  }

  const trigger = typeof input.trigger === 'string' ? input.trigger.trim().toLowerCase() : '';
  if (trigger === 'event') {
    return { ownerBrainAllowed: false, sessionClass: 'webhook', agentId, reason: 'trigger_webhook' };
  }

  const audienceKind =
    input.memoryAudience && typeof input.memoryAudience === 'object' && typeof input.memoryAudience.kind === 'string'
      ? input.memoryAudience.kind.trim().toLowerCase()
      : '';
  if (audienceKind && audienceKind !== 'owner-private') {
    const cls: OpenClawSessionClass =
      keyClass === 'group' || keyClass === 'channel' || keyClass === 'direct' || keyClass === 'relay'
        ? keyClass
        : 'conversation';
    return {
      ownerBrainAllowed: false,
      sessionClass: cls,
      agentId,
      reason: audienceKind === 'conversation' ? 'audience_conversation' : 'audience_non_owner',
    };
  }

  if (keyClass === 'group' || keyClass === 'channel' || keyClass === 'relay' || keyClass === 'webhook') {
    return { ownerBrainAllowed: false, sessionClass: keyClass, agentId, reason: 'session_key_' + keyClass };
  }

  // Collect EVERY distinct parent/requester lineage key so a non-owner origin
  // cannot hide behind an intermediate owner parent, and deny nested subagents
  // whose only known parent is another subagent (grandparent origin unverified).
  const lineageSeen = new Set<string>();
  const lineageList: string[] = [];
  const rawLineageCandidates = [
    ...(Array.isArray(input.lineageKeys) ? input.lineageKeys : []),
    input.parentSessionKey,
    input.spawnedBy,
    input.requesterSessionKey,
  ];
  for (const cand of rawLineageCandidates) {
    if (typeof cand !== 'string') continue;
    const trimmed = cand.trim();
    if (!trimmed) continue;
    const norm = trimmed.toLowerCase();
    if (norm === rawKey.toLowerCase() || lineageSeen.has(norm)) continue;
    lineageSeen.add(norm);
    lineageList.push(trimmed);
  }
  const hasLineage = lineageList.length > 0;
  let hasVerifiedNonSubagentAncestor = false;
  if (hasLineage && depth < MAX_LINEAGE_DEPTH) {
    for (const ancKey of lineageList) {
      const ancDecision = classifyInternal({ sessionKey: ancKey, policy }, depth + 1);
      if (!ancDecision.ownerBrainAllowed) {
        if (
          ancDecision.sessionClass === 'subagent' &&
          ancDecision.reason === 'strict_subagent_missing_lineage'
        ) {
          continue;
        }
        return {
          ownerBrainAllowed: false,
          sessionClass: keyClass === 'unknown' ? ancDecision.sessionClass : keyClass,
          agentId,
          reason: 'non_owner_spawn_lineage',
        };
      }
      if (ancDecision.sessionClass !== 'subagent') {
        hasVerifiedNonSubagentAncestor = true;
      }
    }
    if (!hasVerifiedNonSubagentAncestor) {
      return {
        ownerBrainAllowed: false,
        sessionClass: keyClass === 'unknown' ? 'subagent' : keyClass,
        agentId,
        reason: 'nested_subagent_unverified_origin',
      };
    }
  }

  const explicitOwnerAgents = policy?.ownerAgentIds !== undefined;
  const allowedAgents = explicitOwnerAgents
    ? normalizeStringList(policy.ownerAgentIds).map((id) => id.toLowerCase())
    : [...DEFAULT_OWNER_AGENT_IDS];

  const effectiveAgentId = agentId ?? (keyClass === 'main' ? 'main' : null);
  if (effectiveAgentId) {
    if (!allowedAgents.includes(effectiveAgentId)) {
      return { ownerBrainAllowed: false, sessionClass: keyClass, agentId: effectiveAgentId, reason: 'agent_not_in_owner_list' };
    }
  } else if (explicitOwnerAgents) {
    return { ownerBrainAllowed: false, sessionClass: keyClass, agentId: null, reason: 'agent_not_in_owner_list' };
  }

  const ownerPatterns = normalizeStringList(policy?.ownerSessionPatterns);
  const matchedOwnerPattern =
    ownerPatterns.length > 0 && rawKey.length > 0 && ownerPatterns.some((p) => matchSessionGlob(p, rawKey));
  const matchedExactOwnerPattern =
    ownerPatterns.length > 0 &&
    rawKey.length > 0 &&
    ownerPatterns.some((p) => !isWildcardPattern(p) && matchSessionGlob(p, rawKey));
  const matchedCronOwnerPattern =
    ownerPatterns.length > 0 &&
    rawKey.length > 0 &&
    ownerPatterns.some((p) => patternExplicitlyScopesCron(p) && matchSessionGlob(p, rawKey));
  if (ownerPatterns.length > 0 && !matchedOwnerPattern) {
    return { ownerBrainAllowed: false, sessionClass: keyClass, agentId: effectiveAgentId, reason: 'session_not_in_owner_patterns' };
  }

  if (hasNonStringSessionKey) {
    return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'session_key_unverified' };
  }

  if (audienceKind === 'owner-private') {
    return { ownerBrainAllowed: true, sessionClass: 'owner', agentId: effectiveAgentId, reason: 'audience_owner_private' };
  }

  // Host-attested sender/audience verification (never satisfied by a pattern
  // match on a shared key like agent:main:main under dmScope: main).
  const hasHostOwnerAttestation = input.senderIsOwner === true;
  const hasExplicitOwnerAttestation = hasHostOwnerAttestation || matchedOwnerPattern;
  // Strict per-session attestation excludes wildcard globs so patterns like
  // "agent:main:subagent:*" or "agent:main:*" cannot bypass strictOwnerScope.
  const hasPerSessionOwnerAttestation = hasHostOwnerAttestation || matchedExactOwnerPattern;
  const hasSessionAttestation = policy?.strictOwnerScope
    ? hasPerSessionOwnerAttestation
    : hasExplicitOwnerAttestation;
  const hasChannelChatContext = Boolean(
    input.channelContext &&
    typeof input.channelContext === 'object' &&
    input.channelContext.chat &&
    typeof input.channelContext.chat === 'object',
  );

  if (keyClass === 'direct') {
    if (hasSessionAttestation) {
      return { ownerBrainAllowed: true, sessionClass: 'direct', agentId: effectiveAgentId, reason: 'direct_verified_owner' };
    }
    return { ownerBrainAllowed: false, sessionClass: 'direct', agentId: effectiveAgentId, reason: 'direct_unverified_owner' };
  }

  if (keyClass === 'conversation') {
    if (hasSessionAttestation) {
      return { ownerBrainAllowed: true, sessionClass: 'conversation', agentId: effectiveAgentId, reason: 'conversation_verified_owner' };
    }
    return { ownerBrainAllowed: false, sessionClass: 'conversation', agentId: effectiveAgentId, reason: 'session_key_conversation' };
  }

  // Any channel-backed chat turn arriving on main, local named sessions, cron,
  // or legacy keyless routes requires host sender/audience attestation (a glob
  // pattern on agent:main:main never authenticates an external DM peer).
  if (hasChannelChatContext && !hasHostOwnerAttestation) {
    return { ownerBrainAllowed: false, sessionClass: 'direct', agentId: effectiveAgentId, reason: 'unverified_dm_on_main' };
  }

  if (keyClass === 'main') {
    return { ownerBrainAllowed: true, sessionClass: 'main', agentId: effectiveAgentId, reason: 'session_key_main' };
  }

  if (keyClass === 'subagent') {
    if (policy?.strictOwnerScope && !hasVerifiedNonSubagentAncestor && !hasPerSessionOwnerAttestation) {
      return { ownerBrainAllowed: false, sessionClass: 'subagent', agentId: effectiveAgentId, reason: 'strict_subagent_missing_lineage' };
    }
    return { ownerBrainAllowed: true, sessionClass: 'subagent', agentId: effectiveAgentId, reason: 'session_key_subagent' };
  }

  if (keyClass === 'cron') {
    if (policy?.strictOwnerScope && !hasHostOwnerAttestation && !matchedCronOwnerPattern) {
      return { ownerBrainAllowed: false, sessionClass: 'cron', agentId: effectiveAgentId, reason: 'strict_owner_scope' };
    }
    return { ownerBrainAllowed: true, sessionClass: 'cron', agentId: effectiveAgentId, reason: 'session_key_cron' };
  }

  if (!rawKey) {
    if (policy?.strictOwnerScope) {
      return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'strict_owner_scope_no_key' };
    }
    return { ownerBrainAllowed: true, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'legacy_unscoped_session' };
  }

  // 3-segment local owner-agent named sessions (e.g. agent:main:one) contain no
  // channel/group/relay/dm/webhook segment and belong to an allowed owner agent;
  // denied under strictOwnerScope: true unless explicitly attested.
  const parts = splitSessionKeyParts(rawKey);
  const isOwnerLocalNamedSession =
    parts[0] === 'agent' && parts.length === 3 && Boolean(parts[1]) && Boolean(parts[2]);
  if (isOwnerLocalNamedSession) {
    if (policy?.strictOwnerScope && !hasPerSessionOwnerAttestation) {
      return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'strict_owner_scope' };
    }
    return { ownerBrainAllowed: true, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'local_owner_agent_session' };
  }

  if (hasSessionAttestation) {
    return { ownerBrainAllowed: true, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'attested_owner_session' };
  }

  return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId: effectiveAgentId, reason: 'session_key_unverified' };
}

/**
 * Fail-closed owner-scope gate.
 *
 * Shared groups, channels, relays, webhooks, non-owner senders, conversation
 * audiences, non-owner agents, subagents spawned from non-owner sessions,
 * unverified DMs, and unrecognized non-empty session keys are excluded from
 * owner brain memory and owner-corpus compaction spooling by default.
 */
export function classifySessionOwnerScope(input: SessionScopeInput): SessionScopeDecision {
  return classifyInternal(input, 0);
}

/**
 * Authorize compaction across BOTH top-level params AND sessionTarget (the
 * transcript actually banked), plus factory-bound default identity.
 */
export function classifyCompactOwnerScope(opts: {
  topSessionKey?: string | null;
  targetSessionKey?: string | null;
  sessionId?: string | null;
  defaultAgentId?: string | null;
  defaultSessionKey?: string | null;
  records: Array<Record<string, unknown> | null | undefined>;
  policy?: SessionScopePolicy;
}): SessionScopeDecision {
  const topKey = typeof opts.topSessionKey === 'string' && opts.topSessionKey.trim() ? opts.topSessionKey.trim() : null;
  const targetKey = typeof opts.targetSessionKey === 'string' && opts.targetSessionKey.trim() ? opts.targetSessionKey.trim() : null;
  const fallbackKey = typeof opts.defaultSessionKey === 'string' && opts.defaultSessionKey.trim() ? opts.defaultSessionKey.trim() : null;
  const invalidKey = isPresentNonString(opts.targetSessionKey)
    ? opts.targetSessionKey
    : isPresentNonString(opts.topSessionKey)
      ? opts.topSessionKey
      : isPresentNonString(opts.defaultSessionKey)
        ? opts.defaultSessionKey
        : null;
  const factoryRec = opts.defaultAgentId ? { agentId: opts.defaultAgentId } : undefined;
  const ctxSignals = readScopeContextFromRecords(factoryRec, ...opts.records);

  const primaryKey = targetKey ?? topKey ?? fallbackKey;
  const primary = classifySessionOwnerScope({
    sessionKey: invalidKey !== null ? (invalidKey as unknown as string) : primaryKey,
    sessionId: opts.sessionId,
    ...ctxSignals,
    policy: opts.policy,
  });
  if (!primary.ownerBrainAllowed) return primary;

  if (topKey && targetKey && topKey.toLowerCase() !== targetKey.toLowerCase()) {
    const secondary = classifySessionOwnerScope({
      sessionKey: topKey,
      sessionId: opts.sessionId,
      ...ctxSignals,
      policy: opts.policy,
    });
    if (!secondary.ownerBrainAllowed) return secondary;
  }
  if (fallbackKey && primaryKey && fallbackKey.toLowerCase() !== primaryKey.toLowerCase()) {
    const factoryDecision = classifySessionOwnerScope({
      sessionKey: fallbackKey,
      sessionId: opts.sessionId,
      ...ctxSignals,
      policy: opts.policy,
    });
    if (!factoryDecision.ownerBrainAllowed) return factoryDecision;
  }
  return primary;
}
