/**
 * Orchestrates ContextEngine.assemble() across the fail-closed session-scope
 * privacy gate, legacy vs tail-ephemeral frozen-prefix split, same-turn
 * TurnMemory memoization, and pre-folding dynamic-tail token budget accounting.
 */

import { isConfigTruthy, isEnvDisabled, loadConfigFileOnly } from '../config.ts';
import { estimateMessageTokens, type OpenClawCoreParts } from './openclaw-core.ts';
import type { ReflexBuildResult } from './reflex.ts';
import { formatEphemeralTurnTail } from './model-request-tail.ts';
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
  buildReflex: (effectiveMessages: AssembleAgentMessage[]) => Promise<ReflexBuildResult>;
  buildCoreParts: (messages: AssembleAgentMessage[], tokenBudget?: number) => Promise<OpenClawCoreParts>;
  readBackupNote: () => string | null;
  foldMessages: (messages: AssembleAgentMessage[], tokenBudget?: number) => AssembleAgentMessage[];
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

function itemAllowedForAssembleProject(item: BoundedMemoryResponseV1['items'][number], project?: string | null): boolean {
  const itemProject = typeof item.scope.project === 'string' && item.scope.project.trim() ? item.scope.project.trim() : null;
  if (item.scope.domain !== 'project' && itemProject === null) return true;
  const reqProject = typeof project === 'string' && project.trim() ? project.trim() : null;
  return Boolean(reqProject && itemProject && itemProject === reqProject);
}

async function sanitizeAssembleText(raw: string): Promise<string> {
  try {
    const [{ redactFindings }, { neutralizeForPrompt }] = await Promise.all([
      import('../secret-scan.ts'),
      import('../think/sanitize.ts'),
    ]);
    const redacted = redactFindings(raw, { highEntropy: true }).text;
    return neutralizeForPrompt(redacted).text.replace(/\s+/g, ' ').trim();
  } catch {
    return raw
      .replace(/[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }
}

async function enforceWorldOnlyAssembleBoundedMemory(
  res: BoundedMemoryResponseV1,
  project?: string | null,
): Promise<{ response: BoundedMemoryResponseV1; strippedPrivate: boolean }> {
  if (res.outcome === 'opaque_unknown') {
    return { response: makeOpaqueUnknownResponse({ surface: 'assemble_turn' }), strippedPrivate: false };
  }
  const hasDisallowedItem = res.items.some(
    (item) => item.scope.visibility !== 'world' || !itemAllowedForAssembleProject(item, project),
  );
  const ceilingViolated =
    res.access.visibility_ceiling !== 'world' || res.access.world_only_push_preserved === false;
  const rawWorldItems = res.items.filter(
    (item) => item.scope.visibility === 'world' && itemAllowedForAssembleProject(item, project),
  );
  const worldItems = await Promise.all(
    rawWorldItems.map(async (item) => ({
      ...item,
      claim: await sanitizeAssembleText(item.claim),
      source: {
        ...item.source,
        ...(typeof item.source.provenance === 'string'
          ? { provenance: await sanitizeAssembleText(item.source.provenance) }
          : {}),
      },
      reason_relevant: {
        ...item.reason_relevant,
        summary: await sanitizeAssembleText(item.reason_relevant.summary),
        ...(typeof item.reason_relevant.matched_cue === 'string'
          ? { matched_cue: await sanitizeAssembleText(item.reason_relevant.matched_cue) }
          : {}),
      },
    })),
  );
  if (!hasDisallowedItem && !ceilingViolated) {
    if (res.outcome !== 'items' || worldItems.length === 0) {
      return { response: res, strippedPrivate: false };
    }
    const safeTextBlock = renderEnvelopeSafeBoundedMemoryTextBlock(worldItems);
    return {
      strippedPrivate: false,
      response: {
        ...res,
        items: worldItems,
        text_block: safeTextBlock,
        budgets: {
          ...res.budgets,
          used_added_tokens: Math.ceil(safeTextBlock.length / 4),
        },
      },
    };
  }
  const safeReceiptHook = res.receipt_hook
    ? {
        ephemeral: res.receipt_hook.ephemeral,
        stage: 'selected' as const,
        ...(res.receipt_hook.turn_receipt_id !== undefined ? { turn_receipt_id: res.receipt_hook.turn_receipt_id } : {}),
        selected_item_ids: worldItems.map((item) => item.id),
        authorized_candidate_count: worldItems.length,
      }
    : undefined;
  if (worldItems.length === 0) {
    const hasFailures = Array.isArray(res.coverage?.failures) && res.coverage.failures.length > 0;
    return {
      strippedPrivate: true,
      response: {
        schema_version: res.schema_version,
        surface: 'assemble_turn',
        outcome: hasFailures ? 'degraded_empty' : 'silent',
        provenance_envelope: res.provenance_envelope,
        silence_reason: hasFailures ? null : 'no_authorized_candidates',
        access: {
          outcome: 'authorized',
          visibility_ceiling: 'world',
          fail_closed: true,
          world_only_push_preserved: true,
        },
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
    strippedPrivate: true,
    response: {
      schema_version: res.schema_version,
      surface: 'assemble_turn',
      outcome: 'items',
      provenance_envelope: res.provenance_envelope,
      silence_reason: null,
      access: {
        outcome: 'authorized',
        visibility_ceiling: 'world',
        fail_closed: true,
        world_only_push_preserved: true,
      },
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

export async function assembleTurn(params: AssembleTurnParams): Promise<AssembleTurnResult> {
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

  const mode: PromptCacheMode = resolvePromptCacheMode({ pluginMode: params.promptCacheMode });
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
