/**
 * Local zero-mutation shadow observer and localOnly `gbrain correct explain`
 * diagnostics for `memory_moment.correction_mode = 'shadow'`.
 *
 * Guarantees:
 * - Zero prompt or wire mutation in `shadow` mode (always emits CONSTANT_SILENT_WIRE_ENVELOPE).
 * - Strictly allowlisted, zero-PII heartbeat lines (`event: 'correction_shadow'`).
 * - Fail-closed harness room derivation via `classifySessionOwnerScope`.
 * - Fail-closed `localOnly` enforcement on `correct_explain`.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../ops/contract.ts';
import { hostOnlyError } from '../ops/op-fix.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import {
  classifySessionOwnerScope,
  type SessionScopePolicy,
} from '../context/session-scope.ts';
import {
  readCorrectionShadowTail,
  writeCorrectionShadowTelemetry,
  type HookHeartbeatEntry,
} from '../context/hook-heartbeat.ts';
import { personalBrainEligibility } from '../facts/brain-eligibility.ts';
import {
  resolveOwnerDirectRules,
  type ActiveScopedRuleItem,
  type ScopedSessionContext,
} from '../facts/scoped-correction-capture.ts';
import { getCorrectionMode, type CorrectionMode } from './correction-mode.ts';
import {
  CONSTANT_SILENT_WIRE_ENVELOPE,
  type ConstantSilentWireEnvelope,
} from './pre-action-check.ts';

export const CORRECTION_SHADOW_EVENT = 'correction_shadow';
const DEFAULT_SHADOW_BUDGET_MS = 40;
const DEFAULT_REMOTE_SHADOW_BUDGET_MS = 250;
const MAX_SHADOW_BUDGET_MS = 1000;
const SHADOW_MODE_TIMEOUT_MS = 20;
const REMOTE_SHADOW_MODE_TIMEOUT_MS = 150;

export type ShadowReasonCode =
  | 'shadow_would_inject'
  | 'shadow_silent'
  | 'shadow_wrong_room_blocked'
  | 'shadow_non_personal_blocked'
  | 'shadow_deadline_exceeded'
  | 'shadow_degraded';

export interface DeriveShadowSessionInput {
  remote?: boolean;
  unauthorized?: boolean;
  sessionKey?: string;
  sessionId?: string;
  room_key?: string;
  room_type?: ScopedSessionContext['room_type'];
  sessionScopePolicy?: SessionScopePolicy;
  ownerBrainAllowed?: boolean;
}

export interface ShadowObserveInput {
  sourceId?: string;
  prompt: string;
  sessionId?: string;
  sessionKey?: string;
  turnId?: string;
  room_key?: string;
  room_type?: ScopedSessionContext['room_type'];
  project_id?: string | null;
  entity_slug?: string | null;
  action_class?: string | null;
  remote?: boolean;
  unauthorized?: boolean;
  ownerBrainAllowed?: boolean;
  sessionScopePolicy?: SessionScopePolicy;
  preResolvedMode?: CorrectionMode;
  isRemoteEngine?: boolean;
  signal?: AbortSignal;
  budgetMs?: number;
  now?: string | Date;
  /** Optional hook receiving the underlying DB resolution promise so callers can hold single-flight / shutdown drain until SQL settles. */
  onUnderlyingPromise?: (promise: Promise<unknown>) => void;
  heartbeatWriter?: (entry: HookHeartbeatEntry) => Promise<void>;
}

export interface ShadowObservationResult {
  observed: boolean;
  mode: CorrectionMode;
  turn_id: string | null;
  reason: ShadowReasonCode | 'mode_not_shadow';
  active_rule_count: number;
  would_inject_count: number;
  degraded: boolean;
  duration_ms: number;
  /** Always CONSTANT_SILENT_WIRE_ENVELOPE — shadow mode never mutates prompts or wire payloads. */
  wire: ConstantSilentWireEnvelope;
}

export interface ShadowHeartbeatSummary {
  total_turns: number;
  would_inject_turns: number;
  silent_turns: number;
  wrong_room_blocked_turns: number;
  non_personal_blocked_turns: number;
  degraded_turns: number;
  p95_duration_ms: number;
  recent_turn_ids: string[];
}

export interface CorrectExplainResult {
  mode: CorrectionMode;
  source_id: string;
  personal_tenancy_ok: boolean;
  /** False when a private correction could reach someone other than the owner; `ineligible_why` says what shows that. */
  eligible: boolean;
  ineligible_reason: string | null;
  ineligible_why: string | null;
  diagnostic: string | null;
  /** Null when the brain is not eligible: nothing was counted, which is not the same as none saved. */
  active_rule_count: number | null;
  active_rules: Array<{
    fact_id: number;
    disposition: string;
    audience_scope: string;
    room_key: string;
    project_id: string | null;
    entity_slug: string | null;
    action_class: string;
    claim: string;
    replaces_claim: string | null;
    provenance_display: string;
    rule_ref: string | null;
  }>;
  shadow_telemetry: ShadowHeartbeatSummary;
}

const CADENCE_RE = /\b(?:daily|weekly|biweekly|monthly|quarterly|yearly|annual)\b/g;

export const SHADOW_STOPWORDS = new Set([
  'the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'be', 'do', 'does',
  'not', 'no', 'never', 'always', 'just', 'only', 'it', 'this', 'that', 'my', 'our', 'your',
  'with', 'by', 'from', 'at', 'as', 'every', 'about', 'me', 'we', 'you', 'i', 'please', 'can',
  'what', 'when', 'where', 'how', 'should', 'would', 'could', 'will', 'has', 'have', 'had',
  'get', 'go', 'ahead', 'out', 'all', 'now', 'plan', 'before', 'after', 'first', 'without',
  'auto', 'automatically', 'ask', 'asking', 'check', 'confirm', 'wait', 'make', 'sure',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'today', 'tomorrow', 'yesterday', 'morning', 'afternoon', 'evening', 'next', 'last',
  'note', 'notes', 'draft', 'drafts', 'send', 'sending', 'sent', 'weekly', 'daily', 'monthly',
  'review', 'prepare', 'rule', 'rules', 'change', 'hold', 'off', 'instead', 'anymore',
]);

function stemToken(raw: string): string {
  let s = raw;
  if (s.endsWith('ies') && s.length > 4) s = `${s.slice(0, -3)}y`;
  else if (s.endsWith('ing') && s.length > 5) s = s.slice(0, -3);
  else if (s.endsWith('ed') && s.length > 4) s = s.slice(0, -2);
  else if (s.endsWith('s') && s.length > 4 && !s.endsWith('ss')) s = s.slice(0, -1);
  if (s === 'updat') s = 'update';
  return s;
}

export function extractSalientStems(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !SHADOW_STOPWORDS.has(w));
  const out = new Set<string>();
  for (const w of words) {
    const st = stemToken(w);
    if (st.length >= 3 && !SHADOW_STOPWORDS.has(st)) out.add(st);
  }
  return out;
}

/**
 * Which prompts a correction is shown with. The page the owner named decides when he named one. Otherwise its own words
 * do, two of them in one prompt; words that leave nothing to match (common ones, or another script) go with every prompt.
 */
export function whenShown(c: { claim: string; entity_slug: string | null; project_id?: string | null }): { kind: 'page' } | { kind: 'every' } | { kind: 'words'; words: string[] } {
  if (c.entity_slug || c.project_id) return { kind: 'page' };
  const byStem = new Map<string, string>();
  for (const word of c.claim.toLowerCase().replace(/['\u2019]/g, '').split(/[^a-z0-9]+/)) for (const stem of extractSalientStems(word)) if (!byStem.has(stem)) byStem.set(stem, word);
  const words = [...byStem.values()];
  if (words.length === 1) words.push(...new Set(c.claim.toLowerCase().match(CADENCE_RE) ?? []));
  return words.length < 2 ? { kind: 'every' } : { kind: 'words', words };
}

export function deriveShadowSessionContext(input: DeriveShadowSessionInput): ScopedSessionContext {
  if (input.unauthorized === true || input.remote !== false) {
    return {
      room_type: 'remote_non_owner',
      remote: true,
      unauthorized: true,
      brain_audience: 'personal',
      ...(input.room_key ? { room_key: input.room_key } : {}),
    };
  }
  if (input.ownerBrainAllowed === false) {
    return {
      room_type: 'different_room',
      remote: false,
      brain_audience: 'personal',
      ...(input.sessionKey ? { session_key: input.sessionKey } : {}),
      ...(input.room_key ? { room_key: input.room_key } : {}),
    };
  }
  const trimmedKey = typeof input.sessionKey === 'string' ? input.sessionKey.trim() : '';
  if (trimmedKey.length > 0 || input.sessionScopePolicy !== undefined) {
    const classified = classifySessionOwnerScope({
      sessionKey: trimmedKey || undefined,
      sessionId: input.sessionId,
      policy: input.sessionScopePolicy,
    });
    if (!classified.ownerBrainAllowed) {
      const lower = trimmedKey.toLowerCase();
      const roomType: ScopedSessionContext['room_type'] = lower.includes(':channel:')
        ? 'openclaw_channel'
        : lower.includes(':group:')
          ? 'openclaw_group'
          : 'different_room';
      return {
        room_type: roomType,
        ...(trimmedKey ? { session_key: trimmedKey } : {}),
        ...(input.sessionScopePolicy ? { session_scope_policy: input.sessionScopePolicy } : {}),
        remote: false,
        brain_audience: 'personal',
        ...(input.room_key ? { room_key: input.room_key } : {}),
      };
    }
    return {
      room_type: input.room_type && input.room_type !== 'owner_direct' ? input.room_type : 'owner_direct',
      ...(trimmedKey ? { session_key: trimmedKey } : {}),
      ...(input.sessionScopePolicy ? { session_scope_policy: input.sessionScopePolicy } : {}),
      remote: false,
      brain_audience: 'personal',
      ...(input.room_key ? { room_key: input.room_key } : {}),
    };
  }
  if (input.room_type && input.room_type !== 'owner_direct') {
    return {
      room_type: input.room_type,
      remote: false,
      brain_audience: 'personal',
      ...(input.room_key ? { room_key: input.room_key } : {}),
    };
  }
  return {
    room_type: 'owner_direct',
    remote: false,
    brain_audience: 'personal',
    ...(input.room_key ? { room_key: input.room_key } : {}),
  };
}

/** Opaque turn correlation ID (`sha256:<hex16>`); never carries prompt, slug, or user PII. */
export function computeShadowTurnCorrelationId(opts: {
  sourceId: string;
  sessionId?: string;
  turnId?: string;
  tsIso: string;
}): string {
  const h = createHash('sha256')
    .update(`${opts.sourceId}|${opts.sessionId ?? ''}|${opts.turnId ?? ''}|${opts.tsIso}`)
    .digest('hex')
    .slice(0, 16);
  return `sha256:${h}`;
}

/**
 * Deterministic zero-LLM topic relevance check for shadow telemetry.
 * Requires >= 2 shared salient stems (or >= 1 shared salient stem plus matching
 * scoped entity/project/action token) so unrelated and near-miss day/draft
 * distractors stay silent.
 */
const SCOPE_IDENTIFIER_PREFIXES = new Set([
  'people', 'companies', 'projects', 'project', 'orgs', 'teams', 'entity', 'example', 'default',
]);

export const EXPLICIT_SEND_SIGNAL_TERMS = new Set([
  'send', 'sending', 'sent', 'autosend', 'email', 'emails', 'message', 'messages', 'post', 'posts', 'reply', 'replies', 'outbound',
]);

export function hasExplicitSendSignal(text: string): boolean {
  const rawTokens = text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3);
  return rawTokens.some((t) => {
    const s = stemToken(t);
    return EXPLICIT_SEND_SIGNAL_TERMS.has(t) || EXPLICIT_SEND_SIGNAL_TERMS.has(s) || EXPLICIT_SEND_SIGNAL_TERMS.has(`${s}e`);
  });
}

const UNSPACED_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * Whether the text names a part of the identifier written outside a-z. Scripts without spaces, and names long enough to
 * take an ending, match inside a longer word; a short name in a spaced script needs a word of its own.
 */
function namesInOwnScript(text: string, identifier: string): boolean {
  const parts = (s: string) => s.toLowerCase().normalize('NFC').split(/[^\p{L}\p{M}\p{N}]+/u).filter(Boolean);
  const names = parts(identifier).filter((t) => /[^\x00-\x7f]/.test(t));
  if (names.length === 0) return false;
  const written = text.toLowerCase().normalize('NFC');
  const words = new Set(parts(text));
  return names.some((t) => words.has(t) || ((UNSPACED_SCRIPT_RE.test(t) || t.length >= 4) && written.includes(t)));
}

export function matchesScopedIdentifier(text: string, identifier: string): boolean {
  const clean = text.trim();
  if (!clean) return false;
  if (namesInOwnScript(clean, identifier)) return true;
  const textTokens = new Set(
    clean
      .toLowerCase()
      .replace(/['\u2019]/g, '')
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 2),
  );
  if (textTokens.size === 0) return false;
  const textStems = new Set<string>();
  for (const t of textTokens) textStems.add(stemToken(t));
  const rawScopeTokens = identifier
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 2 && !SCOPE_IDENTIFIER_PREFIXES.has(t) && !SHADOW_STOPWORDS.has(t));
  if (rawScopeTokens.length === 0) return false;
  return rawScopeTokens.some((tok) => textTokens.has(tok) || (tok.length >= 3 && textStems.has(stemToken(tok))));
}

export function matchRuleRelevanceForShadow(prompt: string, item: ActiveScopedRuleItem): boolean {
  const promptClean = prompt.trim();
  if (!promptClean) return false;
  const promptLower = promptClean.toLowerCase();
  const promptStems = extractSalientStems(promptClean);
  if (promptStems.size === 0) return false;

  const claimStems = extractSalientStems(item.claim);
  let shared = 0;
  for (const st of promptStems) {
    if (claimStems.has(st)) shared += 1;
  }
  if (shared >= 2) return true;
  if (shared === 1 && claimStems.size === 1) {
    // "The weekly update" leaves one salient word; the cadence it names is the second.
    const cadence = (text: string) => new Set(text.toLowerCase().match(CADENCE_RE) ?? []);
    const claimed = cadence(item.claim);
    if ([...cadence(promptClean)].some((w) => claimed.has(w))) return true;
  }

  const scopeTokens: string[] = [];
  if (item.project_id) scopeTokens.push(...item.project_id.split(/[^a-z0-9]+/i));
  if (item.entity_slug) scopeTokens.push(...item.entity_slug.split(/[^a-z0-9]+/i));
  if (item.action_class && item.action_class !== '*') scopeTokens.push(...item.action_class.split(/[^a-z0-9]+/i));
  const meaningfulScope = scopeTokens
    .map((t) => stemToken(t.toLowerCase()))
    .filter((t) => t.length >= 3 && !SHADOW_STOPWORDS.has(t) && t !== 'projects' && t !== 'people' && t !== 'companies' && t !== 'example');
  const scopeHit = meaningfulScope.some((t) => promptStems.has(t) || promptLower.includes(t));
  return shared >= 1 && scopeHit;
}

function mapDiagnosticToReason(diagnostic: string | null, wouldInjectCount: number): ShadowReasonCode {
  if (diagnostic === 'non_owner_direct_session_blocked') return 'shadow_wrong_room_blocked';
  if (diagnostic === 'non_personal_brain_private_ceiling_blocked') return 'shadow_non_personal_blocked';
  if (
    diagnostic === 'scan_failed' ||
    diagnostic === 'trust_enrichment_failed' ||
    diagnostic === 'withdrawal_check_failed' ||
    diagnostic === 'personal_tenancy_lookup_failed' ||
    diagnostic === 'invalid_now_timestamp'
  ) {
    return 'shadow_degraded';
  }
  return wouldInjectCount > 0 ? 'shadow_would_inject' : 'shadow_silent';
}

export async function observeCorrectionShadow(
  engine: BrainEngine,
  input: ShadowObserveInput,
): Promise<ShadowObservationResult> {
  const startedAt = Date.now();
  const isRemote = input.isRemoteEngine === true;
  const mode = input.preResolvedMode ?? await getCorrectionMode(engine, {
    timeoutMs: isRemote ? REMOTE_SHADOW_MODE_TIMEOUT_MS : SHADOW_MODE_TIMEOUT_MS,
  });
  if (mode !== 'shadow' || input.signal?.aborted) {
    return {
      observed: false,
      mode,
      turn_id: null,
      reason: 'mode_not_shadow',
      active_rule_count: 0,
      would_inject_count: 0,
      degraded: false,
      duration_ms: Date.now() - startedAt,
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
    };
  }

  const sourceId = input.sourceId ?? 'default';
  const tsIso = new Date().toISOString();
  const turnId = computeShadowTurnCorrelationId({
    sourceId,
    sessionId: input.sessionId,
    turnId: input.turnId,
    tsIso,
  });
  const defaultBudget = isRemote ? DEFAULT_REMOTE_SHADOW_BUDGET_MS : DEFAULT_SHADOW_BUDGET_MS;
  const budgetMs =
    typeof input.budgetMs === 'number' && Number.isFinite(input.budgetMs) && input.budgetMs > 0
      ? Math.min(MAX_SHADOW_BUDGET_MS, Math.floor(input.budgetMs))
      : defaultBudget;
  const session = deriveShadowSessionContext({
    remote: input.remote,
    unauthorized: input.unauthorized,
    sessionKey: input.sessionKey,
    sessionId: input.sessionId,
    room_key: input.room_key,
    room_type: input.room_type,
    sessionScopePolicy: input.sessionScopePolicy,
    ownerBrainAllowed: input.ownerBrainAllowed,
  });

  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onParentAbort, { once: true });
  }

  let reason: ShadowReasonCode = 'shadow_silent';
  let activeRuleCount = 0;
  let wouldInjectCount = 0;
  let degraded = false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let resolvePromise: Promise<Awaited<ReturnType<typeof resolveOwnerDirectRules>>> | undefined;
  try {
    resolvePromise = resolveOwnerDirectRules(engine, {
      source_id: sourceId,
      session,
      room_key: input.room_key,
      project_id: input.project_id,
      entity_slug: input.entity_slug,
      action_class: input.action_class,
      now: input.now,
      signal: controller.signal,
    });
    input.onUnderlyingPromise?.(resolvePromise);
    const raced = await Promise.race([
      resolvePromise.then((res) => ({ timedOut: false as const, res })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, budgetMs);
        timer.unref?.();
      }),
    ]);
    if (raced.timedOut) {
      reason = 'shadow_deadline_exceeded';
      degraded = true;
      // silent-read-ok: suppress unhandled rejection if aborted query rejects after timeout
      resolvePromise.catch(() => undefined);
    } else if (raced.res.internal_diagnostic === 'aborted') {
      reason = 'shadow_deadline_exceeded';
      degraded = true;
    } else {
      activeRuleCount = raced.res.active_rule_count;
      if (raced.res.wire.outcome === 'items') {
        wouldInjectCount = raced.res.wire.items.filter((it) =>
          matchRuleRelevanceForShadow(input.prompt, it),
        ).length;
      }
      reason = mapDiagnosticToReason(raced.res.internal_diagnostic, wouldInjectCount);
      degraded = reason === 'shadow_degraded';
    }
  } catch (err) { // silent-read-ok: shadow observation never breaks or delays a live turn
    rethrowCapabilityRefusal(err);
    reason = 'shadow_degraded';
    degraded = true;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (input.signal) input.signal.removeEventListener('abort', onParentAbort);
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  if (input.signal?.aborted) {
    return {
      observed: false,
      mode,
      turn_id: turnId,
      reason: 'shadow_deadline_exceeded',
      active_rule_count: 0,
      would_inject_count: 0,
      degraded: true,
      duration_ms: durationMs,
      wire: CONSTANT_SILENT_WIRE_ENVELOPE,
    };
  }

  const entry: HookHeartbeatEntry = {
    ts: tsIso,
    event: CORRECTION_SHADOW_EVENT,
    outcome: degraded ? 'degraded' : 'ok',
    reason,
    duration_ms: durationMs,
    shadow_turn_id: turnId,
    shadow_active_rules: activeRuleCount,
    shadow_would_inject: wouldInjectCount,
    shadow_degraded: degraded ? 1 : 0,
  };

  try {
    if (input.heartbeatWriter) {
      await input.heartbeatWriter(entry);
    } else {
      const wrote = await writeCorrectionShadowTelemetry(entry);
      if (!wrote) degraded = true;
    }
  } catch {
    // Non-blocking telemetry: a write error marks degraded locally without throwing.
    degraded = true;
  }

  return {
    observed: true,
    mode,
    turn_id: turnId,
    reason,
    active_rule_count: activeRuleCount,
    would_inject_count: wouldInjectCount,
    degraded,
    duration_ms: durationMs,
    wire: CONSTANT_SILENT_WIRE_ENVELOPE,
  };
}

export function summarizeShadowHeartbeats(entries: readonly HookHeartbeatEntry[]): ShadowHeartbeatSummary {
  const shadow = entries.filter((e) => e.event === CORRECTION_SHADOW_EVENT);
  let wouldInject = 0;
  let silent = 0;
  let wrongRoom = 0;
  let nonPersonal = 0;
  let degraded = 0;
  const durations: number[] = [];
  const recentTurnIds: string[] = [];

  for (const e of shadow) {
    if (typeof e.duration_ms === 'number' && Number.isFinite(e.duration_ms)) {
      durations.push(e.duration_ms);
    }
    if (typeof e.shadow_turn_id === 'string' && e.shadow_turn_id.length > 0) {
      recentTurnIds.push(e.shadow_turn_id);
    }
    if (e.outcome === 'degraded' || e.outcome === 'error' || e.shadow_degraded === 1 || e.reason === 'shadow_degraded' || e.reason === 'shadow_deadline_exceeded') {
      degraded += 1;
    } else if (e.reason === 'shadow_would_inject' || (e.shadow_would_inject ?? 0) > 0) {
      wouldInject += 1;
    } else if (e.reason === 'shadow_wrong_room_blocked') {
      wrongRoom += 1;
    } else if (e.reason === 'shadow_non_personal_blocked') {
      nonPersonal += 1;
    } else {
      silent += 1;
    }
  }

  durations.sort((a, b) => a - b);
  const p95Idx = durations.length > 0 ? Math.min(durations.length - 1, Math.ceil(durations.length * 0.95) - 1) : 0;
  return {
    total_turns: shadow.length,
    would_inject_turns: wouldInject,
    silent_turns: silent,
    wrong_room_blocked_turns: wrongRoom,
    non_personal_blocked_turns: nonPersonal,
    degraded_turns: degraded,
    p95_duration_ms: durations.length > 0 ? durations[p95Idx]! : 0,
    recent_turn_ids: recentTurnIds.slice(-10),
  };
}

export async function runCorrectExplain(
  ctx: OperationContext,
  params: Record<string, unknown>,
): Promise<CorrectExplainResult> {
  if (appliesRemoteReadPolicy(ctx.remote)) {
    throw hostOnlyError(
      ctx,
      'permission_denied',
      'correct_explain is local-only — call via the gbrain CLI.',
      ['gbrain', 'correct', 'explain', '--json'],
      'Scoped correction diagnostics and shadow telemetry are local-only host reads.',
    );
  }

  const sourceId = typeof params.source_id === 'string' && params.source_id.trim()
    ? params.source_id.trim()
    : ctx.sourceId;
  const limitRaw = typeof params.limit === 'number' && Number.isFinite(params.limit) ? Math.floor(params.limit) : 200;
  const limit = Math.max(1, Math.min(2000, limitRaw));
  const mode = await getCorrectionMode(ctx.engine);
  const resolved = await resolveOwnerDirectRules(ctx.engine, {
    source_id: sourceId,
    session: {
      room_type: 'owner_direct',
      remote: false,
      brain_audience: 'personal',
      ...(typeof params.room_key === 'string' && params.room_key.trim() ? { room_key: params.room_key.trim() } : {}),
    },
    diagnostic_wildcard_omitted_filters: true,
    ...(typeof params.room_key === 'string' && params.room_key.trim() ? { room_key: params.room_key.trim() } : {}),
    ...(typeof params.project_id === 'string' && params.project_id.trim() ? { project_id: params.project_id.trim() } : {}),
    ...(typeof params.entity_slug === 'string' && params.entity_slug.trim() ? { entity_slug: params.entity_slug.trim() } : {}),
    ...(typeof params.action_class === 'string' && params.action_class.trim() ? { action_class: params.action_class.trim() } : {}),
  });

  const tail = await readCorrectionShadowTail(limit);
  const eligibility = await personalBrainEligibility(ctx.engine);
  const activeRules = resolved.wire.outcome === 'items'
    ? resolved.wire.items.map((it) => ({
        fact_id: it.fact_id,
        disposition: it.disposition,
        audience_scope: it.audience_scope,
        room_key: it.room_key,
        project_id: it.project_id,
        entity_slug: it.entity_slug,
        action_class: it.action_class,
        claim: it.claim,
        replaces_claim: it.replaces_claim,
        provenance_display: it.provenance_display,
        rule_ref: it.rule_ref,
      }))
    : [];

  return {
    mode,
    source_id: sourceId,
    personal_tenancy_ok: eligibility.eligible,
    eligible: eligibility.eligible,
    ineligible_reason: eligibility.eligible ? null : eligibility.reason,
    ineligible_why: eligibility.eligible ? null : eligibility.why,
    diagnostic: resolved.internal_diagnostic,
    active_rule_count: eligibility.eligible ? resolved.active_rule_count : null,
    active_rules: activeRules,
    shadow_telemetry: summarizeShadowHeartbeats(tail),
  };
}
