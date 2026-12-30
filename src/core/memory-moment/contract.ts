import type { BrainEngine } from '../engine.ts';
import { isConfigTruthy, isEnvDisabled } from '../config.ts';
import { TURN_CONTEXT_ENVELOPE } from '../context/turn-context-envelope.ts';
import { applyRedaction, planRedaction, redactFindings, type EchoDictionary } from '../secret-scan.ts';
import { neutralizeForPrompt } from '../think/sanitize.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { admitsTrust, isTrustTier, type TrustTier } from '../trust/tier.ts';
import {
  BOUNDED_MEMORY_CLAIM_MAX_CHARS,
  BOUNDED_MEMORY_FLAG_ENV,
  BOUNDED_MEMORY_FLAG_KEY,
  PRE_ACTION_CHECK_FLAG_ENV,
  PRE_ACTION_CHECK_FLAG_KEY,
  SELECT_OR_SILENT_FLAG_ENV,
  SELECT_OR_SILENT_FLAG_KEY,
  readMemoryMomentEnvRaw,
  type BoundedMemoryItemKind,
  type BoundedMemoryItemV1,
  type BoundedMemoryProducer,
  type BoundedMemoryReceiptObserver,
  type CoverageSignalSource,
  type PreActionCheckHook,
} from './contract-envelope.ts';

export * from './contract-envelope.ts';

const FLAG_CACHE_TTL_MS = 5_000;
const FLAG_READ_TIMEOUT_MS = 50;
const FLAG_CACHE_SYM = Symbol('gbrain.memoryMomentFlagCache');
const FLAG_READ_TIMED_OUT = Symbol('gbrain.memoryMomentFlagReadTimedOut');
let flagCacheGeneration = 0;

interface EngineFlagCache {
  generation: number;
  entries: Record<string, { at: number; on: boolean }>;
  inflight: Record<string, Promise<boolean> | undefined>;
}

const VALID_ITEM_KINDS = new Set<BoundedMemoryItemKind>([
  'correction',
  'rule',
  'fact',
  'entity_pointer',
  'project_resume',
  'situation_analogy',
  'decision_record',
  'tentative_principle',
  'discovery',
  'proactive_brief',
]);

const TRUSTED_UNQUOTED_TIERS = new Set<TrustTier>([
  'user_confirmed',
  'operator_curated',
  'tool_observed',
]);

function parseEnvFlag(
  envKey: string,
  env?: Readonly<Record<string, string | undefined>>,
): boolean | null {
  const raw = readMemoryMomentEnvRaw(envKey, env);
  if (raw === undefined || raw.trim() === '') return null;
  if (isEnvDisabled(raw)) return false;
  return isConfigTruthy(raw);
}

function getEngineFlagCache(
  engine: Pick<BrainEngine, 'getConfig'> | null | undefined,
): EngineFlagCache | null {
  if (!engine) return null;
  const host = engine as unknown as Record<symbol, EngineFlagCache | undefined>;
  let cache = host[FLAG_CACHE_SYM];
  if (!cache || cache.generation !== flagCacheGeneration) {
    cache = { generation: flagCacheGeneration, entries: Object.create(null), inflight: Object.create(null) };
    host[FLAG_CACHE_SYM] = cache;
  }
  return cache;
}

const RECORD_VISIBILITY_SYM = Symbol.for('gbrain.memory_moment.record_visibility');

/** Attach non-enumerable symbol visibility provenance so adapters never guess visibility on widened reads. */
export function tagRecordVisibility<T extends object>(record: T, visibility: 'world' | 'private'): T {
  try {
    Object.defineProperty(record, RECORD_VISIBILITY_SYM, {
      value: visibility,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    // Frozen objects keep their original structure; adapters fall back to widenedPrivateRead.
  }
  return record;
}

export function getTaggedRecordVisibility(record: unknown): 'world' | 'private' | undefined {
  if (!record || typeof record !== 'object') return undefined;
  const v = (record as Record<symbol, unknown>)[RECORD_VISIBILITY_SYM];
  return v === 'world' || v === 'private' ? v : undefined;
}

/** Synchronous env/cache peek for expired-deadline IPC paths (zero DB I/O). */
export function peekBoundedMemoryEnabled(
  engine?: Pick<BrainEngine, 'getConfig'> | null,
  env?: Readonly<Record<string, string | undefined>>,
  opts?: { allowStale?: boolean },
): boolean | null {
  const envVal = parseEnvFlag(BOUNDED_MEMORY_FLAG_ENV, env);
  if (envVal !== null) return envVal;
  const cache = getEngineFlagCache(engine);
  if (!cache) return false;
  const hit = cache.entries[BOUNDED_MEMORY_FLAG_KEY];
  if (hit && (opts?.allowStale === true || Date.now() - hit.at < FLAG_CACHE_TTL_MS)) return hit.on;
  return null;
}

async function readFeatureFlag(
  engine: Pick<BrainEngine, 'getConfig'> | null | undefined,
  configKey: string,
  fetchRaw: () => Promise<string | null>,
  envKey: string,
  env?: Readonly<Record<string, string | undefined>>,
  opts: { onTimeout?: boolean } = {},
): Promise<boolean> {
  const envVal = parseEnvFlag(envKey, env);
  if (envVal !== null) return envVal;
  const cache = getEngineFlagCache(engine);
  if (!cache) return false;
  const hit = cache.entries[configKey];
  if (hit && Date.now() - hit.at < FLAG_CACHE_TTL_MS) return hit.on;
  const pending = cache.inflight[configKey];
  if (pending) return pending;

  const myGen = cache.generation;
  const startedAt = Date.now();
  let task!: Promise<boolean>;
  task = (async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<typeof FLAG_READ_TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(FLAG_READ_TIMED_OUT), FLAG_READ_TIMEOUT_MS);
      timer.unref?.();
    });
    const rawPromise = Promise.resolve().then(fetchRaw);
    try {
      const raw = await Promise.race([rawPromise, late]);
      if (raw === FLAG_READ_TIMED_OUT) {
        rawPromise.then(
          (lateRaw) => {
            const existing = cache.entries[configKey];
            if (cache.generation === myGen && (!existing || existing.at < startedAt)) {
              cache.entries[configKey] = { at: startedAt, on: isConfigTruthy(lateRaw) };
            }
          },
          () => {},
        );
        return opts.onTimeout ?? false;
      }
      const on = isConfigTruthy(raw);
      cache.entries[configKey] = { at: Date.now(), on };
      return on;
    } catch (err) { // silent-read-ok: a failed read is not a setting that was read as off
      rethrowCapabilityRefusal(err);
      return opts.onTimeout ?? false;
    } finally {
      if (timer) clearTimeout(timer);
      if (cache.inflight[configKey] === task) delete cache.inflight[configKey];
    }
  })();

  cache.inflight[configKey] = task;
  return task;
}

export function isBoundedMemoryEnabled(
  engine?: Pick<BrainEngine, 'getConfig'> | null,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  return readFeatureFlag(
    engine,
    BOUNDED_MEMORY_FLAG_KEY,
    () => engine!.getConfig(BOUNDED_MEMORY_FLAG_KEY),
    BOUNDED_MEMORY_FLAG_ENV,
    env,
  );
}

export function isPreActionCheckEnabled(
  engine?: Pick<BrainEngine, 'getConfig'> | null,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  return readFeatureFlag(
    engine,
    PRE_ACTION_CHECK_FLAG_KEY,
    () => engine!.getConfig(PRE_ACTION_CHECK_FLAG_KEY),
    PRE_ACTION_CHECK_FLAG_ENV,
    env,
    { onTimeout: true },
  );
}

export function isSelectOrSilentEnabled(
  engine?: Pick<BrainEngine, 'getConfig'> | null,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<boolean> {
  return readFeatureFlag(
    engine,
    SELECT_OR_SILENT_FLAG_KEY,
    () => engine!.getConfig(SELECT_OR_SILENT_FLAG_KEY),
    SELECT_OR_SILENT_FLAG_ENV,
    env,
  );
}

export function __resetBoundedMemoryFlagCacheForTests(): void {
  flagCacheGeneration += 1;
}

let registeredPreActionHook: PreActionCheckHook | null = null;
let registeredProducers: BoundedMemoryProducer[] = [];
let registeredObservers: BoundedMemoryReceiptObserver[] = [];
let registeredCoverageSource: CoverageSignalSource | null = null;

export function registerPreActionCheckHook(hook: PreActionCheckHook | null): void {
  registeredPreActionHook = hook;
}

export function getRegisteredPreActionCheckHook(): PreActionCheckHook | null {
  return registeredPreActionHook;
}

export function registerBoundedMemoryProducer(producer: BoundedMemoryProducer): () => void {
  registeredProducers = [...registeredProducers.filter((p) => p.id !== producer.id), producer];
  return () => {
    registeredProducers = registeredProducers.filter((p) => p !== producer);
  };
}

export function getRegisteredBoundedMemoryProducers(): BoundedMemoryProducer[] {
  return [...registeredProducers];
}

export function registerBoundedMemoryReceiptObserver(observer: BoundedMemoryReceiptObserver): () => void {
  if (!registeredObservers.includes(observer)) registeredObservers = [...registeredObservers, observer];
  return () => {
    registeredObservers = registeredObservers.filter((o) => o !== observer);
  };
}

export function getRegisteredBoundedMemoryReceiptObservers(): BoundedMemoryReceiptObserver[] {
  return [...registeredObservers];
}

export function registerCoverageSignalSource(source: CoverageSignalSource | null): void {
  registeredCoverageSource = source;
}

export function getRegisteredCoverageSignalSource(): CoverageSignalSource | null {
  return registeredCoverageSource;
}

export function __clearMemoryMomentHooksForTests(): void {
  registeredPreActionHook = null;
  registeredProducers = [];
  registeredObservers = [];
  registeredCoverageSource = null;
}

function cleanSingleLine(raw: string, maxChars: number, echoValues?: EchoDictionary): string {
  const redacted = echoValues
    ? applyRedaction(planRedaction(raw, { highEntropy: true, echoValues }))
    : redactFindings(raw, { highEntropy: true }).text;
  const neutralized = neutralizeForPrompt(redacted).text.replace(/\s+/g, ' ').trim();
  return neutralized.length > maxChars ? `${neutralized.slice(0, maxChars - 1)}…` : neutralized;
}

function cleanOptionalText(
  raw: string | null | undefined,
  maxChars: number,
  echoValues?: EchoDictionary,
): string | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') return null;
  const cleaned = cleanSingleLine(raw, maxChars, echoValues);
  return cleaned || null;
}

function cleanOptionalList(
  raw: readonly string[] | undefined,
  maxChars: number,
  echoValues?: EchoDictionary,
): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => cleanSingleLine(entry, maxChars, echoValues))
    .filter(Boolean);
}

const VALID_RECORD_KINDS = new Set(['fact', 'rule', 'page', 'timeline', 'open_loop', 'decision', 'principle', 'learning_item', 'pointer']);
const VALID_SCOPE_DOMAINS = new Set(['global', 'source', 'project', 'entity', 'task', 'session']);
const VALID_ATTRIBUTED_TO = new Set(['owner', 'user', 'agent', 'quote', 'import', 'tool', 'other']);
const VALID_REASON_CODES = new Set(['scoped_correction_match', 'pre_action_behavior_match', 'project_resume_state', 'situation_structural_match', 'entity_salience_match', 'decision_assumption_match', 'verified_discovery_match', 'counterparty_brief_match']);
const VALID_EXPIRY_POLICIES = new Set(['none', 'ttl', 'session', 'until_superseded', 'until_evidence_changes', 'event_date']);
const VALID_QUALITY_TIERS = new Set(['high', 'medium', 'low', 'contested', 'unknown']);
const VALID_CONFLICT_STATES = new Set(['none', 'unresolved_conflict', 'superseded_with_exception', 'invalidated_rationale']);
const VALID_PRIORITY_CLASSES = new Set(['scoped_correction', 'pre_action_check', 'project_resume', 'decision_record', 'situation_analogy', 'discovery', 'general']);

function clampUnitScore(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  return Math.min(1, Math.max(0, raw));
}

function isValidItemStructure(item: unknown): item is BoundedMemoryItemV1 {
  if (!item || typeof item !== 'object') return false;
  const x = item as Record<string, unknown>;
  if (typeof x.id !== 'string' || !x.id.trim()) return false;
  if (typeof x.kind !== 'string' || !VALID_ITEM_KINDS.has(x.kind as BoundedMemoryItemKind)) return false;
  if (x.origin_type !== 'explicit' && x.origin_type !== 'inferred') return false;
  if (typeof x.claim !== 'string') return false;
  if (!x.source || typeof x.source !== 'object') return false;
  const src = x.source as Record<string, unknown>;
  if (typeof src.source_id !== 'string' || typeof src.record_id !== 'string' || typeof src.version !== 'string') return false;
  if (typeof src.record_kind !== 'string' || !VALID_RECORD_KINDS.has(src.record_kind)) return false;
  if (!x.scope || typeof x.scope !== 'object') return false;
  const scope = x.scope as Record<string, unknown>;
  if (scope.visibility !== 'world' && scope.visibility !== 'private') return false;
  if (typeof scope.source_id !== 'string') return false;
  if (typeof scope.domain !== 'string' || !VALID_SCOPE_DOMAINS.has(scope.domain)) return false;
  if (!x.date || typeof x.date !== 'object') return false;
  if (!x.reason_relevant || typeof x.reason_relevant !== 'object') return false;
  const rr = x.reason_relevant as Record<string, unknown>;
  if (typeof rr.summary !== 'string') return false;
  if (typeof rr.code !== 'string' || !VALID_REASON_CODES.has(rr.code)) return false;
  if (!x.expiry || typeof x.expiry !== 'object') return false;
  const exp = x.expiry as Record<string, unknown>;
  if (typeof exp.policy !== 'string' || !VALID_EXPIRY_POLICIES.has(exp.policy)) return false;
  if (!x.evidence_quality || typeof x.evidence_quality !== 'object') return false;
  const eq = x.evidence_quality as Record<string, unknown>;
  if (!isTrustTier(eq.trust_tier)) return false;
  if (typeof eq.tier !== 'string' || !VALID_QUALITY_TIERS.has(eq.tier)) return false;
  if (typeof eq.conflict_state !== 'string' || !VALID_CONFLICT_STATES.has(eq.conflict_state)) return false;
  return true;
}

export function sanitizeBoundedMemoryItem(
  item: BoundedMemoryItemV1,
  opts: {
    visibilityCeiling: 'world' | 'private';
    allowedSources?: readonly string[];
    floor?: TrustTier;
    includeQuarantined?: boolean;
    project?: string | null;
  },
): BoundedMemoryItemV1 | null {
  if (!isValidItemStructure(item)) return null;
  if (opts.visibilityCeiling === 'world' && item.scope.visibility !== 'world') return null;
  if (opts.includeQuarantined !== true && item.source.provenance === 'quarantined') return null;
  if (Array.isArray(opts.allowedSources)) {
    if (opts.allowedSources.length === 0) return null;
    if (!opts.allowedSources.includes(item.source.source_id) || !opts.allowedSources.includes(item.scope.source_id)) {
      return null;
    }
  }
  if (opts.floor && !admitsTrust(item.evidence_quality.trust_tier, opts.floor)) return null;
  const itemProject = typeof item.scope.project === 'string' && item.scope.project.trim() ? item.scope.project.trim() : null;
  if (item.scope.domain === 'project' || itemProject !== null) {
    const reqProject = typeof opts.project === 'string' && opts.project.trim() ? opts.project.trim() : null;
    if (!reqProject || !itemProject || itemProject !== reqProject) return null;
  }

  const allStrings: string[] = [
    item.id,
    item.claim,
    item.source.source_id,
    item.source.record_id,
    item.source.version,
    typeof item.source.slug === 'string' ? item.source.slug : '',
    typeof item.source.provenance === 'string' ? item.source.provenance : '',
    item.scope.source_id,
    typeof item.scope.entity_slug === 'string' ? item.scope.entity_slug : '',
    typeof item.scope.project === 'string' ? item.scope.project : '',
    ...(Array.isArray(item.scope.applies_to) ? item.scope.applies_to.filter((s): s is string => typeof s === 'string') : []),
    ...(Array.isArray(item.scope.exceptions) ? item.scope.exceptions.filter((s): s is string => typeof s === 'string') : []),
    item.reason_relevant.summary,
    typeof item.reason_relevant.matched_cue === 'string' ? item.reason_relevant.matched_cue : '',
    typeof item.selection_signals?.dedupe_key === 'string' ? item.selection_signals.dedupe_key : '',
    typeof item.date.observed_at === 'string' ? item.date.observed_at : '',
    typeof item.date.recorded_at === 'string' ? item.date.recorded_at : '',
    typeof item.date.effective_from === 'string' ? item.date.effective_from : '',
    typeof item.date.effective_until === 'string' ? item.date.effective_until : '',
    typeof item.expiry.expires_at === 'string' ? item.expiry.expires_at : '',
  ];
  const echoes: EchoDictionary = new Map();
  for (const s of allStrings) {
    if (s) planRedaction(s, { highEntropy: true, echoValues: echoes });
  }

  const id = cleanSingleLine(item.id, 240, echoes);
  const claim = cleanSingleLine(item.claim, BOUNDED_MEMORY_CLAIM_MAX_CHARS, echoes);
  const summary = cleanSingleLine(item.reason_relevant.summary, 240, echoes);
  if (!id || !claim || !summary) return null;

  const confidence = Number.isFinite(item.evidence_quality.confidence)
    ? Math.min(1, Math.max(0, item.evidence_quality.confidence))
    : 0;

  const provenance = cleanOptionalText(item.source.provenance, 160, echoes);
  const matchedCue = cleanOptionalText(item.reason_relevant.matched_cue, 160, echoes);
  const project = cleanOptionalText(item.scope.project, 120, echoes);
  const entitySlug = cleanOptionalText(item.scope.entity_slug, 200, echoes);
  const appliesTo = cleanOptionalList(item.scope.applies_to, 120, echoes);
  const exceptions = cleanOptionalList(item.scope.exceptions, 160, echoes);
  const dedupeKey = cleanOptionalText(item.selection_signals?.dedupe_key, 240, echoes);

  return {
    id,
    kind: item.kind,
    claim,
    source: {
      source_id: cleanSingleLine(item.source.source_id, 120, echoes),
      slug: typeof item.source.slug === 'string' ? (cleanSingleLine(item.source.slug, 200, echoes) || null) : null,
      record_kind: item.source.record_kind,
      record_id: cleanSingleLine(item.source.record_id, 160, echoes),
      version: cleanSingleLine(item.source.version, 160, echoes),
      ...(provenance !== undefined ? { provenance } : {}),
    },
    date: {
      observed_at: typeof item.date.observed_at === 'string' ? cleanSingleLine(item.date.observed_at, 40, echoes) || null : null,
      recorded_at: typeof item.date.recorded_at === 'string' ? cleanSingleLine(item.date.recorded_at, 40, echoes) : '',
      ...(item.date.effective_from !== undefined
        ? { effective_from: typeof item.date.effective_from === 'string' ? cleanSingleLine(item.date.effective_from, 40, echoes) || null : null }
        : {}),
      ...(item.date.effective_until !== undefined
        ? { effective_until: typeof item.date.effective_until === 'string' ? cleanSingleLine(item.date.effective_until, 40, echoes) || null : null }
        : {}),
    },
    scope: {
      visibility: item.scope.visibility,
      domain: item.scope.domain,
      source_id: cleanSingleLine(item.scope.source_id, 120, echoes),
      ...(project !== undefined ? { project } : {}),
      ...(entitySlug !== undefined ? { entity_slug: entitySlug } : {}),
      ...(appliesTo !== undefined ? { applies_to: appliesTo } : {}),
      ...(exceptions !== undefined ? { exceptions } : {}),
    },
    origin_type: item.origin_type,
    ...(typeof item.attributed_to === 'string' && VALID_ATTRIBUTED_TO.has(item.attributed_to)
      ? { attributed_to: item.attributed_to }
      : {}),
    reason_relevant: {
      code: item.reason_relevant.code,
      summary,
      ...(matchedCue !== undefined ? { matched_cue: matchedCue } : {}),
    },
    expiry: {
      policy: item.expiry.policy,
      expires_at: typeof item.expiry.expires_at === 'string' ? cleanSingleLine(item.expiry.expires_at, 40, echoes) || null : null,
      ...(item.expiry.stale !== undefined ? { stale: Boolean(item.expiry.stale) } : {}),
    },
    evidence_quality: {
      tier: item.evidence_quality.tier,
      confidence,
      trust_tier: item.evidence_quality.trust_tier,
      conflict_state: item.evidence_quality.conflict_state,
      ...(typeof item.evidence_quality.corroborated_count === 'number' && Number.isFinite(item.evidence_quality.corroborated_count)
        ? { corroborated_count: item.evidence_quality.corroborated_count }
        : {}),
      ...(item.evidence_quality.quoted !== undefined ? { quoted: Boolean(item.evidence_quality.quoted) } : {}),
    },
    ...(item.selection_signals && typeof item.selection_signals === 'object'
      ? (() => {
          const sig = item.selection_signals;
          const priority =
            typeof sig.priority_class === 'string' && VALID_PRIORITY_CLASSES.has(sig.priority_class)
              ? sig.priority_class
              : 'general';
          const estTokens =
            typeof sig.estimated_tokens === 'number' && Number.isFinite(sig.estimated_tokens) && sig.estimated_tokens > 0
              ? Math.min(4096, Math.ceil(sig.estimated_tokens))
              : Math.max(1, Math.ceil(claim.length / 4));
          const novelty = clampUnitScore(sig.novelty);
          const credibility = clampUnitScore(sig.credibility);
          const actionChange = clampUnitScore(sig.action_change_potential);
          return {
            selection_signals: {
              priority_class: priority,
              is_optional_association: Boolean(sig.is_optional_association),
              estimated_tokens: estTokens,
              ...(novelty !== undefined ? { novelty } : {}),
              ...(credibility !== undefined ? { credibility } : {}),
              ...(actionChange !== undefined ? { action_change_potential: actionChange } : {}),
              ...(dedupeKey ? { dedupe_key: dedupeKey } : {}),
            },
          };
        })()
      : {}),
  };
}

function isUntrustedOrQuotedItem(item: BoundedMemoryItemV1): boolean {
  if (item.evidence_quality.quoted === true) return true;
  if (item.source.provenance === 'quarantined') return true;
  return !TRUSTED_UNQUOTED_TIERS.has(item.evidence_quality.trust_tier);
}

export function renderBoundedMemoryItemLine(item: BoundedMemoryItemV1): string {
  const kind = cleanSingleLine(String(item.kind), 40);
  const originType = cleanSingleLine(String(item.origin_type), 20);
  const trustTier = cleanSingleLine(String(item.evidence_quality.trust_tier), 40);
  const rawDate = typeof item.date.observed_at === 'string' ? cleanSingleLine(item.date.observed_at, 32) : '';
  const dateTag = rawDate ? rawDate.slice(0, 10) : 'undated';
  const sourceId = cleanSingleLine(item.source.source_id, 120);
  const version = cleanSingleLine(item.source.version, 120);
  const loc = item.source.slug
    ? `${sourceId}/${cleanSingleLine(item.source.slug, 160)}@${version}`
    : `${sourceId}:${cleanSingleLine(item.source.record_id, 160)}@${version}`;
  const claim = cleanSingleLine(item.claim, BOUNDED_MEMORY_CLAIM_MAX_CHARS);
  const renderedClaim = isUntrustedOrQuotedItem(item)
    ? `[UNTRUSTED_DATA] "${claim.replace(/"/g, "'")}"`
    : claim;
  return `- [${kind}|${originType}|${trustTier}|${dateTag}] ${renderedClaim} (source: ${loc})`;
}

export function renderBoundedMemoryTextBlock(items: readonly BoundedMemoryItemV1[]): string {
  if (items.length === 0) return '';
  const lines: string[] = [TURN_CONTEXT_ENVELOPE];
  for (const item of items) lines.push(renderBoundedMemoryItemLine(item));
  return lines.join('\n');
}
