/**
 * Orchestrates ContextEngine.assemble() across the fail-closed session-scope
 * privacy gate, legacy vs tail-ephemeral frozen-prefix split, same-turn
 * TurnMemory memoization, and pre-folding dynamic-tail token budget accounting.
 */

import { loadConfigFileOnly } from '../config.ts';
import { estimateMessageTokens, type OpenClawCoreParts } from './openclaw-core.ts';
import type { ReflexBuildResult } from './reflex.ts';
import { formatEphemeralTurnTail } from './model-request-tail.ts';
import { PROACTIVE_CONTEXT_VERIFICATION_CUE } from './turn-context-envelope.ts';
import { classifySessionOwnerScope, readScopeContextFromRecords, type SessionScopePolicy } from './session-scope.ts';
import { currentWithdrawalVersion } from './withdrawal-version.ts';
import {
  computePreTurnHistoryDigest,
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
  oneShotNotices: string[];
  partitionKey: string;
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
  includesCurrentPrompt?: boolean;
  currentPrompt?: string;
  tokenBudget?: number;
  availableTools?: Set<string>;
  runtimeContext?: Record<string, unknown>;
  scopeParams?: Record<string, unknown>;
  defaultAgentId?: string | null;
  defaultSessionKey?: string | null;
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



function resolveCurrentPromptText(params: AssembleTurnParams): string | null {
  if (typeof params.currentPrompt === 'string' && params.currentPrompt.trim()) {
    return params.currentPrompt;
  }
  const last = params.effectiveMessages[params.effectiveMessages.length - 1];
  if (!last || last.role !== 'user') return null;
  if (typeof last.content === 'string' && last.content.trim()) return last.content;
  if (Array.isArray(last.content)) {
    const parts = last.content
      .map((part) => (part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
  }
  return null;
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

function computeRawTranscriptDigest(messages: readonly unknown[]): string {
  if (messages.length === 0) return '0';
  return `${computePreTurnHistoryDigest(messages.slice(0, -1))}|${computePreTurnHistoryDigest(messages)}`;
}

function buildCoordinatorPartitionKey(workspaceDir: string, partition: TurnMemoryPartition): string {
  return [
    workspaceDir,
    partition.brainId,
    partition.sourceIncarnation,
    partition.readerScope,
    partition.surface,
    partition.sessionId,
    String(partition.withdrawalVersion),
  ].join('\0');
}

export function normalizeAvailableTools(raw: unknown): Set<string> | undefined {
  if (raw == null || typeof raw === 'string' || typeof (raw as Iterable<unknown>)[Symbol.iterator] !== 'function') {
    return undefined;
  }
  try {
    const out = new Set<string>();
    for (const item of raw as Iterable<unknown>) {
      if (typeof item === 'string') out.add(item);
    }
    return out;
  } catch { // silent-read-ok: malformed availableTools iterator must not abort assemble()
    return undefined;
  }
}

function buildPreBuildPartition(
  params: AssembleTurnParams,
  scope: { sessionClass: string; agentId: string | null },
  deliveryMode: EphemeralDeliveryMode,
  coordinatorSessionId: string | undefined,
  coordinatorSessionKey: string | undefined,
): {
  sessionPartitionId: string;
  withdrawalVersion: number;
  knownCoreId: string | null;
  fileConfig: ReturnType<typeof loadConfigFileOnly>;
  brainPartition: ReturnType<typeof deriveTurnMemoryBrainPartition>;
  partition: TurnMemoryPartition;
  partitionKey: string;
} {
  const sessionPartitionId =
    params.checkpointSid ?? coordinatorSessionKey ?? coordinatorSessionId ?? 'default';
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
  return {
    sessionPartitionId,
    withdrawalVersion,
    knownCoreId,
    fileConfig,
    brainPartition,
    partition,
    partitionKey: buildCoordinatorPartitionKey(params.workspaceDir, partition),
  };
}

async function assembleTailEphemeral(
  params: AssembleTurnParams,
  scope: { sessionClass: string; agentId: string | null },
  deliveryMode: EphemeralDeliveryMode,
  coordinatorSessionId: string | undefined,
  coordinatorSessionKey: string | undefined,
  hasInBandUserMessage: boolean,
  preTurnMessageCount: number,
  historyDigest: string,
  rawMessageCount: number,
  rawHistoryDigest: string,
  currentPrompt: string | null,
  attempt = 0,
): Promise<AssembleTurnResult> {
  const coordinator = params.tailCoordinator!;
  const explicitTurnId = extractExplicitTurnId({
    turnId: params.turnId,
    runtimeContext: params.runtimeContext,
    messages: params.effectiveMessages,
  });

  const {
    sessionPartitionId,
    withdrawalVersion,
    knownCoreId,
    fileConfig,
    brainPartition,
    partition,
    partitionKey: preBuildPartitionKey,
  } = buildPreBuildPartition(params, scope, deliveryMode, coordinatorSessionId, coordinatorSessionKey);

  const preserved = coordinator.getPreservedMidTurnTail({
    sessionId: coordinatorSessionId,
    sessionKey: coordinatorSessionKey,
    turnId: explicitTurnId,
    hasPrompt: params.hasCurrentPrompt,
    hasInBandUserMessage,
    messageCount: preTurnMessageCount,
    historyDigest,
    rawMessageCount,
    rawHistoryDigest,
    partitionKey: preBuildPartitionKey,
  });
  if (preserved) {
    coordinator.armPreservedRetryRebind({ sessionId: coordinatorSessionId, sessionKey: coordinatorSessionKey });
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

  const bundle = await params.turnMemory.getOrBuild({
    turnId: explicitTurnId,
    partition,
    bypassCache: params.hasHostResolver,
    build: async () => {
      const contextBlock = params.buildLiveContextBlock();
      const coreParts = await params.buildCoreParts(params.messages, params.tokenBudget);
      const reflexRes = await params.buildReflex(params.effectiveMessages);
      const backupNote = params.readBackupNote();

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
      const partitionKey = buildCoordinatorPartitionKey(params.workspaceDir, resolvedPartition);

      const freshOneShotNotices: string[] = [...coreParts.dynamicNotices];
      if (backupNote) freshOneShotNotices.push(backupNote);
      const identityUnverifiable = coreParts.failed || (knownCoreId !== null && coreParts.identity === null);
      const carriedNotices = identityUnverifiable
        ? []
        : coordinator.getPendingOneShotNotices({
            sessionId: coordinatorSessionId,
            sessionKey: coordinatorSessionKey,
            turnId: explicitTurnId,
            hasPrompt: params.hasCurrentPrompt,
            messageCount: preTurnMessageCount,
            historyDigest,
            rawMessageCount,
            rawHistoryDigest,
            prompt: currentPrompt,
            partitionKey,
          });
      const mergedOneShotNotices: string[] = [];
      for (const notice of [...carriedNotices, ...freshOneShotNotices]) {
        if (notice && !mergedOneShotNotices.includes(notice)) mergedOneShotNotices.push(notice);
      }

      const dynamicParts: string[] = [contextBlock, ...mergedOneShotNotices];
      if (checkpointState.block && !checkpointState.settled) dynamicParts.push(checkpointState.block);
      if (reflexRes.text) dynamicParts.push(reflexRes.text);
      if (
        Boolean(reflexRes.text?.trim()) &&
        !dynamicParts.some((part) => part.includes(PROACTIVE_CONTEXT_VERIFICATION_CUE))
      ) {
        dynamicParts.push(PROACTIVE_CONTEXT_VERIFICATION_CUE);
      }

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

      return {
        value: {
          frozenCoreText: coreParts.coreText,
          coreIdentity: coreParts.identity,
          dynamicTail,
          estimatedTailTokens,
          oneShotNotices: mergedOneShotNotices,
          partitionKey,
        },
        cacheable,
        resolvedPartition,
      };
    },
  });

  const foldingBudget =
    params.tokenBudget !== undefined ? Math.max(1, params.tokenBudget - bundle.estimatedTailTokens) : undefined;
  const assembledMessages = params.foldMessages(params.messages, foldingBudget);

  // If a same-process fact withdrawal/purge committed mid-assembly, rebuild
  // once under the new withdrawalVersion; if it races a second time, fail closed
  // by omitting private additions and not staging stale content.
  if (currentWithdrawalVersion() !== withdrawalVersion) {
    if (attempt < 1) {
      return assembleTailEphemeral(params, scope, deliveryMode, coordinatorSessionId, coordinatorSessionKey, hasInBandUserMessage, preTurnMessageCount, historyDigest, rawMessageCount, rawHistoryDigest, currentPrompt, attempt + 1);
    }
    coordinator.clearSession({ sessionId: coordinatorSessionId, sessionKey: coordinatorSessionKey });
    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
    };
  }

  const frozenPrefix = buildFrozenPrefix({
    coreText: bundle.frozenCoreText,
    settledCheckpointBlock: checkpointState.settled ? checkpointState.block : null,
    memoryAddition,
  });

  coordinator.stageTurnTail({
    sessionId: coordinatorSessionId,
    sessionKey: coordinatorSessionKey,
    turnId: explicitTurnId,
    preTurnMessageCount,
    preTurnHistoryDigest: historyDigest,
    rawMessageCount,
    rawHistoryDigest,
    prompt: currentPrompt,
    hasPrompt: params.hasCurrentPrompt,
    frozenPrefix,
    partitionKey: bundle.partitionKey,
    dynamicTail: bundle.dynamicTail,
    estimatedTailTokens: bundle.estimatedTailTokens,
    pendingOneShotNotices: bundle.oneShotNotices,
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
  const factoryRec = params.defaultAgentId ? { agentId: params.defaultAgentId } : undefined;
  const paramKeyInvalid = params.sessionKey !== undefined && params.sessionKey !== null && typeof params.sessionKey !== 'string';
  const defaultKeyInvalid = params.defaultSessionKey !== undefined && params.defaultSessionKey !== null && typeof params.defaultSessionKey !== 'string';
  const validParamKey = typeof params.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : undefined;
  const validDefaultKey = typeof params.defaultSessionKey === 'string' && params.defaultSessionKey.trim() ? params.defaultSessionKey.trim() : undefined;
  const effectiveSessionKey = validParamKey ?? validDefaultKey;
  const coordinatorSessionId = typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : undefined;
  const coordinatorSessionKey = effectiveSessionKey;
  const scopeSessionKey = paramKeyInvalid
    ? (params.sessionKey as unknown as string)
    : (validParamKey ?? (defaultKeyInvalid ? (params.defaultSessionKey as unknown as string) : validDefaultKey));
  const scopeSignals = readScopeContextFromRecords(factoryRec, params.runtimeContext, params.scopeParams);
  let scope = classifySessionOwnerScope({
    sessionKey: scopeSessionKey,
    sessionId: params.sessionId,
    ...scopeSignals,
    policy: params.sessionScopePolicy,
  });
  if (
    scope.ownerBrainAllowed &&
    (defaultKeyInvalid ||
      (validDefaultKey && effectiveSessionKey && validDefaultKey.toLowerCase() !== effectiveSessionKey.toLowerCase()))
  ) {
    const factoryScope = classifySessionOwnerScope({
      sessionKey: defaultKeyInvalid ? (params.defaultSessionKey as unknown as string) : validDefaultKey,
      sessionId: params.sessionId,
      ...scopeSignals,
      policy: params.sessionScopePolicy,
    });
    if (!factoryScope.ownerBrainAllowed) scope = factoryScope;
  }

  if (!scope.ownerBrainAllowed) {
    params.tailCoordinator?.clearSession({ sessionId: coordinatorSessionId, sessionKey: coordinatorSessionKey });
    if (scope.reason === 'agent_excluded') {
      return {
        messages: params.messages,
        estimatedTokens: estimateMessageTokens(params.messages),
      };
    }
    const assembledMessages = params.foldMessages(params.messages, params.tokenBudget);
    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
    };
  }

  const mode: PromptCacheMode = resolvePromptCacheMode({ pluginMode: params.promptCacheMode });
  if (mode === 'tail_ephemeral' && params.tailCoordinator && (coordinatorSessionId || coordinatorSessionKey)) {
    const explicitTurnId = extractExplicitTurnId({
      turnId: params.turnId,
      runtimeContext: params.runtimeContext,
      messages: params.effectiveMessages,
    });
    const trailingUserMessage =
      params.messages.length > 0 && params.messages[params.messages.length - 1]?.role === 'user';
    const hasInBandUserMessage =
      Boolean(params.includesCurrentPrompt) || (!params.hasCurrentPrompt && trailingUserMessage);
    const preTurnMessages = hasInBandUserMessage ? params.messages.slice(0, -1) : params.messages;
    const preTurnMessageCount = preTurnMessages.length;
    const historyDigest = computePreTurnHistoryDigest(preTurnMessages);
    const rawMessageCount = params.messages.length;
    const rawHistoryDigest = computeRawTranscriptDigest(params.messages);
    const currentPrompt = resolveCurrentPromptText(params);
    const currentMode = params.tailCoordinator.effectiveMode({
      sessionId: coordinatorSessionId,
      sessionKey: coordinatorSessionKey,
    });
    const preCheckPartitionKey =
      currentMode !== 'legacy'
        ? buildPreBuildPartition(params, scope, currentMode, coordinatorSessionId, coordinatorSessionKey).partitionKey
        : null;
    const preserved =
      preCheckPartitionKey !== null
        ? params.tailCoordinator.getPreservedMidTurnTail({
            sessionId: coordinatorSessionId,
            sessionKey: coordinatorSessionKey,
            turnId: explicitTurnId,
            hasPrompt: params.hasCurrentPrompt,
            hasInBandUserMessage,
            messageCount: preTurnMessageCount,
            historyDigest,
            rawMessageCount,
            rawHistoryDigest,
            partitionKey: preCheckPartitionKey,
          })
        : null;
    const deliveryMode = preserved
      ? currentMode
      : params.tailCoordinator.checkPreviousTurnLiveness(
        { sessionId: coordinatorSessionId, sessionKey: coordinatorSessionKey },
        explicitTurnId,
        {
          hasPrompt: params.hasCurrentPrompt,
          messageCount: preTurnMessageCount,
          historyDigest,
          rawMessageCount,
          rawHistoryDigest,
          prompt: currentPrompt,
        },
      );
    if (deliveryMode !== 'legacy') {
      return assembleTailEphemeral(
        params,
        scope,
        deliveryMode,
        coordinatorSessionId,
        coordinatorSessionKey,
        hasInBandUserMessage,
        preTurnMessageCount,
        historyDigest,
        rawMessageCount,
        rawHistoryDigest,
        currentPrompt,
      );
    }
    params.tailCoordinator.clearSession({ sessionId: coordinatorSessionId, sessionKey: coordinatorSessionKey });
  }

  // Explicit legacy opt-out or automatic tail_ephemeral fallback when no hook channel is active.
  const buildLegacy = async (attempt: number): Promise<AssembleTurnResult> => {
    const wdVer = currentWithdrawalVersion();
    const contextBlock = params.buildLiveContextBlock();
    const checkpointState = params.checkpointSid
      ? await params.getCheckpointState(params.checkpointSid).catch(() => ({ block: null, settled: true }))
      : { block: null, settled: true };
    const memoryAddition = params.buildMemoryAddition();
    const reflexRes = await params.buildReflex(params.effectiveMessages);
    const assembledMessages = params.foldMessages(params.messages, params.tokenBudget);
    const coreParts = await params.buildCoreParts(assembledMessages, params.tokenBudget);
    if (currentWithdrawalVersion() !== wdVer) {
      if (attempt < 1) return buildLegacy(attempt + 1);
      return {
        messages: assembledMessages,
        estimatedTokens: estimateMessageTokens(assembledMessages),
      };
    }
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
  };
  return buildLegacy(0);
}
