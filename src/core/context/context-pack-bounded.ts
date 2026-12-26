import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
type OpNotice = Parameters<NonNullable<OperationContext['emitNotice']>>[0];
import type { ReadEligibility } from '../eligibility/policy.ts';
import type { DegradedStageEntry } from '../types.ts';
import type { EntityCard } from '../verbs/entity-card.ts';
import type { BriefView } from './proactive-brief.ts';
import type { AssembleTurnContextOpts, EntityFact, TurnContextFact, TurnContextResult } from './turn-context.ts';
import { NO_SOURCES } from '../source-id.ts';
import {
  callerAccessRecord,
  callerIsOwner,
  callerRelaxesPrivacy,
  privateFactSources,
  privateReadableSources,
  remotePrivacyRelaxed,
  scopedSchemaVersion,
  withCallerAccess,
} from '../search/private-visibility.ts';
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';
import {
  getTaggedRecordVisibility,
  isBoundedMemoryEnabled,
  isPreActionCheckEnabled,
  makeOpaqueUnknownResponse,
  peekBoundedMemoryEnabled,
  tagRecordVisibility,
  type BoundedMemoryCoverageFailure,
  type BoundedMemoryResponseV1,
} from '../memory-moment/contract.ts';
import { buildBoundedMemoryResponse } from '../memory-moment/bounded-response.ts';
import { probeProjectionReadiness } from '../search/projection-readiness.ts';

const SENTINEL_SOURCES = new Set<string>([NO_SOURCES, '__none__', '__denied__', '__all__']);

/**
 * Run a strict world-only push read with explicit CallerAccess isolation so
 * hidePrivate stays true even under GBRAIN_REMOTE_PRIVATE_PAGES=1 or
 * search.remote_private_pages=visible, and caller owner/private grants never bleed in.
 */
export function withStrictWorldAccess<T>(fn: () => T, nothingClosed = callerAccessRecord()?.nothingClosed === true): T {
  const schemaVersion = callerAccessRecord()?.remotePolicy?.schemaVersion ?? scopedSchemaVersion();
  return withCallerAccess(
    {
      identity: [],
      audience: null,
      audienceIdentities: [],
      actor: null,
      satisfiedRuleIds: [],
      liveFolderCoverage: true,
      nothingClosed,
      privateReadableSources: [],
      privateFactSources: [],
      hidePrivate: true,
      owner: false,
      strictScopedPrivacy: true,
      lineage: false,
      ownerReadsRestricted: false,
      audienceKindMembers: [],
      labelledOnly: false,
      applyRemoteReadPolicy: true,
      restricted: true,
      remotePolicy: {
        privacyRelaxed: false,
        restricted: true,
        ownerMember: null,
        ownerReadsRestricted: false,
        membersReadLineage: false,
        ...(schemaVersion !== undefined ? { schemaVersion } : {}),
      },
    },
    fn,
  );
}

export type StrictWorldReader = <T>(fn: () => T | Promise<T>) => Promise<T>;

/** withStrictWorldAccess for the reads of one pack or turn, which ask once whether a source is closed. */
export function strictWorldReader(engine: BrainEngine): StrictWorldReader {
  const nothingClosed = import('../belief/closed-sources.ts').then(m => m.noSourceIsClosed(engine), () => false);
  return async fn => withStrictWorldAccess(fn, await nothingClosed);
}

/** Preserve non-enumerable RECORD_VISIBILITY_SYM across object spreads. */
export function copyRecordVisibility<T extends object>(from: object, to: T): T {
  const v = getTaggedRecordVisibility(from);
  return v ? tagRecordVisibility(to, v) : to;
}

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
  project?: string | null;
  budgetTokens: number | null;
  droppedCount?: number;
  cards?: readonly EntityCard[];
  facts?: readonly TurnContextFact[];
  entityFacts?: readonly EntityFact[];
  brief?: BriefView | Record<string, unknown>;
  bufferedNotices?: readonly OpNotice[];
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
    if (requestedSources.length > 0 && (requestedSources.some((s) => !isRealSourceId(s)) || uniqueRequested.length === 0)) {
      return { unauthorized: true, allowedSources: [] };
    }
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
  const grant = auth.allowedSources;
  if (Array.isArray(grant)) {
    const realGrant = grant.filter(isRealSourceId);
    if (realGrant.length === 0) {
      return { unauthorized: true, allowedSources: [] };
    }
    const filtered = uniqueRequested.filter((s) => realGrant.includes(s));
    if (filtered.length === 0) return { unauthorized: true, allowedSources: [] };
    return { unauthorized: false, allowedSources: filtered };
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
  if (isRealSourceId(rawSourceId)) {
    const filtered = uniqueRequested.filter((s) => s === rawSourceId);
    if (filtered.length === 0) return { unauthorized: true, allowedSources: [] };
    return { unauthorized: false, allowedSources: filtered };
  }
  return { unauthorized: true, allowedSources: [] };
}

/**
 * Early pre-query authorization check for context_pack: when bounded_response is
 * enabled and the caller fails source/grant authorization, return bare opaque_unknown
 * BEFORE running any DB reads or emitting notices.
 */
export async function precheckPackBoundedAuth(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'auth' | 'localFederatedSourceIds'>,
  args: {
    protocolVersion: number | string;
    requestedSources: readonly string[];
    entities: readonly string[];
    budgetTokens: number | null;
  },
): Promise<Record<string, unknown> | null> {
  const enabled = await isBoundedMemoryEnabled(ctx.engine);
  if (!enabled) return null;
  const { unauthorized } = resolveAuthorizedPackSources(ctx, args.requestedSources);
  if (!unauthorized) return null;
  const budgets =
    args.budgetTokens !== null
      ? { max_added_tokens: Math.min(4096, Math.max(0, args.budgetTokens)) }
      : undefined;
  return {
    protocol_version: args.protocolVersion,
    entities: [...args.entities],
    cards: [],
    open_threads: [],
    facts: [],
    entity_facts: [],
    text: '',
    bounded_memory: makeOpaqueUnknownResponse({
      surface: 'context_pack_pull',
      budgets,
    }),
  };
}

/** Propagate per-record visibility tags from raw assembled records onto redacted clones. */
function propagatePackVisibilityTags(args: PackOpBoundedMemoryArgs): void {
  const cardVis = new Map<string, 'world' | 'private'>();
  for (const raw of args.res.cards ?? []) {
    const v = getTaggedRecordVisibility(raw);
    if (v) cardVis.set(`${raw.entity.source_id}:${raw.entity.slug}`, v);
  }
  for (const c of args.cards ?? []) {
    if (getTaggedRecordVisibility(c)) continue;
    const v = cardVis.get(`${c.entity.source_id}:${c.entity.slug}`);
    if (v) tagRecordVisibility(c, v);
  }
  const factVis = new Map<number, 'world' | 'private'>();
  for (const raw of args.res.facts ?? []) {
    const v = getTaggedRecordVisibility(raw);
    if (v) factVis.set(raw.id, v);
  }
  for (const f of args.facts ?? []) {
    if (getTaggedRecordVisibility(f)) continue;
    const v = factVis.get(f.id);
    if (v) tagRecordVisibility(f, v);
  }
  const efVis = new Map<number, 'world' | 'private'>();
  for (const raw of args.res.entityFacts ?? []) {
    const v = getTaggedRecordVisibility(raw);
    if (v) efVis.set(raw.id, v);
  }
  for (const ef of args.entityFacts ?? []) {
    if (getTaggedRecordVisibility(ef)) continue;
    const v = efVis.get(ef.id);
    if (v) tagRecordVisibility(ef, v);
  }
}

const PRIVACY_CHECK_TIMEOUT_MS = 25;
const PROJECTION_PROBE_TIMEOUT_MS = 150;
const PROJECTION_PROBE_TIMEOUT = Symbol('projection_probe_timeout');

async function isPrivacyWidenedForEngine(engine: BrainEngine, deadlineExpired = false): Promise<boolean> {
  if (
    callerIsOwner() ||
    callerRelaxesPrivacy() ||
    privateFactSources().length > 0 ||
    privateReadableSources().length > 0
  ) {
    return true;
  }
  if (deadlineExpired) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      remotePrivacyRelaxed(engine).catch(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), PRIVACY_CHECK_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function probePendingProjectionFailures(
  engine: BrainEngine,
  sources: readonly string[],
  excludePrivate: boolean,
  deadlineExpired: boolean,
  deadlineAtMs?: number | null,
  strictWorld = false,
): Promise<BoundedMemoryCoverageFailure[]> {
  if (deadlineExpired || sources.length === 0) return [];
  const eng = engine as unknown as {
    readProjectionReadiness?: unknown;
    executeRaw?: unknown;
  };
  if (typeof eng.readProjectionReadiness !== 'function' && typeof eng.executeRaw !== 'function') {
    return [];
  }
  const timeoutMs =
    typeof deadlineAtMs === 'number' && deadlineAtMs > 0
      ? Math.max(5, Math.min(PROJECTION_PROBE_TIMEOUT_MS, deadlineAtMs - Date.now()))
      : PROJECTION_PROBE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const runProbe = () =>
      probeProjectionReadiness(engine, { sourceIds: [...sources], excludePrivate: strictWorld ? true : excludePrivate });
    const probePromise = strictWorld ? withStrictWorldAccess(runProbe) : runProbe();
    const raced = await Promise.race([
      probePromise,
      new Promise<typeof PROJECTION_PROBE_TIMEOUT>((resolve) => {
        timer = setTimeout(() => resolve(PROJECTION_PROBE_TIMEOUT), timeoutMs);
        if (typeof timer === 'object' && timer !== null && 'unref' in timer && typeof (timer as NodeJS.Timeout).unref === 'function') {
          (timer as NodeJS.Timeout).unref();
        }
      }),
    ]);
    if (raced === PROJECTION_PROBE_TIMEOUT) {
      // silent-read-ok: discard late rejection from timed-out optional readiness probe
      probePromise.catch(() => {});
      return [
        {
          code: 'deadline_exceeded',
          stage: 'projection_readiness',
          reason: 'timeout',
          observable: true,
          affects_completeness: true,
        },
      ];
    }
    if (raced.status === 'projection_pending') {
      return [
        {
          code: 'projection_pending',
          stage: 'projection_readiness',
          reason: 'pending_projections',
          observable: true,
          affects_completeness: true,
        },
      ];
    }
    if (raced.status === 'unknown') {
      return [
        {
          code: 'stale_index',
          stage: 'projection_readiness',
          reason: 'readiness_unknown',
          observable: true,
          affects_completeness: true,
        },
      ];
    }
    return [];
  } catch (err) { // silent-read-ok: optional readiness probe errors (including Rust policy capability refusals) degrade coverage without aborting assembly
    return [
      {
        code: 'stale_index',
        stage: 'projection_readiness',
        reason: isEngineCapabilityRefusal(err) ? 'readiness_unsupported' : 'readiness_error',
        observable: true,
        affects_completeness: true,
      },
    ];
  } finally {
    if (timer) clearTimeout(timer);
  }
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

  propagatePackVisibilityTags(args);

  const [preActionCheckEnabled, engineWidened, projectionFailures] = await Promise.all([
    isPreActionCheckEnabled(ctx.engine),
    isPrivacyWidenedForEngine(ctx.engine, false),
    probePendingProjectionFailures(ctx.engine, allowedSources, !args.includePrivate, false),
  ]);
  const visibilityCeiling: 'world' | 'private' =
    ctx.remote === false && args.includePrivate === true ? 'private' : 'world';
  const elevatedPrivateRead =
    args.includePrivate === true ||
    engineWidened ||
    Boolean(ctx.auth?.privatePages?.sources?.length) ||
    Boolean(ctx.auth?.privateFacts?.sources?.length);

  const upstreamFailures: BoundedMemoryCoverageFailure[] = [
    ...(args.res.armFailures ?? []),
    ...(args.res.bounded_memory?.coverage.failures ?? []),
    ...projectionFailures,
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
    ...(args.project !== undefined ? { project: args.project } : {}),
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

/** Fail closed for context_pack pull when bounded_memory emits opaque_unknown: strip all legacy pack payload fields and suppress buffered notices. */
export async function finalizePackOpWithBoundedMemory<T extends Record<string, unknown>>(
  ctx: Pick<OperationContext, 'engine' | 'remote' | 'auth' | 'sessionId' | 'localFederatedSourceIds' | 'emitNotice'>,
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
  for (const n of args.bufferedNotices ?? []) {
    ctx.emitNotice?.(n);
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

async function resolveEnabledWithDeadline(
  engine: BrainEngine,
  explicitEnabled: boolean | undefined,
  deadlineExpired: boolean,
  bmFlagPromise?: Promise<boolean>,
): Promise<{ bmEnabled: boolean; preActionCheckEnabled: boolean }> {
  if (explicitEnabled === false) return { bmEnabled: false, preActionCheckEnabled: false };
  if (explicitEnabled === true) {
    return {
      bmEnabled: true,
      preActionCheckEnabled: deadlineExpired ? false : await isPreActionCheckEnabled(engine),
    };
  }
  if (deadlineExpired) {
    const peeked = peekBoundedMemoryEnabled(engine, undefined, { allowStale: true });
    if (peeked !== null) return { bmEnabled: peeked, preActionCheckEnabled: false };
    if (bmFlagPromise) {
      const settled = await Promise.race([
        bmFlagPromise.catch(() => false),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10)),
      ]);
      return { bmEnabled: settled, preActionCheckEnabled: false };
    }
    return { bmEnabled: false, preActionCheckEnabled: false };
  }
  const [bmEnabled, preActionCheckEnabled] = await Promise.all([
    bmFlagPromise ?? isBoundedMemoryEnabled(engine),
    isPreActionCheckEnabled(engine),
  ]);
  return { bmEnabled, preActionCheckEnabled };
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
    bmFlagPromise?: Promise<boolean>;
  },
): Promise<TurnContextResult> {
  if (opts.boundedMemory?.enabled === false) return baseResult;
  const deadlineExpired = meta.deadlineAt !== undefined && Date.now() >= meta.deadlineAt;
  const { bmEnabled, preActionCheckEnabled } = await resolveEnabledWithDeadline(
    engine,
    opts.boundedMemory?.enabled,
    deadlineExpired,
    meta.bmFlagPromise,
  );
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
  const [widenedPrivateRead, projectionFailures] = await Promise.all([
    isPrivacyWidenedForEngine(engine, deadlineExpired),
    probePendingProjectionFailures(engine, [opts.sourceId], true, deadlineExpired, meta.deadlineAt, true),
  ]);
  if (projectionFailures.length > 0) extraFailures.push(...projectionFailures);
  const bounded_memory = await buildBoundedMemoryResponse({
    surface: opts.boundedMemory?.surface ?? 'turn_context_ipc',
    sourceId: opts.sourceId,
    allowedSources: [opts.sourceId],
    visibilityCeiling: 'world',
    widenedPrivateRead,
    eligibility: meta.policy,
    sessionId: opts.sessionId,
    ...((opts.boundedMemory?.project ?? opts.project) !== undefined ? { project: opts.boundedMemory?.project ?? opts.project } : {}),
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
    bmFlagPromise?: Promise<boolean>;
  },
): Promise<TurnContextResult> {
  if (opts.boundedMemory?.enabled === false) return packResult;
  const deadlineExpired = meta.deadlineAt !== null && Date.now() >= meta.deadlineAt;
  const { bmEnabled, preActionCheckEnabled } = await resolveEnabledWithDeadline(
    engine,
    opts.boundedMemory?.enabled,
    deadlineExpired,
    meta.bmFlagPromise,
  );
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
  const [engineWidened, projectionFailures] = await Promise.all([
    isPrivacyWidenedForEngine(engine, deadlineExpired),
    probePendingProjectionFailures(engine, packAllowedSources, meta.remote, deadlineExpired, meta.deadlineAt, boundedSurface !== 'context_pack_pull'),
  ]);
  if (projectionFailures.length > 0) extraFailures.push(...projectionFailures);
  const widenedPrivateRead = !meta.remote || engineWidened;
  const bounded_memory = await buildBoundedMemoryResponse({
    surface: boundedSurface,
    sourceId: opts.sourceId,
    allowedSources: packAllowedSources,
    visibilityCeiling: !meta.remote && boundedSurface === 'context_pack_pull' ? 'private' : 'world',
    widenedPrivateRead,
    includeQuarantined: opts.includeQuarantined === true,
    eligibility: meta.policy,
    sessionId: opts.sessionId,
    ...((opts.boundedMemory?.project ?? opts.project) !== undefined ? { project: opts.boundedMemory?.project ?? opts.project } : {}),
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
