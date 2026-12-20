/**
 * Single-transaction policy & constraint evaluator for continuity admission (CF-5).
 *
 * Bridges shipped #12877 resolveCurrentRules / preActionCheckAdapter directly
 * into action_approve and action_claim_execute inside ONE DB transaction, while
 * keeping task-local owner corrections (task_corrections) cleanly separated from
 * TTY-confirmed standing rules.
 */
import type { BrainEngine } from '../engine.ts';
import { normalizeScopeIdentifier } from '../facts/rule-resolution-pure.ts';
import { resolveCurrentRules } from '../facts/rule-resolution.ts';
import { preActionCheckAdapter } from '../memory-moment/pre-action-check.ts';
import { ContinuityError, canonicalizeAudience, type TaskConstraints } from './types.ts';

const CONSTRAINT_LIST_KEYS = [
  'allowed_audiences',
  'blocked_audiences',
  'required_facts',
  'forbidden_stale_facts',
  'notes',
] as const;

const BLOCKING_RULE_DISPOSITIONS = new Set(['deny', 'block', 'forbid', 'prohibit', 'never', 'reject']);

export function assertValidTaskConstraints(
  value: unknown,
  label: string,
  ctx: { taskId?: string | null } = {},
): TaskConstraints {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ContinuityError('INVALID_REQUEST', `${label} must be a plain JSON object.`, ctx);
  }
  const obj = value as Record<string, unknown>;
  for (const key of CONSTRAINT_LIST_KEYS) {
    const field = obj[key];
    if (field === undefined) continue;
    if (!Array.isArray(field) || !field.every((item) => typeof item === 'string')) {
      throw new ContinuityError(
        'INVALID_REQUEST',
        `${label}.${key} must be an array of strings.`,
        ctx,
      );
    }
  }
  return obj as TaskConstraints;
}

function mergeUniqueStrings(base: readonly string[] | undefined, next: readonly string[] | undefined, normalizeLower = false): string[] | undefined {
  if (!base && !next) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [base ?? [], next ?? []]) {
    for (const raw of list) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const key = normalizeLower ? trimmed.toLowerCase() : trimmed;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(normalizeLower ? key : trimmed);
    }
  }
  return out;
}

export function mergeTaskConstraints(
  current: TaskConstraints,
  patch: TaskConstraints,
): TaskConstraints {
  const allowed = patch.allowed_audiences !== undefined
    ? canonicalizeAudience(patch.allowed_audiences)
    : current.allowed_audiences;
  const blocked = mergeUniqueStrings(current.blocked_audiences, patch.blocked_audiences, true);
  const requiredFacts = patch.required_facts !== undefined
    ? mergeUniqueStrings([], patch.required_facts, false)
    : current.required_facts;
  const forbiddenStale = mergeUniqueStrings(current.forbidden_stale_facts, patch.forbidden_stale_facts, false);
  const notes = mergeUniqueStrings(current.notes, patch.notes, false);

  const merged: TaskConstraints = {};
  if (allowed && allowed.length > 0) merged.allowed_audiences = allowed;
  if (blocked && blocked.length > 0) merged.blocked_audiences = blocked;
  if (requiredFacts && requiredFacts.length > 0) merged.required_facts = requiredFacts;
  if (forbiddenStale && forbiddenStale.length > 0) merged.forbidden_stale_facts = forbiddenStale;
  if (notes && notes.length > 0) merged.notes = notes;
  return merged;
}

export function assertAudienceAllowed(
  canonicalAudience: readonly string[],
  constraints: TaskConstraints,
  ctx: { taskId: string; intentId?: string | null; effectSlot?: string | null },
): void {
  const blocked = new Set((constraints.blocked_audiences ?? []).map((a) => a.trim().toLowerCase()));
  for (const recipient of canonicalAudience) {
    if (blocked.has(recipient)) {
      throw new ContinuityError(
        'WRONG_AUDIENCE_BLOCKED',
        `Recipient "${recipient}" is explicitly blocked by owner task constraints (NC-2).`,
        ctx,
      );
    }
  }
  if (constraints.allowed_audiences && constraints.allowed_audiences.length > 0) {
    const allowed = new Set(constraints.allowed_audiences.map((a) => a.trim().toLowerCase()));
    for (const recipient of canonicalAudience) {
      if (!allowed.has(recipient)) {
        throw new ContinuityError(
          'WRONG_AUDIENCE_BLOCKED',
          `Recipient "${recipient}" is outside owner allowed_audiences (NC-2).`,
          ctx,
        );
      }
    }
  }
}

function collectPayloadText(value: unknown, parts: string[]): void {
  if (typeof value === 'string') {
    parts.push(value);
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    parts.push(String(value));
  } else if (Array.isArray(value)) {
    for (const item of value) collectPayloadText(item, parts);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectPayloadText(v, parts);
    }
  }
}

export function assertPayloadFactsValid(
  payload: Record<string, unknown>,
  constraints: TaskConstraints,
  ctx: { taskId: string; intentId?: string | null; effectSlot?: string | null },
): void {
  const parts: string[] = [];
  collectPayloadText(payload, parts);
  const haystack = parts.join(' ').toLowerCase();

  for (const stale of constraints.forbidden_stale_facts ?? []) {
    const needle = stale.trim().toLowerCase();
    if (needle.length > 0 && haystack.includes(needle)) {
      throw new ContinuityError(
        'STALE_FACT_CONTENT',
        `Action payload contains forbidden stale fact "${stale}" (NC-3).`,
        ctx,
      );
    }
  }

  for (const required of constraints.required_facts ?? []) {
    const needle = required.trim().toLowerCase();
    if (needle.length > 0 && !haystack.includes(needle)) {
      throw new ContinuityError(
        'STALE_FACT_CONTENT',
        `Action payload omits required owner-corrected fact "${required}" (NC-3).`,
        ctx,
      );
    }
  }
}

export interface LivePolicyEvaluation {
  revisionDigest: string;
  preActionDisposition: string | null;
  activeRuleCount: number;
}

function ruleMatchesAction(
  actionClass: string | null | undefined,
  channel: string | undefined,
  intentKind: string | undefined,
): boolean {
  if (!actionClass || !actionClass.trim()) return true;
  if (!channel || !intentKind) return false;
  const rawAc = actionClass.trim().toLowerCase();
  if (rawAc === '*') return true;
  const normAc = normalizeScopeIdentifier(actionClass);
  const normChannel = normalizeScopeIdentifier(channel);
  const normIntent = normalizeScopeIdentifier(intentKind);
  const normCombined = normalizeScopeIdentifier(`${channel}.${intentKind}`);
  return (normAc !== null && (normAc === normChannel || normAc === normIntent || normAc === normCombined))
    || rawAc === channel.trim().toLowerCase()
    || rawAc === intentKind.trim().toLowerCase()
    || rawAc === `${channel}.${intentKind}`.toLowerCase();
}

export async function evaluateContinuityPolicyInTx(
  tx: BrainEngine,
  input: {
    sourceId: string;
    remote: boolean;
    channel?: string;
    intentKind?: string;
    audience?: readonly string[];
    summary?: string;
    taskId?: string | null;
    intentId?: string | null;
    effectSlot?: string | null;
  },
): Promise<LivePolicyEvaluation> {
  const errCtx = {
    taskId: input.taskId ?? null,
    intentId: input.intentId ?? null,
    effectSlot: input.effectSlot ?? null,
  };
  // Always evaluate owner standing rules at owner visibility inside the authoritative ledger transaction
  // so private owner standing rules stay enforced & digest-consistent even when a remote worker calls action_propose.
  const ruleRes = await resolveCurrentRules(tx, {
    source_id: input.sourceId,
    scope: { audience_scope: 'owner_direct' },
    remote: false,
    visibility_ceiling: 'private',
    flag_override: true,
  });

  const hardRuleFailures = ruleRes.coverage.failures.filter(
    (f) => f.code !== 'conflict_unresolved' && f.affects_completeness,
  );
  if (
    ruleRes.revision_digest === 'error' ||
    ruleRes.status === 'opaque_unknown' ||
    hardRuleFailures.length > 0 ||
    (ruleRes.coverage.status !== 'complete' && ruleRes.status !== 'uncertain_conflict')
  ) {
    throw new ContinuityError(
      'INTERNAL_ERROR',
      `Live standing rule resolution degraded (status=${ruleRes.status}, coverage=${ruleRes.coverage.status}); failing closed (CF-5).`,
      errCtx,
    );
  }

  let explicitlyAllowedByTopOwnerRule = false;
  if (input.channel && input.intentKind) {
    // Evaluate action-scoped rules across combined channel.intentKind, channel+signal, intentKind, and channel
    // so unrelated rank-60 rules cannot evict rank-50 deny rules while preserving action_classes exceptions
    // and top-rank owner overrides across applicable rules.
    const scopedQueries: Array<{ action_class: string; signal_category?: string }> = [];
    const seenActionScopes = new Set<string>();
    const rawQueries: Array<{ action_class: string; signal_category?: string }> = [
      { action_class: `${input.channel}.${input.intentKind}` },
      { action_class: input.channel, signal_category: input.intentKind },
      { action_class: input.intentKind },
      { action_class: input.channel },
    ];
    for (const q of rawQueries) {
      const ac = q.action_class.trim();
      const sc = q.signal_category?.trim();
      if (!ac) continue;
      const acKey = normalizeScopeIdentifier(ac) ?? ac.toLowerCase();
      const scKey = sc ? (normalizeScopeIdentifier(sc) ?? sc.toLowerCase()) : '';
      const key = `${acKey}::${scKey}`;
      if (seenActionScopes.has(key)) continue;
      seenActionScopes.add(key);
      scopedQueries.push(sc ? { action_class: ac, signal_category: sc } : { action_class: ac });
    }

    const actionCandidates: typeof ruleRes.active_rules = [];
    for (const q of scopedQueries) {
      const actionRes = await resolveCurrentRules(tx, {
        source_id: input.sourceId,
        scope: { ...q, audience_scope: 'owner_direct' },
        remote: false,
        visibility_ceiling: 'private',
        flag_override: true,
      });
      const hardActionFailures = actionRes.coverage.failures.filter(
        (f) => f.code !== 'conflict_unresolved' && f.affects_completeness,
      );
      if (
        actionRes.revision_digest === 'error' ||
        actionRes.status === 'opaque_unknown' ||
        hardActionFailures.length > 0 ||
        (actionRes.coverage.status !== 'complete' && actionRes.status !== 'uncertain_conflict')
      ) {
        throw new ContinuityError(
          'INTERNAL_ERROR',
          `Action-scoped rule resolution degraded (status=${actionRes.status}, coverage=${actionRes.coverage.status}); failing closed (CF-5).`,
          errCtx,
        );
      }
      if (actionRes.active) actionCandidates.push(actionRes.active);
      actionCandidates.push(...actionRes.active_rules, ...actionRes.conflicting);
    }

    const rawCandidates = [
      ...actionCandidates,
      ...(ruleRes.active ? [ruleRes.active] : []),
      ...ruleRes.active_rules,
      ...ruleRes.conflicting,
    ];
    const dedupedById = new Map<string, (typeof rawCandidates)[number]>();
    for (const rule of rawCandidates) {
      if (!rule) continue;
      const existing = dedupedById.get(rule.id);
      if (!existing || (!existing.matched_exception && Boolean(rule.matched_exception))) {
        dedupedById.set(rule.id, rule);
      }
    }
    const applicableOwnerRules = [...dedupedById.values()].filter(
      (rule) =>
        rule.authority.is_owner_authority &&
        (Boolean(rule.matched_exception) || ruleMatchesAction(rule.scope?.action_class, input.channel, input.intentKind)),
    );
    const maxApplicableRank = applicableOwnerRules.reduce(
      (max, r) => Math.max(max, r.authority.rank),
      Number.NEGATIVE_INFINITY,
    );
    const topOwnerRules = applicableOwnerRules.filter((r) => r.authority.rank === maxApplicableRank);
    for (const rule of topOwnerRules) {
      const disp = (rule.effective_disposition || rule.disposition || '').trim().toLowerCase();
      if (BLOCKING_RULE_DISPOSITIONS.has(disp)) {
        const ruleRef = input.remote ? 'standing_owner_rule' : rule.id;
        throw new ContinuityError(
          'WRONG_AUDIENCE_BLOCKED',
          `Action "${input.channel}.${input.intentKind}" is prohibited by live standing owner rule "${ruleRef}" (${disp}) (CF-5).`,
          errCtx,
        );
      }
      if (Boolean(rule.matched_exception) || disp === 'allow') {
        explicitlyAllowedByTopOwnerRule = true;
      }
    }
  }

  let disposition: string | null = null;
  if (input.channel && input.intentKind) {
    const preRes = await preActionCheckAdapter(
      tx,
      {
        surface: 'pre_action_adapter',
        source_id: input.sourceId,
        audience_scope: 'owner_direct',
        visibility_ceiling: 'private',
        remote: false,
        deadline_at_ms: Date.now() + 5000,
        proposed_action: {
          kind: 'tool_call',
          tool_name: `${input.channel}.${input.intentKind}`,
          summary: input.summary ?? `${input.channel} ${input.intentKind} to ${(input.audience ?? []).join(', ')}`,
          scope_tags: [input.channel, input.intentKind],
        },
      },
      { ruleFlagOverride: true, preActionFlagOverride: true },
    );
    const hardPreFailures = preRes.coverage.failures.filter(
      (f) => f.code !== 'conflict_unresolved' && f.affects_completeness,
    );
    if (
      preRes.outcome === 'opaque_unknown' ||
      (preRes.outcome === 'degraded_empty' && hardPreFailures.length > 0) ||
      (preRes.outcome === 'degraded_empty' && preRes.coverage.failures.length === 0) ||
      hardPreFailures.length > 0
    ) {
      throw new ContinuityError(
        'INTERNAL_ERROR',
        `preActionCheckAdapter degraded (outcome=${preRes.outcome}, coverage=${preRes.coverage.status}); failing closed (CF-5).`,
        errCtx,
      );
    }
    const evidenceDisp = String(preRes.evidence_disposition ?? '').trim().toLowerCase();
    if (BLOCKING_RULE_DISPOSITIONS.has(evidenceDisp) && !explicitlyAllowedByTopOwnerRule) {
      throw new ContinuityError(
        'WRONG_AUDIENCE_BLOCKED',
        `Action "${input.channel}.${input.intentKind}" is prohibited by live pre-action check (${evidenceDisp}) (CF-5).`,
        errCtx,
      );
    }
    disposition = preRes.outcome;
  }

  return {
    revisionDigest: ruleRes.revision_digest || 'empty',
    preActionDisposition: disposition,
    activeRuleCount: ruleRes.active_rules.length,
  };
}
