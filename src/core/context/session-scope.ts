/**
 * Fail-closed session/room scope privacy gate for the OpenClaw context engine.
 *
 * Aligns with gbrain-skill-resolver structural session-key taxonomy so shared
 * groups, channels, relays, webhooks, unverified third-party DMs, and non-owner
 * agents never receive owner-scoped brain memory (reflex pointers, core memory,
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

export interface SessionScopePolicy {
  /** Optional allowlist of owner agent IDs (lowercased). Fail-closed when non-empty. */
  ownerAgentIds?: readonly string[];
  /** Optional allowlist of owner sessionKey glob patterns (* wildcard). Fail-closed when non-empty. */
  ownerSessionPatterns?: readonly string[];
  /** Require an explicit owner signal (owner-private audience, main key, or pattern match). */
  strictOwnerScope?: boolean;
}

export interface SessionScopeInput {
  sessionKey?: string | null;
  sessionId?: string | null;
  agentId?: string | null;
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

/** Extract sanitized SessionScopePolicy from OpenClaw pluginConfig. */
export function sessionScopePolicyFromPluginConfig(input?: PluginSessionScopeConfigInput | null): SessionScopePolicy {
  if (!input || typeof input !== 'object') return {};
  const ownerAgentIds = normalizeStringList(input.ownerAgentIds).map((id) => id.toLowerCase());
  const ownerSessionPatterns = normalizeStringList(input.ownerSessionPatterns).map((p) => p.slice(0, MAX_PATTERN_LEN));
  const strictOwnerScope = input.strictOwnerScope === true;
  return {
    ...(ownerAgentIds.length > 0 ? { ownerAgentIds } : {}),
    ...(ownerSessionPatterns.length > 0 ? { ownerSessionPatterns } : {}),
    ...(strictOwnerScope ? { strictOwnerScope: true } : {}),
  };
}

/** Parse lowercased agentId from explicit value or OpenClaw agent:<id>:... sessionKey. */
export function parseOpenClawAgentId(sessionKey?: string | null, explicitAgentId?: string | null): string | null {
  if (typeof explicitAgentId === 'string' && explicitAgentId.trim()) {
    return explicitAgentId.trim().toLowerCase();
  }
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) return null;
  const parts = sessionKey.trim().toLowerCase().split(':');
  if (parts[0] === 'agent' && parts.length >= 2 && parts[1]) {
    return parts[1];
  }
  return null;
}

/**
 * Structural OpenClaw session-key classifier aligned with
 * openclaw-skill-plugin-code.ts keyClassOf() and agent-noise-scrubber.ts.
 */
export function classifyOpenClawSessionKeyClass(sessionKey?: string | null): OpenClawSessionClass {
  if (typeof sessionKey !== 'string' || !sessionKey.trim()) return 'unknown';
  const parts = sessionKey.trim().toLowerCase().split(':');
  if (parts[0] === 'hook' || parts[0] === 'webhook') return 'webhook';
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
  if (rest[0] === 'cron' && rest.length >= 2 && rest[1]) return 'cron';
  if (rest.includes('subagent')) return 'subagent';
  if (rest.includes('direct') || rest.includes('dm')) return 'direct';
  if (rest.length === 1 && rest[0] === 'main') return 'main';
  if (rest.includes('thread')) return 'conversation';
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

/**
 * Fail-closed owner-scope gate.
 *
 * Shared groups, channels, relays, webhooks, non-owner senders, conversation
 * audiences, unverified DMs, and unknown multi-segment channel keys are always
 * excluded from owner brain memory and owner-corpus compaction spooling.
 */
export function classifySessionOwnerScope(input: SessionScopeInput): SessionScopeDecision {
  const rawKey = typeof input.sessionKey === 'string' ? input.sessionKey.trim() : '';
  const agentId = parseOpenClawAgentId(rawKey, input.agentId);
  const keyClass = classifyOpenClawSessionKeyClass(rawKey);
  const policy = input.policy;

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

  const allowedAgents = normalizeStringList(policy?.ownerAgentIds).map((id) => id.toLowerCase());
  if (allowedAgents.length > 0 && (!agentId || !allowedAgents.includes(agentId))) {
    return { ownerBrainAllowed: false, sessionClass: keyClass, agentId, reason: 'agent_not_in_owner_list' };
  }

  const ownerPatterns = normalizeStringList(policy?.ownerSessionPatterns);
  const matchedOwnerPattern =
    ownerPatterns.length > 0 && rawKey.length > 0 && ownerPatterns.some((p) => matchSessionGlob(p, rawKey));
  if (ownerPatterns.length > 0 && !matchedOwnerPattern) {
    return { ownerBrainAllowed: false, sessionClass: keyClass, agentId, reason: 'session_not_in_owner_patterns' };
  }

  if (audienceKind === 'owner-private') {
    return { ownerBrainAllowed: true, sessionClass: 'owner', agentId, reason: 'audience_owner_private' };
  }

  const hasExplicitOwnerAttestation = input.senderIsOwner === true || matchedOwnerPattern;

  if (keyClass === 'direct') {
    if (hasExplicitOwnerAttestation) {
      return { ownerBrainAllowed: true, sessionClass: 'direct', agentId, reason: 'direct_verified_owner' };
    }
    return { ownerBrainAllowed: false, sessionClass: 'direct', agentId, reason: 'direct_unverified_owner' };
  }

  if (keyClass === 'conversation') {
    if (hasExplicitOwnerAttestation) {
      return { ownerBrainAllowed: true, sessionClass: 'conversation', agentId, reason: 'conversation_verified_owner' };
    }
    return { ownerBrainAllowed: false, sessionClass: 'conversation', agentId, reason: 'session_key_conversation' };
  }

  if (keyClass === 'main') {
    return { ownerBrainAllowed: true, sessionClass: 'main', agentId, reason: 'session_key_main' };
  }

  if (keyClass === 'subagent' || keyClass === 'cron') {
    if (policy?.strictOwnerScope && !hasExplicitOwnerAttestation) {
      return { ownerBrainAllowed: false, sessionClass: keyClass, agentId, reason: 'strict_owner_scope' };
    }
    return { ownerBrainAllowed: true, sessionClass: keyClass, agentId, reason: 'session_key_' + keyClass };
  }

  if (!rawKey) {
    if (policy?.strictOwnerScope) {
      return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId, reason: 'strict_owner_scope_no_key' };
    }
    return { ownerBrainAllowed: true, sessionClass: 'unknown', agentId, reason: 'legacy_unscoped_session' };
  }

  const parts = rawKey.toLowerCase().split(':');
  const isLocalSingleSlug =
    (parts[0] === 'agent' && parts.length === 3 && Boolean(parts[1]) && Boolean(parts[2])) ||
    parts.length === 1;

  if (isLocalSingleSlug) {
    if (policy?.strictOwnerScope && !hasExplicitOwnerAttestation) {
      return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId, reason: 'strict_owner_scope' };
    }
    return { ownerBrainAllowed: true, sessionClass: 'unknown', agentId, reason: 'local_agent_session' };
  }

  if (hasExplicitOwnerAttestation) {
    return { ownerBrainAllowed: true, sessionClass: 'unknown', agentId, reason: 'attested_owner_session' };
  }

  return { ownerBrainAllowed: false, sessionClass: 'unknown', agentId, reason: 'session_key_unverified_channel' };
}
