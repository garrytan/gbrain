import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import type { DegradedStageEntry } from '../types.ts';
import type { EntityCard } from '../verbs/entity-card.ts';
import type { BriefView } from './proactive-brief.ts';
import type { AssembleTurnContextOpts, EntityFact, TurnContextFact, TurnContextResult } from './turn-context.ts';
import { NO_SOURCES } from '../source-id.ts';
import { callerIsOwner } from '../search/private-visibility.ts';
import {
  isBoundedMemoryEnabled,
  isPreActionCheckEnabled,
  makeOpaqueUnknownResponse,
  peekBoundedMemoryEnabled,
  type BoundedMemoryCoverageFailure,
  type BoundedMemoryResponseV1,
} from '../memory-moment/contract.ts';
import { buildBoundedMemoryResponse } from '../memory-moment/bounded-response.ts';

const SENTINEL_SOURCES = new Set<string>([NO_SOURCES, '__none__', '__denied__', '__all__']);

function isRealSourceId(s: unknown): s is string {
  return typeof s === 'string' && s.trim().length > 0 && !SENTINEL_SOURCES.has(s.trim());
}

export interface PackOpBoundedMemoryArgs {
  res: TurnContextResult;
  sourceId: string;
  allowedSources: readonly string[];
  refSources?: readonly string[];
  entities: readonly string[];
  includePrivate: boolean;
  includeQuarantined?: boolean;
  eligibility: ReadEligibility;
  budgetTokens: number | null;
  droppedCount?: number;
  cards?: readonly EntityCard[];
  facts?: readonly TurnContextFact[];
  entityFacts?: readonly EntityFact[];
  brief?: BriefView | Record<string, unknown>;
}

export function resolveAuthorizedPackSources(
  ctx: Pick<OperationContext, 'remote' | 'auth' | 'localFederatedSourceIds'>,
  requestedSources: readonly string[],
): { unauthorized: boolean; allowedSources: string[] } {
  const uniqueRequested = [...new Set(requestedSources.filter(isRealSourceId))];
  if (ctx.remote === false) {
    return { unauthorized: false, allowedSources: uniqueRequested };
  }
  const auth = ctx.auth;
  if (!auth) {
    return { unauthorized: false, allowedSources: uniqueRequested };
  }
  const authAny = auth as unknown as Record<string, unknown>;
  if (
    auth.grantProjectionDegraded === true ||
    authAny.fenceProjectionDegraded === true ||
    authAny.sourceActive === false
  ) {
    return { unauthorized: true, allowedSources: [] };
  }
  const rawSourceId = typeof auth.sourceId === 'string' ? auth.sourceId.trim() : '';
  if (rawSourceId && SENTINEL_SOURCES.has(rawSourceId)) {
    return { unauthorized: true, allowedSources: [] };
  }
  if (auth.hasSourceGrant === false) {
    const floor = new Set<string>([
      ...(isRealSourceId(rawSourceId) ? [rawSourceId] : ['default']),
      ...((ctx.localFederatedSourceIds ?? []).filter(isRealSourceId)),
    ]);
    const filtered = uniqueRequested.filter((s) => floor.has(s));
    if (filtered.length === 0) return { unauthorized: true, allowedSources: [] };
    return { unauthorized: false, allowedSources: filtered };
  }
  const grant = auth.allowedSources;
  if (Array.isArray(grant)) {
    const realGrant = grant.filter(isRealSourceId);
    if (realGrant.length > 0) {
      const filtered = uniqueRequested.filter((s) => realGrant.includes(s));
      if (filtered.length === 0) return { unauthorized: true, allowedSources: [] };
      return { unauthorized: false, allowedSources: filtered };
    }
    if (auth.hasSourceGrant === true || !isRealSourceId(rawSourceId)) {
      return { unauthorized: true, allowedSources: [] };
    }
    const filtered = uniqueRequested.filter((s) => s === rawSourceId);
    if (filtered.length === 0) return { unauthorized: true, allowedSources: [] };
    return { unauthorized: false, allowedSources: filtered };
  }
  if (isRealSourceId(rawSourceId)) {
    const filtered = uniqueRequested.filter((s) => s === rawSourceId);
    if (filtered.length === 0) return { unauthorized: true, allowedSources: [] };
    return { unauthorized: false, allowedSources: filtered };
  }
  return { unauthorized: true, allowedSources: [] };
}

export async function boundedMemoryFieldForPackOp(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'auth' | 'sessionId' | 'localFederatedSourceIds'>,
  args: PackOpBoundedMemoryArgs,
): Promise<{ bounded_memory?: BoundedMemoryResponseV1 }> {
  const enabled = await isBoundedMemoryEnabled(ctx.engine);
  if (!enabled) return {};

  const requestedSources = [...args.allowedSources, ...(args.refSources ?? [])];
  const { unauthorized, allowedSources } = resolveAuthorizedPackSources(ctx, requestedSources);

  const budgets =
    args.budgetTokens !== null
      ? { max_added_tokens: Math.min(4096, Math.max(0, args.budgetTokens)) }
      : undefined;

  if (unauthorized) {
    return {
      bounded_memory: makeOpaqueUnknownResponse({
        surface: 'context_pack_pull',
        budgets,
      }),
    };
  }

  if (args.res.bounded_memory && args.res.bounded_memory.surface === 'context_pack_pull') {
    return { bounded_memory: args.res.bounded_memory };
  }

  const preActionCheckEnabled = await isPreActionCheckEnabled(ctx.engine);
  const visibilityCeiling: 'world' | 'private' =
    ctx.remote === false && args.includePrivate === true ? 'private' : 'world';
  const elevatedPrivateRead =
    args.includePrivate === true ||
    callerIsOwner() ||
    Boolean(ctx.auth?.privatePages?.sources?.length) ||
    Boolean(ctx.auth?.privateFacts?.sources?.length);

  const upstreamFailures: BoundedMemoryCoverageFailure[] = [
    ...(args.res.armFailures ?? []),
    ...(args.res.bounded_memory?.coverage.failures ?? []),
  ];
  if (typeof args.droppedCount === 'number' && args.droppedCount > 0) {
    upstreamFailures.push({
      code: 'budget_trimmed',
      stage: 'pack_budget',
      reason: 'budget',
      observable: true,
      affects_completeness: true,
    });
  }

  const authorizedFacts = allowedSources.includes(args.sourceId) ? (args.facts ?? args.res.facts) : [];

  const bounded = await buildBoundedMemoryResponse({
    surface: 'context_pack_pull',
    sourceId: args.sourceId,
    allowedSources,
    visibilityCeiling,
    widenedPrivateRead: elevatedPrivateRead,
    includeQuarantined: args.includeQuarantined === true,
    eligibility: args.eligibility,
    sessionId: ctx.sessionId,
    preActionCheckEnabled,
    budgets,
    entities: args.entities,
    cards: args.cards ?? args.res.cards,
    facts: authorizedFacts,
    entityFacts: args.entityFacts ?? args.res.entityFacts,
    brief: (args.brief && Array.isArray((args.brief as BriefView).items) ? (args.brief as BriefView) : args.res.brief),
    degradedReason: args.res.degradedReason,
    degradedStages: args.res.degradedStages,
    coverageFailures: upstreamFailures,
  });

  return { bounded_memory: bounded };
}

/** Fail closed for context_pack pull when bounded_memory emits opaque_unknown: strip all legacy pack payload fields. */
export async function finalizePackOpWithBoundedMemory<T extends Record<string, unknown>>(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'auth' | 'sessionId' | 'localFederatedSourceIds'>,
  base: T,
  args: PackOpBoundedMemoryArgs,
): Promise<Record<string, unknown>> {
  const bmField = await boundedMemoryFieldForPackOp(ctx, args);
  if (bmField.bounded_memory?.outcome === 'opaque_unknown') {
    return {
      protocol_version: base.protocol_version,
      entities: Array.isArray(base.entities) ? base.entities : [],
      cards: [],
      open_threads: [],
      facts: [],
      entity_facts: [],
      text: '',
      bounded_memory: bmField.bounded_memory,
    };
  }
  return { ...base, ...bmField };
}

export async function shortCircuitUnauthorizedTurn(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
  mode: 'turn' | 'pack',
): Promise<TurnContextResult> {
  const bm = opts.boundedMemory;
  const bmOn = bm?.enabled === false ? false : bm?.enabled === true ? true : await isBoundedMemoryEnabled(engine);
  const bounded_memory = bmOn
    ? makeOpaqueUnknownResponse({
        surface: bm?.surface ?? (mode === 'pack' ? 'context_pack_ipc' : 'turn_context_ipc'),
        budgets: bm?.budgets,
      })
    : undefined;
  return mode === 'pack'
    ? { text: '', pointers: [], factsCount: 0, cards: [], openThreads: [], facts: [], mode: 'pack', ...(bounded_memory ? { bounded_memory } : {}) }
    : { text: '', pointers: [], volunteered: [], factsCount: 0, ...(bounded_memory ? { bounded_memory } : {}) };
}

export async function attachTurnBoundedMemory(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
  baseResult: TurnContextResult,
  meta: {
    policy: ReadEligibility;
    startedAt: number;
    deadlineAt?: number;
    prompt?: string;
    facts: readonly TurnContextFact[];
    armFailures: readonly BoundedMemoryCoverageFailure[];
  },
): Promise<TurnContextResult> {
  if (opts.boundedMemory?.enabled === false) return baseResult;
  const deadlineExpired = meta.deadlineAt !== undefined && Date.now() >= meta.deadlineAt;
  let bmEnabled: boolean;
  let preActionCheckEnabled = false;
  if (opts.boundedMemory?.enabled === true) {
    bmEnabled = true;
    preActionCheckEnabled = deadlineExpired ? false : await isPreActionCheckEnabled(engine);
  } else if (deadlineExpired) {
    bmEnabled = peekBoundedMemoryEnabled(engine) === true;
  } else {
    [bmEnabled, preActionCheckEnabled] = await Promise.all([
      isBoundedMemoryEnabled(engine),
      isPreActionCheckEnabled(engine),
    ]);
  }
  if (!bmEnabled) return baseResult;
  const extraFailures: BoundedMemoryCoverageFailure[] = [
    ...meta.armFailures,
    ...(opts.boundedMemory?.coverageFailures ?? []),
  ];
  if (deadlineExpired) {
    extraFailures.push({
      code: 'deadline_exceeded',
      stage: 'turn_context_deadline',
      reason: 'timeout',
      observable: true,
      affects_completeness: true,
    });
  }
  const bounded_memory = await buildBoundedMemoryResponse({
    surface: opts.boundedMemory?.surface ?? 'turn_context_ipc',
    sourceId: opts.sourceId,
    allowedSources: [opts.sourceId],
    visibilityCeiling: 'world',
    eligibility: meta.policy,
    sessionId: opts.sessionId,
    asOf: opts.boundedMemory?.asOf,
    startedAtMs: meta.startedAt,
    deadlineAtMs: meta.deadlineAt,
    unauthorized: opts.boundedMemory?.unauthorized,
    pullOnlyClient: opts.boundedMemory?.pullOnlyClient,
    explicitOwnerRuleRemoval: opts.boundedMemory?.explicitOwnerRuleRemoval,
    preActionCheckEnabled,
    proposedAction: opts.boundedMemory?.proposedAction,
    preActionCheck: opts.boundedMemory?.preActionCheck,
    producers: opts.boundedMemory?.producers,
    coverageSource: opts.boundedMemory?.coverageSource,
    budgets: opts.boundedMemory?.budgets,
    prompt: meta.prompt,
    priorContextText: opts.priorContextText,
    pointers: baseResult.pointers,
    volunteered: baseResult.volunteered,
    facts: meta.facts,
    degradedReason: baseResult.degradedReason,
    coverageFailures: extraFailures,
  });
  if (bounded_memory.outcome === 'opaque_unknown') {
    return { text: '', pointers: [], volunteered: [], factsCount: 0, bounded_memory };
  }
  return { ...baseResult, bounded_memory };
}

export async function attachPackBoundedMemory(
  engine: BrainEngine,
  opts: AssembleTurnContextOpts,
  packResult: TurnContextResult,
  meta: {
    remote: boolean;
    sources: readonly string[];
    entities: readonly string[];
    policy: ReadEligibility;
    startedAt: number;
    deadlineAt: number | null;
    cards: readonly EntityCard[];
    facts: readonly TurnContextFact[];
    entityFacts: readonly EntityFact[];
    degradedReason?: string;
    degradedStages: readonly DegradedStageEntry[];
    armFailures: readonly BoundedMemoryCoverageFailure[];
  },
): Promise<TurnContextResult> {
  if (opts.boundedMemory?.enabled === false) return packResult;
  const deadlineExpired = meta.deadlineAt !== null && Date.now() >= meta.deadlineAt;
  let bmEnabled: boolean;
  let preActionCheckEnabled = false;
  if (opts.boundedMemory?.enabled === true) {
    bmEnabled = true;
    preActionCheckEnabled = deadlineExpired ? false : await isPreActionCheckEnabled(engine);
  } else if (deadlineExpired) {
    bmEnabled = peekBoundedMemoryEnabled(engine) === true;
  } else {
    [bmEnabled, preActionCheckEnabled] = await Promise.all([
      isBoundedMemoryEnabled(engine),
      isPreActionCheckEnabled(engine),
    ]);
  }
  if (!bmEnabled) return packResult;
  const boundedSurface = opts.boundedMemory?.surface ?? 'context_pack_ipc';
  const packAllowedSources = [...new Set([...meta.sources, ...(opts.entityRefs ?? []).map((r) => r.sourceId)])];
  const extraFailures: BoundedMemoryCoverageFailure[] = [
    ...meta.armFailures,
    ...(opts.boundedMemory?.coverageFailures ?? []),
  ];
  if (deadlineExpired) {
    extraFailures.push({
      code: 'deadline_exceeded',
      stage: 'context_pack_deadline',
      reason: 'timeout',
      observable: true,
      affects_completeness: true,
    });
  }
  const bounded_memory = await buildBoundedMemoryResponse({
    surface: boundedSurface,
    sourceId: opts.sourceId,
    allowedSources: packAllowedSources,
    visibilityCeiling: !meta.remote && boundedSurface === 'context_pack_pull' ? 'private' : 'world',
    widenedPrivateRead: !meta.remote || callerIsOwner(),
    includeQuarantined: opts.includeQuarantined === true,
    eligibility: meta.policy,
    sessionId: opts.sessionId,
    asOf: opts.boundedMemory?.asOf,
    startedAtMs: meta.startedAt,
    deadlineAtMs: meta.deadlineAt ?? undefined,
    unauthorized: opts.boundedMemory?.unauthorized,
    pullOnlyClient: opts.boundedMemory?.pullOnlyClient,
    explicitOwnerRuleRemoval: opts.boundedMemory?.explicitOwnerRuleRemoval,
    preActionCheckEnabled,
    proposedAction: opts.boundedMemory?.proposedAction,
    preActionCheck: opts.boundedMemory?.preActionCheck,
    producers: opts.boundedMemory?.producers,
    coverageSource: opts.boundedMemory?.coverageSource,
    budgets: opts.boundedMemory?.budgets,
    entities: meta.entities,
    cards: meta.cards,
    facts: meta.facts,
    entityFacts: meta.entityFacts,
    degradedReason: meta.degradedReason,
    degradedStages: meta.degradedStages,
    coverageFailures: extraFailures,
  });
  if (bounded_memory.outcome === 'opaque_unknown') {
    return { text: '', pointers: [], factsCount: 0, cards: [], openThreads: [], facts: [], mode: 'pack', bounded_memory };
  }
  return { ...packResult, bounded_memory };
}
