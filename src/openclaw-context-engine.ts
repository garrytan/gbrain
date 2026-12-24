/**
 * OpenClaw plugin entry point for gbrain-context engine.
 *
 * Registers a deterministic context engine that injects live temporal/spatial
 * context on every turn. Prevents the "time warp" bug class where compacted
 * sessions lose track of the user's current time, location, and state.
 *
 * Enable in openclaw.json:
 *   plugins.slots.contextEngine: "gbrain-context-engine"
 * For tail_ephemeral Layout A on OpenClaw >= 2026.12.4 (where before_model_request
 * carries conversationAccess: true), also set both hooks.allowModelRequest: true and
 * hooks.allowConversationAccess: true under plugins.entries.gbrain-context-engine.
 *
 * @module
 */

/**
 * OpenClaw plugin entry — registers gbrain-context engine.
 *
 * This file is discovered via the `openclaw.extensions` field in package.json.
 * It requires the OpenClaw plugin SDK at runtime (available when loaded by the
 * gateway). The core engine logic in `./core/context-engine.ts` is SDK-free
 * and independently testable.
 */

import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createGBrainContextEngine, ENGINE_ID, ENGINE_NAME, ENGINE_API_VERSION, type ContextEngine } from './core/context-engine.ts';
import { createUnfoldTool, foldingOptionsFromPluginConfig, getSharedFoldStore, resolveContextFoldingConfig, type PluginFoldingConfigInput, type UnfoldToolDefinition } from './core/context/folding.ts';
import type { ResolveEntitiesFn } from './core/context/reflex.ts';
import { KeptTurnStore } from './core/context/kept-turns.ts';
import { createLocalReader, type McpServerEntry } from './core/context/local-reader.ts';
import { injectDynamicTailIntoModelRequest } from './core/context/model-request-tail.ts';
import { classifySessionOwnerScope, readScopeContextFromRecords, sessionScopePolicyFromPluginConfig, type PluginSessionScopeConfigInput, type SessionScopePolicy } from './core/context/session-scope.ts';
import { extractExplicitTurnId, resolvePromptCacheModeWithSource, TurnTailCoordinator, type EphemeralDeliveryMode, type PromptCacheMode } from './core/context/turn-tail.ts';

interface PluginEntry {
  id: string;
  name: string;
  description: string;
  kind: 'context-engine';
  register(api: PluginApi): void;
}

interface PluginToolCtx {
  sessionId?: string;
  sessionKey?: string;
  workspaceDir?: string;
  agentId?: string;
  [key: string]: unknown;
}

interface PluginHooksPolicy {
  allowModelRequest?: boolean;
  allowConversationAccess?: boolean;
  allowPromptModification?: boolean;
}

interface PluginEntryConfig {
  enabled?: boolean;
  hooks?: PluginHooksPolicy;
  config?: Record<string, unknown>;
}

interface PluginHookAgentContext {
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  sessionId?: string;
  workspaceDir?: string;
  memoryAudience?: { kind?: unknown } | null;
  inputProvenance?: { kind?: unknown } | null;
  channelContext?: { chat?: { type?: unknown } | null } | null;
  senderIsOwner?: boolean;
  trigger?: string;
  [key: string]: unknown;
}

interface BeforePromptBuildEvent {
  prompt?: string;
  currentUserMessage?: string;
  currentUserMessageId?: string;
  messages?: unknown[];
  sessionKey?: string;
  sessionId?: string;
  [key: string]: unknown;
}

interface BeforeModelRequestEvent {
  runtime?: 'embedded' | 'cli' | string;
  requestKind?: 'turn' | 'compaction' | 'side_question' | string;
  payload: unknown;
  provider?: string;
  model?: string;
  messages?: readonly unknown[];
  [key: string]: unknown;
}

interface PluginApi {
  registerContextEngine(id: string, factory: (ctx?: PluginCtx) => PluginContextEngine): void;
  registerTool?(
    tool: UnfoldToolDefinition | ((ctx?: PluginToolCtx) => UnfoldToolDefinition | null | undefined),
    opts?: { name?: string; names?: string[]; optional?: boolean },
  ): void;
  on?(
    hookName: string,
    handler: (event: any, ctx?: PluginHookAgentContext) => unknown,
    opts?: { priority?: number },
  ): void;
  pluginConfig?: {
    workspaceDir?: string;
    promptCacheMode?: PromptCacheMode;
    excludedAgentIds?: string[];
  } & PluginFoldingConfigInput & PluginSessionScopeConfigInput;
  config?: {
    agents?: { defaults?: { workspace?: string }; list?: unknown[]; entries?: Record<string, unknown> };
    plugins?: { entries?: Record<string, PluginEntryConfig | undefined> };
    mcp?: { servers?: Record<string, McpServerEntry | undefined> };
  };
  logger?: { warn(message: string): void };
}

type PluginContextEngine = ContextEngine & {
  info: ContextEngine['info'] & {
    transcriptSemantics: {
      currentTurnFence: 'before-current-turn-entry-v1';
      turnAdvancementIdempotency: 'atomic-idempotent-v1';
    };
  };
  commitTurn(params: { advancementKey: string; messages: unknown[] }): Promise<{ status: 'committed' }>;
};

interface PluginCtx {
  workspaceDir?: string;
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  resolveEntities?: ResolveEntitiesFn;
  brainQuery?: ResolveEntitiesFn;
  [key: string]: unknown;
}

export const CONTEXT_DISABLED_SENTINEL = '.gbrain-context-disabled';
const MAX_SENTINEL_CACHE_ENTRIES = 256;

function normalizeExcludedAgentIds(raw: unknown): Set<string> {
  const out = new Set<string>();
  if (!Array.isArray(raw)) return out;
  for (const item of raw) {
    if (typeof item === 'string') {
      const normalized = item.trim().toLowerCase();
      if (normalized) out.add(normalized);
    }
  }
  return out;
}

function extractAgentIdsFromRecords(records: readonly (Record<string, unknown> | undefined)[]): string[] {
  const ids: string[] = [];
  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (typeof rec.agentId === 'string' && rec.agentId.trim()) {
      ids.push(rec.agentId.trim().toLowerCase());
    }
    if (typeof rec.sessionKey === 'string' && rec.sessionKey.trim()) {
      const match = /^agent:([^:]+):/i.exec(rec.sessionKey.trim());
      if (match?.[1]?.trim()) ids.push(match[1].trim().toLowerCase());
    }
  }
  return ids;
}

function hasDisabledSentinel(workspaceDir: unknown): boolean {
  if (typeof workspaceDir !== 'string' || !workspaceDir.trim() || !isAbsolute(workspaceDir)) {
    return false;
  }
  try {
    lstatSync(join(workspaceDir, CONTEXT_DISABLED_SENTINEL));
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    // Fail closed if the sentinel path cannot be inspected (e.g. EACCES).
    return true;
  }
}

function addBounded(set: Set<string>, value: string | undefined): void {
  if (!value) return;
  if (set.size >= MAX_SENTINEL_CACHE_ENTRIES && !set.has(value)) {
    const first = set.values().next().value;
    if (first !== undefined) set.delete(first);
  }
  set.add(value);
}

function estimatePassThroughTokens(messages: readonly { content?: unknown }[]): number {
  return messages.reduce((sum, message) => {
    if (!message || typeof message !== 'object') return sum;
    let text: string | undefined;
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (message.content !== undefined) {
      try {
        text = JSON.stringify(message.content);
      } catch { // silent-read-ok: circular or non-serializable message content counts as 0 tokens
        text = '';
      }
    }
    return sum + (typeof text === 'string' ? Math.ceil(text.length / 4) : 0);
  }, 0);
}

function createPassThroughContextEngine(): ContextEngine {
  return {
    info: { id: ENGINE_ID, name: ENGINE_NAME, version: ENGINE_API_VERSION, ownsCompaction: false },
    async ingest() { return { ingested: true }; },
    async assemble({ messages }) {
      const safeMessages = Array.isArray(messages) ? messages : [];
      return {
        messages: safeMessages,
        estimatedTokens: estimatePassThroughTokens(safeMessages),
      };
    },
    async compact() {
      return { ok: true, compacted: false, reason: 'gbrain_context_disabled' };
    },
    async unfold(params) {
      const id = typeof params?.id === 'string' ? params.id : '';
      return { ok: false, code: 'fold_not_found', id, message: 'GBrain context disabled for this agent or workspace.' };
    },
  };
}

/**
 * Resolve hook delivery permissions from openclaw.json. OpenClaw >= 2026.12.4
 * marks before_model_request with conversationAccess: true, so operators should
 * set hooks.allowConversationAccess: true alongside hooks.allowModelRequest: true
 * (or accept contracts.conversationAccess: ["read"] at plugin install). Leaving
 * allowConversationAccess undefined stays allowed here so --accept-capabilities
 * installs and older OpenClaw versions keep working.
 */
function readHookCapabilities(api: PluginApi): {
  canModelRequest: boolean;
  canPromptBuild: boolean;
  initialMode: EphemeralDeliveryMode;
} {
  if (typeof api.on !== 'function') {
    return { canModelRequest: false, canPromptBuild: false, initialMode: 'legacy' };
  }
  const entries = api.config?.plugins?.entries;
  if (!entries || typeof entries !== 'object') {
    return { canModelRequest: false, canPromptBuild: false, initialMode: 'legacy' };
  }
  const entry = entries['gbrain-context-engine'] ?? entries[ENGINE_ID];
  const hooks = entry?.hooks;
  const promptModAllowed = hooks?.allowPromptModification !== false;
  const convNotBlocked = hooks?.allowConversationAccess !== false;
  const canModelRequest = hooks?.allowModelRequest === true && promptModAllowed && convNotBlocked;
  const canPromptBuild = promptModAllowed && (hooks?.allowConversationAccess === true || canModelRequest);
  const initialMode: EphemeralDeliveryMode = canModelRequest ? 'model_request' : canPromptBuild ? 'prompt_build' : 'legacy';
  return { canModelRequest, canPromptBuild, initialMode };
}

function hookScopeAllowed(
  event: Record<string, unknown> | undefined,
  ctx: PluginHookAgentContext | undefined,
  policy: SessionScopePolicy,
): { allowed: boolean; sessionId?: string; sessionKey?: string } {
  const ctxKey = typeof ctx?.sessionKey === 'string' && ctx.sessionKey.trim() ? ctx.sessionKey.trim() : undefined;
  const eventKey = typeof event?.sessionKey === 'string' && event.sessionKey.trim() ? event.sessionKey.trim() : undefined;
  const ctxSid = typeof ctx?.sessionId === 'string' && ctx.sessionId.trim() ? ctx.sessionId.trim() : undefined;
  const eventSid = typeof event?.sessionId === 'string' && event.sessionId.trim() ? event.sessionId.trim() : undefined;
  // Fail closed when event and hook context disagree on session target identity.
  if (ctxKey && eventKey && ctxKey.toLowerCase() !== eventKey.toLowerCase()) {
    return { allowed: false, sessionId: ctxSid ?? eventSid, sessionKey: ctxKey };
  }
  if (ctxSid && eventSid && ctxSid !== eventSid) {
    return { allowed: false, sessionId: ctxSid, sessionKey: ctxKey ?? eventKey };
  }
  const sessionKey = ctxKey ?? eventKey;
  const sessionId = ctxSid ?? eventSid;
  const decision = classifySessionOwnerScope({
    sessionKey,
    sessionId,
    ...readScopeContextFromRecords(ctx as Record<string, unknown> | undefined, event),
    policy,
  });
  return { allowed: decision.ownerBrainAllowed, sessionId, sessionKey };
}

function registerTailEphemeralHooks(
  api: PluginApi,
  coordinator: TurnTailCoordinator,
  caps: { canModelRequest: boolean; canPromptBuild: boolean },
  sessionScopePolicy: SessionScopePolicy,
  isExcluded: (records: readonly (Record<string, unknown> | undefined)[], explicitWorkspace?: unknown) => boolean,
): void {
  if (typeof api.on !== 'function') return;
  let warnedUnrecognizedShape = false;

  if (caps.canPromptBuild) {
    api.on('before_prompt_build', (event?: BeforePromptBuildEvent, hookCtx?: PluginHookAgentContext) => {
      try {
        if (isExcluded([hookCtx as Record<string, unknown> | undefined, event], hookCtx?.workspaceDir ?? event?.workspaceDir)) {
          return undefined;
        }
        const scope = hookScopeAllowed(event, hookCtx, sessionScopePolicy);
        if (!scope.allowed) {
          coordinator.clearSession({ sessionId: scope.sessionId, sessionKey: scope.sessionKey });
          return undefined;
        }
        const turnId = extractExplicitTurnId({
          runId: hookCtx?.runId,
          currentUserMessageId: event?.currentUserMessageId,
        });
        return coordinator.handleBeforePromptBuild({
          sessionId: scope.sessionId,
          sessionKey: scope.sessionKey,
          turnId,
        });
      } catch { // silent-read-ok: before_prompt_build hook error must never abort an OpenClaw turn
        return undefined;
      }
    });
  }

  if (caps.canModelRequest) {
    api.on('before_model_request', (event?: BeforeModelRequestEvent, hookCtx?: PluginHookAgentContext) => {
      try {
        if (!event || typeof event !== 'object') return undefined;
        if (event.requestKind && event.requestKind !== 'turn') return undefined;
        if (isExcluded([hookCtx as Record<string, unknown> | undefined, event as Record<string, unknown>], hookCtx?.workspaceDir ?? (event as Record<string, unknown>).workspaceDir)) {
          return undefined;
        }
        const scope = hookScopeAllowed(event as Record<string, unknown>, hookCtx, sessionScopePolicy);
        if (!scope.allowed) {
          coordinator.clearSession({ sessionId: scope.sessionId, sessionKey: scope.sessionKey });
          return undefined;
        }
        const turnId = extractExplicitTurnId({ runId: hookCtx?.runId });
        const dynamicTail = coordinator.resolveForModelRequest({
          sessionId: scope.sessionId,
          sessionKey: scope.sessionKey,
          turnId,
        });
        if (!dynamicTail) return undefined;
        const injected = injectDynamicTailIntoModelRequest({
          runtime: event.runtime,
          provider: event.provider,
          model: event.model,
          payload: event.payload,
          dynamicTail,
        });
        if (!injected.applied) {
          if (
            injected.reason === 'anthropic_active_clear_at_boundary' ||
            injected.reason === 'anthropic_paused_assistant_turn'
          ) {
            return undefined;
          }
          const isStateful = injected.reason === 'stateful_server_thread';
          const isSessionScoped = isStateful || injected.reason === 'anthropic_trailing_system_cache_control';
          const nextMode = coordinator.markModelRequestFallback({
            sessionId: scope.sessionId,
            sessionKey: scope.sessionKey,
            forceLegacy: isStateful,
            processWide: !isSessionScoped,
          });
          if (!warnedUnrecognizedShape) {
            warnedUnrecognizedShape = true;
            api.logger?.warn(
              `GBrain tail_ephemeral before_model_request skipped unrecognized payload (${injected.reason ?? 'unknown'}) for provider=${event.provider ?? 'unknown'}; falling back to ${nextMode}`,
            );
          }
          return undefined;
        }
        coordinator.markModelRequestDelivered({
          sessionId: scope.sessionId,
          sessionKey: scope.sessionKey,
        });
        return { payload: injected.payload };
      } catch { // silent-read-ok: before_model_request is fail-closed in OpenClaw; degrade session and let turn proceed
        coordinator.markModelRequestFallback({ sessionId: hookCtx?.sessionId, sessionKey: hookCtx?.sessionKey });
        return undefined;
      }
    });
  }
}

export function register(api: PluginApi) {
  const hostSupportsTools = typeof api.registerTool === 'function';
  const rawFoldingOpts = foldingOptionsFromPluginConfig(api.pluginConfig);
  const foldingOpts = hostSupportsTools ? rawFoldingOpts : { ...(rawFoldingOpts ?? {}), enabled: false };
  const foldingCfg = resolveContextFoldingConfig(foldingOpts);
  if (foldingCfg.disabledReason) {
    api.logger?.warn(`GBrain context folding disabled: ${foldingCfg.disabledReason}`);
  }
  const excludedAgentIds = normalizeExcludedAgentIds(api.pluginConfig?.excludedAgentIds);
  const sentinelDisabledAgents = new Set<string>();
  const sentinelDisabledSessions = new Set<string>();
  const configuredWorkspace = api.pluginConfig?.workspaceDir
    ?? ((api.config?.agents?.list?.length ?? 0) === 0 && Object.keys(api.config?.agents?.entries ?? {}).length === 0
      ? api.config?.agents?.defaults?.workspace
      : undefined);
  let lazyFoldStore: ReturnType<typeof getSharedFoldStore> | undefined;
  const ensureFoldStore = () => {
    if (lazyFoldStore === undefined) {
      lazyFoldStore = getSharedFoldStore(foldingCfg);
    }
    return lazyFoldStore ?? undefined;
  };
  const isExcluded = (
    records: readonly (Record<string, unknown> | undefined)[],
    explicitWorkspace?: unknown,
  ): boolean => {
    const agentIds = extractAgentIdsFromRecords(records);
    for (const id of agentIds) {
      if (excludedAgentIds.has(id)) return true;
    }
    const sessionTokens: string[] = [];
    for (const rec of records) {
      if (!rec || typeof rec !== 'object') continue;
      if (typeof rec.sessionKey === 'string' && rec.sessionKey.trim()) sessionTokens.push(rec.sessionKey.trim());
      if (typeof rec.sessionId === 'string' && rec.sessionId.trim()) sessionTokens.push(rec.sessionId.trim());
    }
    const hasExplicitWs = typeof explicitWorkspace === 'string' && explicitWorkspace.trim().length > 0 && isAbsolute(explicitWorkspace);
    if (hasExplicitWs) {
      if (hasDisabledSentinel(explicitWorkspace)) {
        for (const id of agentIds) addBounded(sentinelDisabledAgents, id);
        for (const tok of sessionTokens) addBounded(sentinelDisabledSessions, tok);
        return true;
      }
      for (const id of agentIds) sentinelDisabledAgents.delete(id);
      for (const tok of sessionTokens) sentinelDisabledSessions.delete(tok);
      return false;
    }
    // When no explicit workspaceDir was supplied on this callback, preserve any
    // previously observed sentinel denial rather than letting a sentinel-free
    // gateway default workspace erase it.
    if (
      agentIds.some((id) => sentinelDisabledAgents.has(id)) ||
      sessionTokens.some((tok) => sentinelDisabledSessions.has(tok))
    ) {
      return true;
    }
    return typeof configuredWorkspace === 'string' && isAbsolute(configuredWorkspace) && hasDisabledSentinel(configuredWorkspace);
  };

  const sessionScopePolicy = sessionScopePolicyFromPluginConfig(api.pluginConfig);
  const resolvedCacheMode = resolvePromptCacheModeWithSource({ pluginMode: api.pluginConfig?.promptCacheMode });
  const promptCacheMode = resolvedCacheMode.mode;
  const rawHookCaps = promptCacheMode === 'tail_ephemeral'
    ? readHookCapabilities(api)
    : { canModelRequest: false, canPromptBuild: false, initialMode: 'legacy' as EphemeralDeliveryMode };
  // Implicit/default tail_ephemeral only activates wire-only before_model_request (Layout A);
  // hosts lacking allowModelRequest—or degrading at runtime—fall back directly to legacy so
  // private context is never persisted into stored user transcripts via before_prompt_build
  // without explicit tail_ephemeral opt-in.
  const hookCaps = !resolvedCacheMode.explicit
    ? rawHookCaps.canModelRequest
      ? { canModelRequest: true, canPromptBuild: false, initialMode: 'model_request' as EphemeralDeliveryMode }
      : { canModelRequest: false, canPromptBuild: false, initialMode: 'legacy' as EphemeralDeliveryMode }
    : rawHookCaps;
  const tailCoordinator = promptCacheMode === 'tail_ephemeral' && hookCaps.initialMode !== 'legacy'
    ? new TurnTailCoordinator({ initialMode: hookCaps.initialMode, hasPromptBuildHook: hookCaps.canPromptBuild })
    : undefined;

  if (tailCoordinator && hookCaps.initialMode !== 'legacy') {
    registerTailEphemeralHooks(api, tailCoordinator, hookCaps, sessionScopePolicy, isExcluded);
  }

  const keptTurns = new KeptTurnStore();
  const localReader = createLocalReader({ entry: api.config?.mcp?.servers?.gbrain, warn: (message) => api.logger?.warn(message) });
  const factory = (ctx: PluginCtx = {}): ContextEngine => {
    const workspaceDir = ctx.workspaceDir ?? configuredWorkspace;
    if (isExcluded([ctx], workspaceDir)) {
      return createPassThroughContextEngine();
    }
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim() || !isAbsolute(workspaceDir)) {
      const reason = 'GBrain context unavailable: the host must supply an absolute workspaceDir (or configure plugins.entries.gbrain-context-engine.config.workspaceDir). No brain source was selected.';
      let warned = false;
      const warnUnavailableOnce = () => {
        if (warned) return;
        warned = true;
        api.logger?.warn(reason);
      };
      return {
        info: { id: ENGINE_ID, name: ENGINE_NAME, version: ENGINE_API_VERSION, ownsCompaction: false },
        async ingest() {
          warnUnavailableOnce();
          return { ingested: false };
        },
        async assemble({ messages }) {
          warnUnavailableOnce();
          const safeMessages = Array.isArray(messages) ? messages : [];
          return {
            messages: safeMessages,
            estimatedTokens: estimatePassThroughTokens(safeMessages),
            systemPromptAddition: reason,
          };
        },
        async compact() {
          warnUnavailableOnce();
          return { ok: false, compacted: false, reason: 'workspace-unavailable' };
        },
        async unfold(params) {
          warnUnavailableOnce();
          const id = typeof params?.id === 'string' ? params.id : '';
          return { ok: false, code: 'fold_not_found', id, message: reason };
        },
      };
    }
    const hostResolver =
      typeof ctx.resolveEntities === 'function'
        ? ctx.resolveEntities
        : typeof ctx.brainQuery === 'function'
          ? ctx.brainQuery
          : undefined;
    return createGBrainContextEngine({
      workspaceDir,
      gbrainHome: (typeof process !== 'undefined' && process.env.GBRAIN_HOME?.trim()) ? join(process.env.GBRAIN_HOME.trim(), '.gbrain') : join(homedir(), '.gbrain'),
      sourceId: (typeof process !== 'undefined' && process.env.GBRAIN_SOURCE?.trim()) ? process.env.GBRAIN_SOURCE.trim() : undefined,
      resolveEntities: hostResolver,
      contextFolding: foldingOpts,
      foldStore: ensureFoldStore(),
      promptCacheMode,
      sessionScopePolicy,
      defaultAgentId: typeof ctx.agentId === 'string' && ctx.agentId.trim() ? ctx.agentId.trim() : undefined,
      defaultSessionKey: typeof ctx.sessionKey === 'string' && ctx.sessionKey.trim() ? ctx.sessionKey.trim() : undefined,
      tailCoordinator,
      keptTurns,
      localReader,
      logger: api.logger,
    });
  };
  for (const id of [ENGINE_ID, 'gbrain-context-engine']) {
    api.registerContextEngine(id, (ctx) => {
      const engine = factory(ctx);
      return {
        ...engine,
        info: {
          ...engine.info,
          id,
          transcriptSemantics: {
            currentTurnFence: 'before-current-turn-entry-v1',
            turnAdvancementIdempotency: 'atomic-idempotent-v1',
          },
        },
        async commitTurn() { return { status: 'committed' }; },
      };
    });
  }
  if (typeof api.registerTool === 'function' && foldingCfg.enabled) {
    api.registerTool(
      (toolCtx = {}) => {
        if (isExcluded([toolCtx], toolCtx?.workspaceDir)) return null;
        const activeCfg = resolveContextFoldingConfig(foldingOpts);
        const activeStore = ensureFoldStore() ?? getSharedFoldStore(activeCfg);
        if (!activeCfg.enabled || !activeStore) return null;
        return createUnfoldTool({
          store: activeStore,
          sessionId: toolCtx?.sessionId,
          sessionKey: toolCtx?.sessionKey,
          unfoldCap: activeCfg.unfoldCap,
        });
      },
      { name: 'unfold', names: ['unfold'] },
    );
  }
}

const entry: PluginEntry = {
  id: 'gbrain-context-engine',
  name: 'GBrain Context Engine',
  description: 'Deterministic temporal/spatial context injection on every turn',
  kind: 'context-engine',
  register,
};

export default entry;
