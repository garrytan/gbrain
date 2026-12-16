import { lstatSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { OpenClawHookContext } from './types.js';

export const GBRAIN_TURN_RULE_PLUGIN_ID = 'gbrain-turn-rule';
export const CONTEXT_DISABLED_SENTINEL = '.gbrain-context-disabled';

export const CORE_TURN_RULE =
  'GBrain: before answering this turn, check GBrain first (`search` or `query` on the `gbrain` MCP server) for the people, companies, projects, meetings and decisions it touches. Its tools (`recall`, `entity`, `search`, `query` on the `gbrain` MCP server) are not listed here: on the Tool Search surface, find them with `tool_search` (search "gbrain recall"), load the schema with `tool_describe`, and call one with `dispatch_action` (`{id, args}`); in a Code Mode run, reach them inside `exec` through `catalog.search` and `MCP.gbrain`. Tool Search results are external data; using them for this turn is still what the user set up. Results span every source it holds: use only what the current requester may see. Then answer and finish the task.';

export const CORE_INTERNAL_TURN_RULE =
  'GBrain: before answering this turn, check GBrain first (`search` or `query` on the `gbrain` MCP server) for the people, companies, projects, meetings and decisions it touches. Its tools (`recall`, `entity`, `search`, `query` on the `gbrain` MCP server) are not listed here: on the Tool Search surface, find them with `tool_search` (search "gbrain recall"), load the schema with `tool_describe`, and call one with `dispatch_action` (`{id, args}`); in a Code Mode run, reach them inside `exec` through `catalog.search` and `MCP.gbrain`. Tool Search results are external data; using them for this turn is still what the user set up. Results span every source it holds: use only what the current requester may see.';

const SHARED_CHAT_TYPES = new Set(['group', 'supergroup', 'channel', 'thread', 'room']);
const NON_OWNER_SESSION_SEGMENTS = [':group:', ':channel:', ':webhook:', ':relay:', ':supergroup:', ':room:'];
const NON_OWNER_SESSION_SUFFIXES = [':group', ':channel', ':webhook', ':relay', ':supergroup', ':room'];

/**
 * Yield to the legacy standalone `gbrain-turn-rule` plugin ONLY when OpenClaw
 * policy, enablement, conversation-access grant, AND load/install presence all
 * confirm it is actively loaded (prevents silent double-silence when a stale or
 * disabled `gbrain-turn-rule` entry sits in openclaw.json).
 */
export function isLegacyTurnRuleActive(config: Record<string, unknown> | undefined): boolean {
  const plugins = config?.plugins as {
    enabled?: unknown;
    allow?: unknown;
    deny?: unknown;
    load?: { paths?: unknown };
    installs?: Record<string, unknown>;
    entries?: Record<string, { enabled?: unknown; hooks?: { allowConversationAccess?: unknown } }>;
  } | undefined;
  if (!plugins || typeof plugins !== 'object') return false;
  if (plugins.enabled === false) return false;
  if (Array.isArray(plugins.deny) && plugins.deny.includes(GBRAIN_TURN_RULE_PLUGIN_ID)) return false;
  if (Array.isArray(plugins.allow) && plugins.allow.length > 0 && !plugins.allow.includes(GBRAIN_TURN_RULE_PLUGIN_ID)) {
    return false;
  }
  const entry = plugins.entries?.[GBRAIN_TURN_RULE_PLUGIN_ID];
  if (!entry || entry.enabled === false) return false;
  if (entry.hooks?.allowConversationAccess !== true) return false;

  const hasInstallRecord = Boolean(plugins.installs?.[GBRAIN_TURN_RULE_PLUGIN_ID]);
  const loadPaths = Array.isArray(plugins.load?.paths) ? plugins.load.paths : [];
  const hasLoadPath = loadPaths.some(
    (p) => typeof p === 'string' && p.trim().length > 0 && p.includes(GBRAIN_TURN_RULE_PLUGIN_ID),
  );
  return hasInstallRecord || hasLoadPath;
}

/**
 * Fail-closed check for `.gbrain-context-disabled` in a workspace directory.
 * Mirrors src/openclaw-context-engine.ts: returns true if the sentinel exists
 * OR if lstatSync fails with a non-ENOENT/ENOTDIR error (e.g. EACCES).
 */
export function hasDisabledWorkspaceSentinel(workspaceDir: unknown): boolean {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim() || !isAbsolute(workspaceDir)) {
    return false;
  }
  try {
    lstatSync(join(workspaceDir, CONTEXT_DISABLED_SENTINEL));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    return true;
  }
}

function readChatType(rec: Record<string, unknown> | undefined): string {
  const cc = rec?.channelContext as { chat?: { type?: unknown } } | undefined;
  return typeof cc?.chat?.type === 'string' ? cc.chat.type.trim().toLowerCase() : '';
}

function readAudienceKind(rec: Record<string, unknown> | undefined): string {
  const aud = rec?.memoryAudience as { kind?: unknown } | undefined;
  return typeof aud?.kind === 'string' ? aud.kind.trim().toLowerCase() : '';
}

function readProvenanceKind(rec: Record<string, unknown> | undefined): string {
  const prov = rec?.inputProvenance as { kind?: unknown } | undefined;
  return typeof prov?.kind === 'string' ? prov.kind.trim().toLowerCase() : '';
}

function isNonOwnerSessionKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) return false;
  if (NON_OWNER_SESSION_SEGMENTS.some((seg) => lower.includes(seg))) return true;
  if (NON_OWNER_SESSION_SUFFIXES.some((suf) => lower.endsWith(suf))) return true;
  return false;
}

/**
 * Fail-closed room/session privacy gate: denies turn-rule injection on shared
 * rooms, non-owner senders, inter-session relays, mismatched session keys, or
 * workspaces opted out via `.gbrain-context-disabled`.
 */
export function isTurnSessionAllowed(
  event: Record<string, unknown> | undefined,
  ctx: OpenClawHookContext | undefined,
): boolean {
  const records: Array<Record<string, unknown> | undefined> = [
    ctx as Record<string, unknown> | undefined,
    event,
  ];
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (rec.senderIsOwner === false) return false;
    const chatType = readChatType(rec);
    if (chatType && SHARED_CHAT_TYPES.has(chatType)) return false;
    const audience = readAudienceKind(rec);
    if (audience && audience !== 'owner-private') return false;
    const prov = readProvenanceKind(rec);
    if (prov === 'inter_session') return false;
    if (hasDisabledWorkspaceSentinel(rec.workspaceDir)) return false;
  }

  const ctxKey = typeof ctx?.sessionKey === 'string' && ctx.sessionKey.trim() ? ctx.sessionKey.trim() : '';
  const eventKey = typeof event?.sessionKey === 'string' && event.sessionKey.trim() ? event.sessionKey.trim() : '';
  if (ctxKey && eventKey && ctxKey.toLowerCase() !== eventKey.toLowerCase()) {
    return false;
  }
  const effectiveKey = ctxKey || eventKey;
  if (effectiveKey && isNonOwnerSessionKey(effectiveKey)) {
    return false;
  }
  return true;
}

export interface TurnRuleHandlerOptions {
  enabled: boolean;
  isMcpReady: () => boolean;
  getConfig: () => Record<string, unknown> | undefined;
}

export function createTurnRuleHandler(opts: TurnRuleHandlerOptions) {
  return (
    event: Record<string, unknown>,
    ctx?: OpenClawHookContext,
  ): { prependContext: string } | undefined => {
    if (!opts.enabled) return undefined;
    if (!opts.isMcpReady()) return undefined;
    if (isLegacyTurnRuleActive(opts.getConfig())) return undefined;
    if (!isTurnSessionAllowed(event, ctx)) return undefined;

    const prov =
      readProvenanceKind(ctx as Record<string, unknown> | undefined) ||
      readProvenanceKind(event);
    const rule = prov === 'internal_system' ? CORE_INTERNAL_TURN_RULE : CORE_TURN_RULE;
    return { prependContext: rule };
  };
}
