/**
 * OpenClaw plugin entry point for gbrain-context engine.
 *
 * Registers a deterministic context engine that injects live temporal/spatial
 * context on every turn. Prevents the "time warp" bug class where compacted
 * sessions lose track of the user's current time, location, and state.
 *
 * Enable in openclaw.json:
 *   plugins.slots.contextEngine: "gbrain-context-engine"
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

import { isAbsolute } from 'node:path';
import { createGBrainContextEngine, ENGINE_ID, ENGINE_NAME, ENGINE_API_VERSION, type ContextEngine } from './core/context-engine.ts';
import { createUnfoldTool, foldingOptionsFromPluginConfig, getSharedFoldStore, resolveContextFoldingConfig, type PluginFoldingConfigInput, type UnfoldToolDefinition } from './core/context/folding.ts';
import type { ResolveEntitiesFn } from './core/context/reflex.ts';
import { injectDynamicTailIntoModelRequest } from './core/context/model-request-tail.ts';
import { classifySessionOwnerScope, sessionScopePolicyFromPluginConfig, type PluginSessionScopeConfigInput, type SessionScopePolicy } from './core/context/session-scope.ts';
import { extractExplicitTurnId, resolvePromptCacheMode, TurnTailCoordinator, type EphemeralDeliveryMode, type PromptCacheMode } from './core/context/turn-tail.ts';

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
  } & PluginFoldingConfigInput & PluginSessionScopeConfigInput;
  config?: {
    agents?: { defaults?: { workspace?: string }; list?: unknown[]; entries?: Record<string, unknown> };
    plugins?: { entries?: Record<string, PluginEntryConfig | undefined> };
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
  resolveEntities?: ResolveEntitiesFn;
  brainQuery?: ResolveEntitiesFn;
  [key: string]: unknown;
}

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
    return { canModelRequest: true, canPromptBuild: true, initialMode: 'model_request' };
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
  const sessionKey =
    (typeof ctx?.sessionKey === 'string' && ctx.sessionKey.trim()) ||
    (typeof event?.sessionKey === 'string' && event.sessionKey.trim()) ||
    undefined;
  const sessionId =
    (typeof ctx?.sessionId === 'string' && ctx.sessionId.trim()) ||
    (typeof event?.sessionId === 'string' && event.sessionId.trim()) ||
    undefined;
  const pickObj = <T>(k: string): T | undefined => {
    const v = ctx?.[k] !== undefined ? ctx[k] : event?.[k];
    return v && typeof v === 'object' ? (v as T) : undefined;
  };
  const decision = classifySessionOwnerScope({
    sessionKey,
    sessionId,
    agentId: typeof ctx?.agentId === 'string' ? ctx.agentId : typeof event?.agentId === 'string' ? event.agentId : undefined,
    memoryAudience: pickObj<{ kind?: unknown }>('memoryAudience'),
    inputProvenance: pickObj<{ kind?: unknown }>('inputProvenance'),
    channelContext: pickObj<{ chat?: { type?: unknown } | null }>('channelContext'),
    senderIsOwner: typeof ctx?.senderIsOwner === 'boolean' ? ctx.senderIsOwner : typeof event?.senderIsOwner === 'boolean' ? event.senderIsOwner : undefined,
    trigger: typeof ctx?.trigger === 'string' ? ctx.trigger : typeof event?.trigger === 'string' ? event.trigger : undefined,
    policy,
  });
  return { allowed: decision.ownerBrainAllowed, sessionId, sessionKey };
}

function registerTailEphemeralHooks(
  api: PluginApi,
  coordinator: TurnTailCoordinator,
  caps: { canModelRequest: boolean; canPromptBuild: boolean },
  sessionScopePolicy: SessionScopePolicy,
): void {
  if (typeof api.on !== 'function') return;
  let warnedUnrecognizedShape = false;

  if (caps.canPromptBuild) {
    api.on('before_prompt_build', (event?: BeforePromptBuildEvent, hookCtx?: PluginHookAgentContext) => {
      try {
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
          const nextMode = coordinator.markModelRequestFallback({
            sessionId: scope.sessionId,
            sessionKey: scope.sessionKey,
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
  const foldStore = getSharedFoldStore(foldingCfg) ?? undefined;
  const sessionScopePolicy = sessionScopePolicyFromPluginConfig(api.pluginConfig);
  const promptCacheMode = resolvePromptCacheMode({ pluginMode: api.pluginConfig?.promptCacheMode });
  const hookCaps = promptCacheMode === 'tail_ephemeral'
    ? readHookCapabilities(api)
    : { canModelRequest: false, canPromptBuild: false, initialMode: 'legacy' as EphemeralDeliveryMode };
  const tailCoordinator = promptCacheMode === 'tail_ephemeral'
    ? new TurnTailCoordinator({ initialMode: hookCaps.initialMode, hasPromptBuildHook: hookCaps.canPromptBuild })
    : undefined;

  if (tailCoordinator && hookCaps.initialMode !== 'legacy') {
    registerTailEphemeralHooks(api, tailCoordinator, hookCaps, sessionScopePolicy);
  }

  const factory = (ctx: PluginCtx = {}): ContextEngine => {
    const configuredWorkspace = api.pluginConfig?.workspaceDir
      ?? ((api.config?.agents?.list?.length ?? 0) === 0 && Object.keys(api.config?.agents?.entries ?? {}).length === 0
        ? api.config?.agents?.defaults?.workspace
        : undefined);
    const workspaceDir = ctx.workspaceDir ?? configuredWorkspace;
    if (typeof workspaceDir !== 'string' || !workspaceDir.trim() || !isAbsolute(workspaceDir)) {
      const reason = 'GBrain context unavailable: the host must supply an absolute workspaceDir (or configure plugins.entries.gbrain-context-engine.config.workspaceDir). No brain source was selected.';
      api.logger?.warn(reason);
      return {
        info: { id: ENGINE_ID, name: ENGINE_NAME, version: ENGINE_API_VERSION, ownsCompaction: false },
        async ingest() { return { ingested: false }; },
        async assemble({ messages }) {
          const safeMessages = Array.isArray(messages) ? messages : [];
          return {
            messages: safeMessages,
            estimatedTokens: safeMessages.reduce((sum, message) => {
              const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
              return sum + (typeof text === 'string' ? Math.ceil(text.length / 4) : 0);
            }, 0),
            systemPromptAddition: reason,
          };
        },
        async compact() { return { ok: false, compacted: false, reason: 'workspace-unavailable' }; },
        async unfold(params) {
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
      resolveEntities: hostResolver,
      contextFolding: foldingOpts,
      foldStore,
      promptCacheMode,
      sessionScopePolicy,
      tailCoordinator,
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
        const activeCfg = resolveContextFoldingConfig(foldingOpts);
        const activeStore = foldStore ?? getSharedFoldStore(activeCfg);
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
