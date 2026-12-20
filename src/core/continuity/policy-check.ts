/**
 * Single-transaction policy & constraint evaluator for continuity admission (CF-5).
 *
 * Bridges shipped #12877 resolveCurrentRules / preActionCheckAdapter directly
 * into action_approve and action_claim_execute inside ONE DB transaction, while
 * keeping task-local owner corrections (task_corrections) cleanly separated from
 * TTY-confirmed standing rules.
 */
import type { BrainEngine } from '../engine.ts';
import { resolveCurrentRules } from '../facts/rule-resolution.ts';
import { preActionCheckAdapter } from '../memory-moment/pre-action-check.ts';
import { ContinuityError, canonicalizeAudience, type TaskConstraints } from './types.ts';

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

export async function evaluateContinuityPolicyInTx(
  tx: BrainEngine,
  input: {
    sourceId: string;
    remote: boolean;
    channel?: string;
    intentKind?: string;
    audience?: readonly string[];
    summary?: string;
  },
): Promise<LivePolicyEvaluation> {
  const ruleRes = await resolveCurrentRules(tx, {
    source_id: input.sourceId,
    remote: input.remote,
    visibility_ceiling: input.remote ? 'world' : 'private',
    flag_override: true,
  });

  let disposition: string | null = null;
  if (input.channel && input.intentKind) {
    const preRes = await preActionCheckAdapter(
      tx,
      {
        surface: 'pre_action_adapter',
        source_id: input.sourceId,
        visibility_ceiling: input.remote ? 'world' : 'private',
        remote: input.remote,
        proposed_action: {
          kind: 'tool_call',
          tool_name: `${input.channel}.${input.intentKind}`,
          summary: input.summary ?? `${input.channel} ${input.intentKind} to ${(input.audience ?? []).join(', ')}`,
          scope_tags: [input.channel, input.intentKind],
          solicited: true,
        },
      },
      { ruleFlagOverride: true, preActionFlagOverride: true },
    );
    disposition = preRes.outcome;
  }

  return {
    revisionDigest: ruleRes.revision_digest || 'empty',
    preActionDisposition: disposition,
    activeRuleCount: ruleRes.active_rules.length,
  };
}
