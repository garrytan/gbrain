/**
 * Orchestrates ContextEngine.assemble() across the fail-closed session-scope
 * privacy gate, legacy vs tail-ephemeral frozen-prefix split, same-turn
 * TurnMemory memoization, and pre-folding dynamic-tail token budget accounting.
 */

import { loadConfigFileOnly } from '../config.ts';
import { estimateMessageTokens, type OpenClawCoreParts } from './openclaw-core.ts';
import type { ReflexBuildResult } from './reflex.ts';
import { formatEphemeralTurnTail } from './model-request-tail.ts';
import { classifySessionOwnerScope, type SessionScopePolicy } from './session-scope.ts';
import { currentWithdrawalVersion } from './withdrawal-version.ts';
import {
  deriveTurnMemoryBrainPartition,
  extractExplicitTurnId,
  resolvePromptCacheMode,
  type EphemeralDeliveryMode,
  type PromptCacheMode,
  type TurnMemory,
  type TurnMemoryPartition,
  type TurnTailCoordinator,
} from './turn-tail.ts';

export interface AssembleAgentMessage {
  role: string;
  content: string | unknown;
  [key: string]: unknown;
}

export interface MemoizedTurnBundle {
  frozenCoreText: string;
  coreIdentity: string | null;
  dynamicTail: string;
  estimatedTailTokens: number;
}

export interface CheckpointState {
  block: string | null;
  settled: boolean;
  pending: boolean;
}

export interface AssembleTurnParams {
  sessionId: string;
  sessionKey?: string;
  turnId?: string;
  messages: AssembleAgentMessage[];
  effectiveMessages: AssembleAgentMessage[];
  hasCurrentPrompt: boolean;
  tokenBudget?: number;
  availableTools?: Set<string>;
  runtimeContext?: Record<string, unknown>;
  checkpointSid: string | null;
  workspaceDir: string;
  hasHostResolver: boolean;
  promptCacheMode?: PromptCacheMode;
  sessionScopePolicy?: SessionScopePolicy;
  tailCoordinator?: TurnTailCoordinator;
  turnMemory: TurnMemory<MemoizedTurnBundle>;
  lastCoreIdentityBySession: Map<string, string>;
  buildLiveContextBlock: () => string;
  getCheckpointState: (sid: string) => Promise<CheckpointState>;
  buildMemoryAddition: () => string | undefined;
  buildReflex: (effectiveMessages: AssembleAgentMessage[]) => Promise<ReflexBuildResult>;
  buildCoreParts: (messages: AssembleAgentMessage[], tokenBudget?: number) => Promise<OpenClawCoreParts>;
  readBackupNote: () => string | null;
  foldMessages: (messages: AssembleAgentMessage[], tokenBudget?: number) => AssembleAgentMessage[];
}

export interface AssembleTurnResult {
  messages: AssembleAgentMessage[];
  estimatedTokens: number;
  systemPromptAddition?: string;
}

function readScopeContextFromRuntime(rc?: Record<string, unknown>) {
  if (!rc || typeof rc !== 'object') return {};
  return {
    agentId: typeof rc.agentId === 'string' ? rc.agentId : undefined,
    memoryAudience: rc.memoryAudience && typeof rc.memoryAudience === 'object' ? (rc.memoryAudience as { kind?: unknown }) : undefined,
    inputProvenance: rc.inputProvenance && typeof rc.inputProvenance === 'object' ? (rc.inputProvenance as { kind?: unknown }) : undefined,
    channelContext: rc.channelContext && typeof rc.channelContext === 'object' ? (rc.channelContext as { chat?: { type?: unknown } | null }) : undefined,
    senderIsOwner: typeof rc.senderIsOwner === 'boolean' ? rc.senderIsOwner : undefined,
    trigger: typeof rc.trigger === 'string' ? rc.trigger : undefined,
  };
}

function estimateWrappedTailTokens(rawTail: string): number {
  const wrapped = formatEphemeralTurnTail(rawTail);
  return wrapped ? Math.ceil(wrapped.length / 4) : 0;
}

function buildFrozenPrefix(parts: {
  coreText: string;
  settledCheckpointBlock: string | null;
  memoryAddition?: string;
}): string {
  const out: string[] = [];
  if (parts.coreText) out.push(parts.coreText);
  if (parts.settledCheckpointBlock) out.push(parts.settledCheckpointBlock);
  if (parts.memoryAddition) out.push(parts.memoryAddition);
  return out.join('\n\n');
}

function recordCoreIdentity(map: Map<string, string>, key: string, identity: string | null): void {
  if (!identity) return;
  if (!map.has(key) && map.size >= 64) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, identity);
}

async function assembleTailEphemeral(
  params: AssembleTurnParams,
  scope: { sessionClass: string; agentId: string | null },
  deliveryMode: EphemeralDeliveryMode,
): Promise<AssembleTurnResult> {
  const coordinator = params.tailCoordinator!;
  const explicitTurnId = extractExplicitTurnId({
    turnId: params.turnId,
    runtimeContext: params.runtimeContext,
    messages: params.effectiveMessages,
  });

  const preserved = coordinator.getPreservedMidTurnTail({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    turnId: explicitTurnId,
    hasPrompt: params.hasCurrentPrompt,
    messageCount: params.messages.length,
  });
  if (preserved) {
    const foldingBudget =
      params.tokenBudget !== undefined ? Math.max(1, params.tokenBudget - preserved.estimatedTailTokens) : undefined;
    const assembledMessages = params.foldMessages(params.messages, foldingBudget);
    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
      ...(preserved.frozenPrefix ? { systemPromptAddition: preserved.frozenPrefix } : {}),
    };
  }

  const checkpointState = params.checkpointSid
    ? await params.getCheckpointState(params.checkpointSid).catch(() => ({ block: null, settled: false, pending: false }))
    : { block: null, settled: true, pending: false };
  const memoryAddition = params.buildMemoryAddition();
  const sessionPartitionId = params.checkpointSid ?? (params.sessionKey?.trim() || params.sessionId || 'default');
  const withdrawalVersion = currentWithdrawalVersion();
  const knownCoreId = params.lastCoreIdentityBySession.get(sessionPartitionId) ?? null;
  const fileConfig = loadConfigFileOnly();
  const brainPartition = deriveTurnMemoryBrainPartition({
    workspaceDir: params.workspaceDir,
    coreIdentity: knownCoreId,
    config: fileConfig,
  });
  const partition: TurnMemoryPartition = {
    brainId: brainPartition.brainId,
    sourceIncarnation: brainPartition.sourceIncarnation,
    readerScope: `owner:${scope.sessionClass}:${scope.agentId ?? 'default'}`,
    surface: deliveryMode === 'model_request' ? 'openclaw-model-request' : 'openclaw-prompt-build',
    sessionId: sessionPartitionId,
    withdrawalVersion,
  };

  const bundle = await params.turnMemory.getOrBuild({
    turnId: explicitTurnId,
    partition,
    bypassCache: params.hasHostResolver,
    build: async () => {
      const contextBlock = params.buildLiveContextBlock();
      const coreParts = await params.buildCoreParts(params.messages, params.tokenBudget);
      const reflexRes = await params.buildReflex(params.effectiveMessages);
      const backupNote = params.readBackupNote();

      const dynamicParts: string[] = [contextBlock, ...coreParts.dynamicNotices];
      if (checkpointState.block && !checkpointState.settled) dynamicParts.push(checkpointState.block);
      if (reflexRes.text) dynamicParts.push(reflexRes.text);
      if (backupNote) dynamicParts.push(backupNote);

      const dynamicTail = dynamicParts.join('\n\n');
      const estimatedTailTokens = estimateWrappedTailTokens(dynamicTail);
      const coreIdChanged = Boolean(coreParts.identity && knownCoreId && coreParts.identity !== knownCoreId);
      recordCoreIdentity(params.lastCoreIdentityBySession, sessionPartitionId, coreParts.identity);

      const cacheable =
        !params.hasHostResolver &&
        !coreParts.failed &&
        !reflexRes.degraded &&
        !checkpointState.pending &&
        !coreIdChanged;

      const finalBrainPartition = coreParts.identity
        ? deriveTurnMemoryBrainPartition({
          workspaceDir: params.workspaceDir,
          coreIdentity: coreParts.identity,
          config: fileConfig,
        })
        : brainPartition;
      const resolvedPartition: TurnMemoryPartition = {
        ...partition,
        brainId: finalBrainPartition.brainId,
        sourceIncarnation: finalBrainPartition.sourceIncarnation,
      };

      return {
        value: {
          frozenCoreText: coreParts.coreText,
          coreIdentity: coreParts.identity,
          dynamicTail,
          estimatedTailTokens,
        },
        cacheable,
        resolvedPartition,
      };
    },
  });

  const foldingBudget =
    params.tokenBudget !== undefined ? Math.max(1, params.tokenBudget - bundle.estimatedTailTokens) : undefined;
  const assembledMessages = params.foldMessages(params.messages, foldingBudget);

  const frozenPrefix = buildFrozenPrefix({
    coreText: bundle.frozenCoreText,
    settledCheckpointBlock: checkpointState.settled ? checkpointState.block : null,
    memoryAddition,
  });

  coordinator.stageTurnTail({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    turnId: explicitTurnId,
    preTurnMessageCount: params.messages.length,
    frozenPrefix,
    dynamicTail: bundle.dynamicTail,
    estimatedTailTokens: bundle.estimatedTailTokens,
    withdrawalVersion,
    expectedMode: deliveryMode,
  });
  return {
    messages: assembledMessages,
    estimatedTokens: estimateMessageTokens(assembledMessages),
    ...(frozenPrefix ? { systemPromptAddition: frozenPrefix } : {}),
  };
}

export async function assembleTurn(params: AssembleTurnParams): Promise<AssembleTurnResult> {
  const scope = classifySessionOwnerScope({
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    ...readScopeContextFromRuntime(params.runtimeContext),
    policy: params.sessionScopePolicy,
  });

  if (!scope.ownerBrainAllowed) {
    params.tailCoordinator?.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
    const assembledMessages = params.foldMessages(params.messages, params.tokenBudget);
    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
    };
  }

  const mode: PromptCacheMode = resolvePromptCacheMode({ pluginMode: params.promptCacheMode });
  if (mode === 'tail_ephemeral' && params.tailCoordinator) {
    const explicitTurnId = extractExplicitTurnId({
      turnId: params.turnId,
      runtimeContext: params.runtimeContext,
      messages: params.effectiveMessages,
    });
    const preserved = params.tailCoordinator.getPreservedMidTurnTail({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      turnId: explicitTurnId,
      hasPrompt: params.hasCurrentPrompt,
      messageCount: params.messages.length,
    });
    const deliveryMode = preserved
      ? params.tailCoordinator.effectiveMode({ sessionId: params.sessionId, sessionKey: params.sessionKey })
      : params.tailCoordinator.checkPreviousTurnLiveness(
        { sessionId: params.sessionId, sessionKey: params.sessionKey },
        explicitTurnId,
      );
    if (deliveryMode !== 'legacy') {
      return assembleTailEphemeral(params, scope, deliveryMode);
    }
  }

  // Legacy mode (default) or tail_ephemeral fallback when no hook channel is active.
  const contextBlock = params.buildLiveContextBlock();
  const checkpointState = params.checkpointSid
    ? await params.getCheckpointState(params.checkpointSid).catch(() => ({ block: null, settled: true }))
    : { block: null, settled: true };
  const memoryAddition = params.buildMemoryAddition();
  const reflexRes = await params.buildReflex(params.effectiveMessages);
  const assembledMessages = params.foldMessages(params.messages, params.tokenBudget);
  const coreParts = await params.buildCoreParts(assembledMessages, params.tokenBudget);
  const parts = [
    contextBlock,
    ...(coreParts.coreText ? [coreParts.coreText] : []),
    ...coreParts.dynamicNotices,
  ];
  if (checkpointState.block) parts.push(checkpointState.block);
  if (memoryAddition) parts.push(memoryAddition);
  if (reflexRes.text) parts.push(reflexRes.text);
  const backupNote = params.readBackupNote();
  if (backupNote) parts.push(backupNote);

  return {
    messages: assembledMessages,
    estimatedTokens: estimateMessageTokens(assembledMessages),
    systemPromptAddition: parts.join('\n\n'),
  };
}
