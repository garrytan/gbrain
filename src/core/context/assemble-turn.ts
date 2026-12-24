/**
 * Orchestrates ContextEngine.assemble() across the fail-closed session-scope
 * privacy gate, legacy vs tail-ephemeral frozen-prefix split, same-turn
 * TurnMemory memoization, and pre-folding dynamic-tail token budget accounting.
 */

import { isConfigTruthy, isEnvDisabled, loadConfigFileOnly } from '../config.ts';
import { estimateMessageTokens, type OpenClawCoreParts } from './openclaw-core.ts';
import type { LocalReader } from './local-reader.ts';
import { shownPageKey, type ReflexBuildResult } from './reflex.ts';
import { formatEphemeralTurnTail } from './model-request-tail.ts';
import {
  dropRewritten, forgetAll, historyDigests, keptTokens, killPending, killThinking, placeKept, promptDigest, standing, takeOut,
  type KeptParts, type KeptSession, type KeptTurnStore, type PartName, type ShownPage,
} from './kept-turns.ts';
import { PROACTIVE_CONTEXT_VERIFICATION_CUE, TURN_CONTEXT_ENVELOPE } from './turn-context-envelope.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import {
  BOUNDED_MEMORY_FLAG_ENV,
  BOUNDED_MEMORY_SCHEMA_VERSION,
  makeOpaqueUnknownResponse,
  readMemoryMomentEnvRaw,
  renderEnvelopeSafeBoundedMemoryTextBlock,
  resolveBudgets,
  type BoundedMemoryResponseV1,
} from '../memory-moment/contract-envelope.ts';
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
  boundedMemory?: BoundedMemoryResponseV1;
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
  buildReflex: (effectiveMessages: AssembleAgentMessage[], shownSlugs?: readonly string[]) => Promise<ReflexBuildResult>;
  buildCoreParts: (messages: AssembleAgentMessage[], tokenBudget?: number, recheckAtRisk?: boolean) => Promise<OpenClawCoreParts>;
  /** Makes sure something can answer for a PGLite brain before the question reads it. */
  localReader?: LocalReader;
  keptTurns?: KeptTurnStore;
  /** The host sends the returned messages to Claude: each turn's context then stays in its place (kept-turns.ts). */
  keepTurns?: boolean;
  pagesStillShown?: (pages: readonly ShownPage[]) => Promise<Map<string, ShownPage> | null>;
  warn?: (message: string) => void;
  readBackupNote: () => string | null;
  foldMessages: (messages: AssembleAgentMessage[], tokenBudget?: number) => AssembleAgentMessage[];
  /** Removes text of reference libraries this host can no longer read; runs before anything else sees the messages. */
  removeLostLibraryText?: (sessionId: string | null, lists: AssembleAgentMessage[][]) => Promise<AssembleAgentMessage[][]>;
  boundedMemory?: {
    enabled?: boolean;
    project?: string | null;
    buildBoundedMemory?: (ctx?: { project?: string | null }) => Promise<BoundedMemoryResponseV1 | null>;
  };
}

export interface AssembleTurnResult {
  messages: AssembleAgentMessage[];
  estimatedTokens: number;
  systemPromptAddition?: string;
  bounded_memory?: BoundedMemoryResponseV1;
}



export function resolveContextEngineBoundedMemory(
  configured: AssembleTurnParams['boundedMemory'],
): AssembleTurnParams['boundedMemory'] {
  const raw = readMemoryMomentEnvRaw(BOUNDED_MEMORY_FLAG_ENV);
  const envExplicit =
    typeof raw === 'string' && raw.trim() !== ''
      ? (!isEnvDisabled(raw) && isConfigTruthy(raw))
      : null;
  if (envExplicit === false) return { enabled: false };
  if (configured) {
    if (configured.enabled === undefined && envExplicit === true) {
      return { ...configured, enabled: true };
    }
    return configured;
  }
  if (envExplicit !== true) return undefined;
  return { enabled: true };
}

function makeDegradedAssembleBoundedMemory(
  stage: string = 'assemble_turn_bounded_memory',
  code: 'store_unavailable' | 'deadline_exceeded' = 'store_unavailable',
): BoundedMemoryResponseV1 {
  const baseBudgets = resolveBudgets('assemble_turn');
  return {
    schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
    surface: 'assemble_turn',
    outcome: 'degraded_empty',
    provenance_envelope: TURN_CONTEXT_ENVELOPE,
    silence_reason: null,
    access: {
      outcome: 'authorized',
      visibility_ceiling: 'world',
      fail_closed: true,
      world_only_push_preserved: true,
    },
    coverage: {
      status: 'degraded',
      empty_means_never_told: false,
      failures: [
        {
          code,
          stage,
          reason: 'provider_error',
          observable: true,
          affects_completeness: true,
        },
      ],
      freshness_as_of: new Date().toISOString(),
    },
    budgets: {
      ...baseBudgets,
      used_added_tokens: 0,
      used_optional_associations: 0,
      timed_out_optional_work: false,
    },
    items: [],
    text_block: '',
  };
}

function makeDefaultAssembleBoundedMemory(signals: {
  coreFailed: boolean;
  reflexDegraded: boolean;
  reflexHasText: boolean;
}): BoundedMemoryResponseV1 {
  const failures: BoundedMemoryResponseV1['coverage']['failures'] = [];
  if (signals.coreFailed) {
    failures.push({
      code: 'store_unavailable',
      stage: 'assemble_turn_core',
      reason: 'provider_error',
      observable: true,
      affects_completeness: true,
    });
  }
  if (signals.reflexDegraded) {
    failures.push({
      code: 'store_unavailable',
      stage: 'assemble_turn_reflex',
      reason: 'provider_error',
      observable: true,
      affects_completeness: true,
    });
  }

  const baseBudgets = resolveBudgets('assemble_turn');
  const degraded = failures.length > 0;
  return {
    schema_version: BOUNDED_MEMORY_SCHEMA_VERSION,
    surface: 'assemble_turn',
    outcome: degraded ? 'degraded_empty' : 'silent',
    provenance_envelope: TURN_CONTEXT_ENVELOPE,
    silence_reason: degraded ? null : 'no_authorized_candidates',
    access: {
      outcome: 'authorized',
      visibility_ceiling: 'world',
      fail_closed: true,
      world_only_push_preserved: true,
    },
    coverage: {
      status: degraded ? 'degraded' : 'complete',
      empty_means_never_told: false,
      failures,
      freshness_as_of: new Date().toISOString(),
    },
    budgets: {
      ...baseBudgets,
      used_added_tokens: 0,
      used_optional_associations: 0,
      timed_out_optional_work: false,
    },
    items: [],
    text_block: '',
  };
}

async function enforceWorldOnlyAssembleBoundedMemory(
  res: BoundedMemoryResponseV1,
  project?: string | null,
): Promise<{ response: BoundedMemoryResponseV1; strippedPrivate: boolean }> {
  if (res.outcome === 'opaque_unknown') {
    return { response: makeOpaqueUnknownResponse({ surface: 'assemble_turn' }), strippedPrivate: false };
  }
  const ceilingViolated =
    res.access.visibility_ceiling !== 'world' || res.access.world_only_push_preserved === false;
  const rawItems = Array.isArray(res.items) ? res.items : [];
  const { sanitizeBoundedMemoryItem } = await import('../memory-moment/contract.ts');
  const worldItems: BoundedMemoryResponseV1['items'] = [];
  let droppedItem = false;
  for (const item of rawItems) {
    const clean = sanitizeBoundedMemoryItem(item, {
      visibilityCeiling: 'world',
      includeQuarantined: false,
      project,
    });
    if (clean) worldItems.push(clean);
    else droppedItem = true;
  }
  const stripped = droppedItem || ceilingViolated;
  const safeReceiptHook = res.receipt_hook
    ? {
        ephemeral: res.receipt_hook.ephemeral,
        stage: 'selected' as const,
        ...(res.receipt_hook.turn_receipt_id !== undefined ? { turn_receipt_id: res.receipt_hook.turn_receipt_id } : {}),
        selected_item_ids: res.outcome === 'items' ? worldItems.map((item) => item.id) : [],
        authorized_candidate_count: res.outcome === 'items' ? worldItems.length : 0,
      }
    : undefined;
  const worldAccess = {
    outcome: 'authorized' as const,
    visibility_ceiling: 'world' as const,
    fail_closed: true as const,
    world_only_push_preserved: true as const,
  };
  if (res.outcome !== 'items') {
    return {
      strippedPrivate: stripped || rawItems.length > 0 || Boolean(res.text_block),
      response: {
        ...res,
        surface: 'assemble_turn',
        access: worldAccess,
        budgets: {
          ...res.budgets,
          used_added_tokens: 0,
          used_optional_associations: 0,
        },
        items: [],
        text_block: '',
        ...(safeReceiptHook ? { receipt_hook: safeReceiptHook } : {}),
      },
    };
  }
  if (worldItems.length === 0) {
    const hasFailures = Array.isArray(res.coverage?.failures) && res.coverage.failures.length > 0;
    return {
      strippedPrivate: stripped,
      response: {
        schema_version: res.schema_version,
        surface: 'assemble_turn',
        outcome: hasFailures ? 'degraded_empty' : 'silent',
        provenance_envelope: res.provenance_envelope,
        silence_reason: hasFailures ? null : 'no_authorized_candidates',
        access: worldAccess,
        coverage: hasFailures ? { ...res.coverage, status: 'degraded' } : res.coverage,
        budgets: {
          ...res.budgets,
          used_added_tokens: 0,
          used_optional_associations: 0,
        },
        items: [],
        text_block: '',
        ...(safeReceiptHook ? { receipt_hook: safeReceiptHook } : {}),
      },
    };
  }
  const safeTextBlock = renderEnvelopeSafeBoundedMemoryTextBlock(worldItems);
  const usedOptional = worldItems.filter((item) => item.selection_signals?.is_optional_association === true).length;
  return {
    strippedPrivate: stripped,
    response: {
      schema_version: res.schema_version,
      surface: 'assemble_turn',
      outcome: 'items',
      provenance_envelope: res.provenance_envelope,
      silence_reason: null,
      access: worldAccess,
      coverage: res.coverage,
      budgets: {
        ...res.budgets,
        used_added_tokens: Math.ceil(safeTextBlock.length / 4),
        used_optional_associations: usedOptional,
      },
      items: worldItems,
      text_block: safeTextBlock,
      ...(safeReceiptHook ? { receipt_hook: safeReceiptHook } : {}),
    },
  };
}

function isWorldSafeBoundedMemoryText(
  bm: BoundedMemoryResponseV1 | null,
): bm is BoundedMemoryResponseV1 & { text_block: string } {
  if (!bm || bm.outcome !== 'items' || bm.items.length === 0 || typeof bm.text_block !== 'string' || !bm.text_block) {
    return false;
  }
  if (bm.access.outcome !== 'authorized') return false;
  if (bm.access.visibility_ceiling !== 'world' || !bm.access.world_only_push_preserved) return false;
  return bm.items.every((item) => item.scope.visibility === 'world');
}

function isBoundedMemoryCacheable(bm: BoundedMemoryResponseV1 | null): boolean {
  if (!bm) return true;
  if (bm.outcome === 'opaque_unknown') return false;
  if (bm.access.visibility_ceiling !== 'world' || bm.access.world_only_push_preserved === false) return false;
  if (bm.items.some((item) => item.scope.visibility !== 'world')) return false;
  if (bm.coverage.status === 'complete') return true;
  return (
    bm.coverage.status === 'partial' &&
    bm.coverage.failures.length > 0 &&
    bm.coverage.failures.every((f) => f.code === 'budget_trimmed')
  );
}

async function resolveAssembleBoundedMemory(
  opts: AssembleTurnParams['boundedMemory'],
  signals: { coreFailed: boolean; reflexDegraded: boolean; reflexHasText: boolean },
): Promise<{ response: BoundedMemoryResponseV1 | null; failed: boolean }> {
  if (opts?.enabled !== true) {
    return { response: null, failed: false };
  }
  if (!opts.buildBoundedMemory) {
    const res = makeDefaultAssembleBoundedMemory(signals);
    return { response: res, failed: res.outcome === 'degraded_empty' };
  }
  try {
    const normalizedProject = typeof opts.project === 'string' && opts.project.trim() ? opts.project.trim() : null;
    const raw = await opts.buildBoundedMemory({ project: normalizedProject });
    if (!raw) return { response: null, failed: false };
    const { response, strippedPrivate } = await enforceWorldOnlyAssembleBoundedMemory(raw, normalizedProject);
    return { response, failed: strippedPrivate };
  } catch (err) { // silent-read-ok: assemble_turn surfaces bounded_memory failure as observable degraded_empty
    rethrowCapabilityRefusal(err);
    return { response: makeDegradedAssembleBoundedMemory(), failed: true };
  }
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

function buildPreBuildPartition(
  params: AssembleTurnParams,
  scope: { sessionClass: string; agentId: string | null },
  deliveryMode: EphemeralDeliveryMode,
): {
  sessionPartitionId: string;
  withdrawalVersion: number;
  knownCoreId: string | null;
  fileConfig: ReturnType<typeof loadConfigFileOnly>;
  brainPartition: ReturnType<typeof deriveTurnMemoryBrainPartition>;
  partition: TurnMemoryPartition;
  partitionKey: string;
} {
  const sessionPartitionId = params.checkpointSid ?? (params.sessionKey?.trim() || params.sessionId || 'default');
  const withdrawalVersion = currentWithdrawalVersion();
  const knownCoreId = params.lastCoreIdentityBySession.get(sessionPartitionId) ?? null;
  const fileConfig = loadConfigFileOnly();
  const brainPartition = deriveTurnMemoryBrainPartition({
    workspaceDir: params.workspaceDir,
    coreIdentity: knownCoreId,
    config: fileConfig,
  });
  const bmProjTag = typeof params.boundedMemory?.project === 'string' && params.boundedMemory.project.trim() ? `:p=${encodeURIComponent(params.boundedMemory.project.trim())}` : '';
  const bmFlagTag = params.boundedMemory?.enabled === true ? `:bm1${bmProjTag}` : ':bm0';
  const partition: TurnMemoryPartition = {
    brainId: brainPartition.brainId,
    sourceIncarnation: brainPartition.sourceIncarnation,
    readerScope: `owner:${scope.sessionClass}:${scope.agentId ?? 'default'}`,
    surface: (deliveryMode === 'model_request' ? 'openclaw-model-request' : 'openclaw-prompt-build') + bmFlagTag,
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
  } = buildPreBuildPartition(params, scope, deliveryMode);

  const preserved = coordinator.getPreservedMidTurnTail({
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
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
    coordinator.armPreservedRetryRebind({ sessionId: params.sessionId, sessionKey: params.sessionKey });
    const foldingBudget =
      params.tokenBudget !== undefined ? Math.max(1, params.tokenBudget - preserved.estimatedTailTokens) : undefined;
    const assembledMessages = params.foldMessages(params.messages, foldingBudget);
    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
      ...(preserved.frozenPrefix ? { systemPromptAddition: preserved.frozenPrefix } : {}),
      ...(params.boundedMemory?.enabled === true && preserved.boundedMemory
        ? { bounded_memory: preserved.boundedMemory as BoundedMemoryResponseV1 }
        : {}),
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
      const bmResolved = await resolveAssembleBoundedMemory(params.boundedMemory, {
        coreFailed: coreParts.failed,
        reflexDegraded: Boolean(reflexRes.degraded),
        reflexHasText: Boolean(reflexRes.text?.trim()),
      });
      const boundedMemory = bmResolved.response;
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
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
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
      if (isWorldSafeBoundedMemoryText(boundedMemory)) dynamicParts.push(boundedMemory.text_block);
      if (
        Boolean(reflexRes.text?.trim()) &&
        !dynamicParts.some((part) => part.includes(PROACTIVE_CONTEXT_VERIFICATION_CUE))
      ) {
        dynamicParts.push(PROACTIVE_CONTEXT_VERIFICATION_CUE);
      }

      const dynamicTail = dynamicParts.join('\n\n');
      const estimatedTailTokens = estimateWrappedTailTokens(dynamicTail);
      const coreIdChanged = Boolean(coreParts.identity && knownCoreId && coreParts.identity !== knownCoreId);
      if (boundedMemory?.outcome !== 'opaque_unknown') {
        recordCoreIdentity(params.lastCoreIdentityBySession, sessionPartitionId, coreParts.identity);
      }

      const cacheable =
        !params.hasHostResolver &&
        !coreParts.failed &&
        !reflexRes.degraded &&
        !checkpointState.pending &&
        !coreIdChanged &&
        !bmResolved.failed &&
        isBoundedMemoryCacheable(boundedMemory);

      return {
        value: {
          frozenCoreText: coreParts.coreText,
          coreIdentity: coreParts.identity,
          dynamicTail,
          estimatedTailTokens,
          oneShotNotices: mergedOneShotNotices,
          partitionKey,
          ...(boundedMemory ? { boundedMemory } : {}),
        },
        cacheable,
        resolvedPartition,
      };
    },
  });

  if (bundle.boundedMemory?.outcome === 'opaque_unknown') {
    coordinator.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
    const opaqueMessages = params.foldMessages(params.messages, params.tokenBudget);
    return {
      messages: opaqueMessages,
      estimatedTokens: estimateMessageTokens(opaqueMessages),
      bounded_memory: makeOpaqueUnknownResponse({ surface: 'assemble_turn' }),
    };
  }

  const foldingBudget =
    params.tokenBudget !== undefined ? Math.max(1, params.tokenBudget - bundle.estimatedTailTokens) : undefined;
  const assembledMessages = params.foldMessages(params.messages, foldingBudget);

  // If a same-process fact withdrawal/purge committed mid-assembly, rebuild
  // once under the new withdrawalVersion; if it races a second time, fail closed
  // by omitting private additions and not staging stale content.
  if (currentWithdrawalVersion() !== withdrawalVersion) {
    if (attempt < 1) {
      return assembleTailEphemeral(params, scope, deliveryMode, hasInBandUserMessage, preTurnMessageCount, historyDigest, rawMessageCount, rawHistoryDigest, currentPrompt, attempt + 1);
    }
    coordinator.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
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
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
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
    ...(bundle.boundedMemory ? { boundedMemory: bundle.boundedMemory } : {}),
  });
  return {
    messages: assembledMessages,
    estimatedTokens: estimateMessageTokens(assembledMessages),
    ...(frozenPrefix ? { systemPromptAddition: frozenPrefix } : {}),
    ...(bundle.boundedMemory ? { bounded_memory: bundle.boundedMemory } : {}),
  };
}

/** After this many additions the newest core memory moves into the system prompt again, so copies don't pile up. */
const MAX_CORE_UPDATES = 3;

/** By session id alone, so a chat that comes back under another session key is still the same chat. */
const keptSessionKey = (p: AssembleTurnParams) => `${p.workspaceDir}\0${p.sessionId || p.sessionKey || ''}`;

/** True when every line of the old core memory is still in the new one; the size in its heading may change. */
function onlyAdds(before: string, after: string): boolean {
  const now = new Set(after.split('\n'));
  return before.split('\n').every((line) => now.has(line) || /\/[\d,]+ chars$/.test(line));
}

/**
 * Put the current core memory where the model will read it. Additions go into the chat and leave
 * earlier text alone. When something went away (an edit, a page made private or withdrawn), the
 * new version replaces every older one, together with the thinking that may repeat it.
 */
function settleCore(session: KeptSession, core: OpenClawCoreParts, digests: readonly string[]): string | undefined {
  const updates = session.turns.filter((t) => t.parts.core).length;
  const newest = standing(session, 'core') ?? session.core?.text;
  const sameTrust = core.identity !== null && core.identity === session.core?.identity;
  if (session.core && core.coreText === newest && (sameTrust || updates === 0)) {
    session.core.identity = core.identity;
    return undefined;
  }
  const adds = session.core !== null && sameTrust && onlyAdds(newest ?? '', core.coreText);
  if (adds && !session.running && session.turns.length > 0 && updates < MAX_CORE_UPDATES) return core.coreText;
  for (const t of session.turns) delete t.parts.core;
  if (session.core && !adds) killThinking(session, 0, digests);
  session.core = { text: core.coreText, identity: core.identity };
  return undefined;
}

/**
 * Check the brain text of earlier turns against what gbrain would show now. Text it would
 * no longer show is taken out for good; text it could not check is left out of this turn.
 * Returns the slugs whose pointers still stand before `at`, where a new question goes.
 */
function confirmKept(session: KeptSession, core: OpenClawCoreParts, shown: Map<string, ShownPage> | null, digests: readonly string[], at: number): { slugs: string[]; removed: number } {
  const unconfirmed = new Set<PartName>(core.failed ? ['core', 'atRisk'] : []);
  if (shown === null) unconfirmed.add('reflex');
  const slugs: string[] = [];
  let removed = 0;
  const remove = (turn: KeptSession['turns'][number], name: PartName) => { takeOut(session, turn, name, digests); removed++; };
  for (const turn of session.turns) {
    const sameTrust = turn.identity !== null && turn.identity === core.identity;
    if (turn.parts.atRisk && !core.failed && turn.parts.atRisk !== core.atRisk) remove(turn, 'atRisk');
    if (!turn.parts.reflex || shown === null) continue;
    const now = turn.pages.map((p) => shown.get(shownPageKey(p)));
    const edited = turn.pages.map((p, i) => now[i]?.synopsis !== p.synopsis);
    if (turn.pages.some((p, i) => !now[i] || now[i]!.trust_tier !== p.trust_tier)) remove(turn, 'reflex');
    // An edit leaves the older pointer standing as history. When trust also changed, the edit may be a withdrawal.
    else if (edited.includes(true) && core.failed) unconfirmed.add('reflex');
    else if (edited.includes(true) && !sameTrust) remove(turn, 'reflex');
    else if (turn.at < at) slugs.push(...turn.pages.filter((_, i) => !edited[i]).map((p) => p.slug));
  }
  session.unconfirmed = [...unconfirmed];
  return { slugs, removed };
}

/**
 * Claude on OpenClaw's embedded runner: this turn's context becomes its own message in front of
 * the question and stays there, so no later request changes what earlier thinking was based on.
 */
async function assembleKept(params: AssembleTurnParams, handedBack: boolean, attempt = 0): Promise<AssembleTurnResult> {
  const store = params.keptTurns!;
  const session = store.get(keptSessionKey(params));
  params.tailCoordinator?.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
  const version = currentWithdrawalVersion();
  const history = params.messages;
  const digests = historyDigests(history);
  const inBand = Boolean(params.includesCurrentPrompt) || (!params.hasCurrentPrompt && history[history.length - 1]?.role === 'user');
  const at = inBand ? history.length - 1 : history.length;
  const prompt = promptDigest(resolveCurrentPromptText(params));
  const last = session.turns[session.turns.length - 1];
  // Only a question that is being answered hands back what gbrain added; anything else comes from the clean transcript and is checked.
  const running = handedBack && (!(params.hasCurrentPrompt || inBand)
    || (last?.prompt === prompt && (last.at === at || history[history.length - 1]?.role === 'toolResult')));
  session.running = running;
  dropRewritten(session, digests);
  if (!running) killPending(session, digests);

  if (!running || !session.core || session.withdrawalVersion !== version) {
    const [core, shown] = await Promise.all([
      params.buildCoreParts(history, params.tokenBudget, session.turns.some((t) => t.parts.atRisk)),
      params.pagesStillShown?.(session.turns.flatMap((t) => t.pages)) ?? null,
    ]);
    const { slugs, removed } = confirmKept(session, core, shown, digests, at);
    if (!running) session.turns = session.turns.filter((t) => t.at < at);
    // A running turn is checked again only after a withdrawal here, so nothing unconfirmed of its own is sent either.
    if (running && last) for (const name of session.unconfirmed) if (last.parts[name]) takeOut(session, last, name, digests);
    if (removed) params.warn?.(`[gbrain] took ${removed} earlier context block(s) out of a running chat because the brain no longer shows them; Claude loses its thinking from there on once.`);
    const coreUpdate = core.failed ? undefined : settleCore(session, core, digests);
    const memoryAddition = params.buildMemoryAddition();
    session.systemText = [core.failed ? '' : session.core?.text, memoryAddition].filter(Boolean).join('\n\n');

    if (!running) {
      const checkpoint = params.checkpointSid ? (await params.getCheckpointState(params.checkpointSid).catch(() => null))?.block : null; // silent-read-ok: a checkpoint is optional; the older text of this chat still stands
      const liveContext = params.buildLiveContextBlock();
      const reflex = await params.buildReflex(params.effectiveMessages, slugs);
      const atRisk = core.atRisk && core.dynamicNotices.includes(core.atRisk) ? core.atRisk : undefined;
      const backupNote = params.readBackupNote();
      const notices = [...core.dynamicNotices.filter((n) => n !== atRisk), ...(backupNote ? [backupNote] : [])];
      const parts: KeptParts = {
        ...(liveContext !== standing(session, 'liveContext') ? { liveContext } : {}),
        ...(coreUpdate ? { core: coreUpdate } : {}),
        ...(notices.length ? { notices } : {}),
        ...(atRisk ? { atRisk } : {}),
        ...(checkpoint && checkpoint !== standing(session, 'checkpoint') ? { checkpoint } : {}),
        ...(reflex.text?.trim() ? { reflex: `${reflex.text}\n\n${PROACTIVE_CONTEXT_VERIFICATION_CUE}` } : {}),
      };
      session.turns.push({
        at, before: digests[at]!, prompt, createdAt: Date.now(), parts, pages: parts.reflex ? reflex.pages ?? [] : [], identity: core.identity,
      });
    }
    session.withdrawalVersion = version;
  }

  // A withdrawal or purge that landed meanwhile: check everything again once, then send no brain text at all.
  const raced = currentWithdrawalVersion() !== version;
  if (raced && attempt < 1) return assembleKept(params, handedBack, attempt + 1);
  if (raced) forgetAll(session, digests);
  const budget = params.tokenBudget !== undefined ? Math.max(1, params.tokenBudget - keptTokens(session)) : undefined;
  const messages = placeKept(store, session, params.foldMessages(history, budget));
  return {
    messages,
    estimatedTokens: estimateMessageTokens(messages),
    ...(session.systemText ? { systemPromptAddition: session.systemText } : {}),
  };
}

export async function assembleTurn(input: AssembleTurnParams): Promise<AssembleTurnResult> {
  let params = input;
  if (params.keptTurns) params = { ...params, messages: params.keptTurns.strip(params.messages), effectiveMessages: params.keptTurns.strip(params.effectiveMessages) };
  const handedBack = params.messages !== input.messages;
  if (params.removeLostLibraryText) {
    const [messages, effectiveMessages] = await params.removeLostLibraryText(params.checkpointSid, [params.messages, params.effectiveMessages]);
    params = { ...params, messages: messages!, effectiveMessages: effectiveMessages! };
  }
  const factoryRec = params.defaultAgentId ? { agentId: params.defaultAgentId } : undefined;
  const effectiveSessionKey =
    (typeof params.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : undefined)
    ?? (typeof params.defaultSessionKey === 'string' && params.defaultSessionKey.trim() ? params.defaultSessionKey.trim() : undefined);
  const scopeSignals = readScopeContextFromRecords(factoryRec, params.runtimeContext, params.scopeParams);
  let scope = classifySessionOwnerScope({
    sessionKey: effectiveSessionKey,
    sessionId: params.sessionId,
    ...scopeSignals,
    policy: params.sessionScopePolicy,
  });
  if (
    scope.ownerBrainAllowed &&
    params.defaultSessionKey &&
    effectiveSessionKey &&
    params.defaultSessionKey.trim().toLowerCase() !== effectiveSessionKey.toLowerCase()
  ) {
    const factoryScope = classifySessionOwnerScope({
      sessionKey: params.defaultSessionKey,
      sessionId: params.sessionId,
      ...scopeSignals,
      policy: params.sessionScopePolicy,
    });
    if (!factoryScope.ownerBrainAllowed) scope = factoryScope;
  }

  if (!scope.ownerBrainAllowed) {
    if (params.keptTurns) params = { ...params, messages: params.keptTurns.revoke(keptSessionKey(params), params.messages) };
    params.tailCoordinator?.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
    const opaqueField =
      params.boundedMemory?.enabled === true
        ? { bounded_memory: makeOpaqueUnknownResponse({ surface: 'assemble_turn' }) }
        : {};
    if (scope.reason === 'agent_excluded') {
      return {
        messages: params.messages,
        estimatedTokens: estimateMessageTokens(params.messages),
        ...opaqueField,
      };
    }
    const assembledMessages = params.foldMessages(params.messages, params.tokenBudget);
    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
      ...opaqueField,
    };
  }

  if (!params.hasHostResolver) await params.localReader?.ensure();
  const mode: PromptCacheMode = resolvePromptCacheMode({ pluginMode: params.promptCacheMode });
  // Bounded memory cannot be checked again later, so chats that use it keep the older delivery.
  if (mode === 'tail_ephemeral' && params.keptTurns && params.keepTurns && params.boundedMemory?.enabled !== true) return assembleKept(params, handedBack);
  if (mode === 'tail_ephemeral' && params.tailCoordinator) {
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
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
    });
    const preCheckPartitionKey =
      currentMode !== 'legacy' ? buildPreBuildPartition(params, scope, currentMode).partitionKey : null;
    const preserved =
      preCheckPartitionKey !== null
        ? params.tailCoordinator.getPreservedMidTurnTail({
            sessionId: params.sessionId,
            sessionKey: params.sessionKey,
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
        { sessionId: params.sessionId, sessionKey: params.sessionKey },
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
        hasInBandUserMessage,
        preTurnMessageCount,
        historyDigest,
        rawMessageCount,
        rawHistoryDigest,
        currentPrompt,
      );
    }
    params.tailCoordinator.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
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
    const bmResolved = await resolveAssembleBoundedMemory(params.boundedMemory, {
      coreFailed: coreParts.failed,
      reflexDegraded: Boolean(reflexRes.degraded),
      reflexHasText: Boolean(reflexRes.text?.trim()),
    });
    const boundedMemory = bmResolved.response;
    if (currentWithdrawalVersion() !== wdVer) {
      if (attempt < 1) return buildLegacy(attempt + 1);
      return {
        messages: assembledMessages,
        estimatedTokens: estimateMessageTokens(assembledMessages),
      };
    }
    if (boundedMemory?.outcome === 'opaque_unknown') {
      params.tailCoordinator?.clearSession({ sessionId: params.sessionId, sessionKey: params.sessionKey });
      return {
        messages: assembledMessages,
        estimatedTokens: estimateMessageTokens(assembledMessages),
        bounded_memory: makeOpaqueUnknownResponse({ surface: 'assemble_turn' }),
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
    if (isWorldSafeBoundedMemoryText(boundedMemory)) parts.push(boundedMemory.text_block);
    const backupNote = params.readBackupNote();
    if (backupNote) parts.push(backupNote);

    return {
      messages: assembledMessages,
      estimatedTokens: estimateMessageTokens(assembledMessages),
      systemPromptAddition: parts.join('\n\n'),
      ...(boundedMemory ? { bounded_memory: boundedMemory } : {}),
    };
  };
  return buildLegacy(0);
}
