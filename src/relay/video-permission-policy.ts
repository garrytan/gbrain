/**
 * Deterministic, isolated AI policy evaluator for `bobochang.youtube.video_permission.v1`.
 *
 * Strictly zero LLM calls, zero BrainEngine imports, zero owner-brain reads,
 * and zero network/filesystem I/O. Enforces the v1.1 safety floor:
 *   - `risk_level` in `high | blocked` or `profanity_excessive` or
 *     `dangerous_activity` (plus `inappropriate_mature`, `violence`, or
 *     excessive numeric profanity) NEVER auto-approves.
 *   - `risk_level === 'low'` + server-verified intelligibility >= 0.60 +
 *     `allow_ai_instant_decision === true` + clean safety flags returns
 *     `approved_by_ai` with a 10-minute undoable audit window.
 *   - Medium risk, uncertain flags, low intelligibility, or disabled instant
 *     decisions escalate to `awaiting_parent`.
 *
 * Trust boundary note: `safety_scan` metadata is supplied by the paired
 * companion device under the v1.1 contract while `intelligibility_score` is
 * independently bounded server-side. Parents who want strict manual approval
 * regardless of client `allow_ai_instant_decision` or `safety_scan` can set
 * `video_permission_ai_enabled.<child_id> = false` in the private relay policy
 * file, which forces escalation to `awaiting_parent`.
 */
import { sanitizePlainText } from './sanitize.ts';
import type {
  VideoPermissionDecidedBy,
  VideoPermissionDecision,
  VideoPermissionRequest,
  VideoPermissionSafetyFlag,
} from './types.ts';

export const VIDEO_PERMISSION_UNDO_WINDOW_MS = 10 * 60 * 1000;
export const VIDEO_PERMISSION_MIN_INTELLIGIBILITY = 0.6;
export const VIDEO_PERMISSION_MAX_AUTO_PROFANITY_COUNT = 1;
export const VIDEO_PERMISSION_MAX_AUTO_PROFANITY_PER_MIN = 0.25;
export const VIDEO_PERMISSION_EXCESSIVE_PROFANITY_COUNT = 5;
export const VIDEO_PERMISSION_EXCESSIVE_PROFANITY_PER_MIN = 1.5;

const HARD_BLOCK_FLAGS: ReadonlySet<VideoPermissionSafetyFlag> = new Set(['dangerous_activity']);
const HIGH_RISK_FLAGS: ReadonlySet<VideoPermissionSafetyFlag> = new Set([
  'profanity_excessive',
  'inappropriate_mature',
  'violence',
]);
const UNCERTAIN_FLAGS: ReadonlySet<VideoPermissionSafetyFlag> = new Set([
  'clickbait_slop',
  'unverified_channel',
]);

export interface ServerIntelligibilityVerdict {
  score: number;
  cleanText: string;
  reason: string | null;
}

export interface VideoPermissionPolicyVerdict {
  action: 'approve' | 'decline' | 'escalate';
  decision: VideoPermissionDecision;
  decided_by: VideoPermissionDecidedBy;
  reply_message: string | null;
  undoable_until: string | null;
  requires_parent_pin: boolean;
  effective_intelligibility_score: number;
  reason_code: string;
}

const WORD_RE = /\p{L}{2,}/gu;
const ASCII_WORD_RE = /^[A-Za-z]+$/;
const VOWEL_RE = /[aeiouy]/i;
const CONSONANT_RUN_RE = /[bcdfghjklmnpqrstvwxz]{5,}/i;
const REPEAT_CHAR_RE = /(.)\1{4,}/u;

/**
 * Deterministic server-side intelligibility floor so a spoofed client
 * `intelligibility_score` cannot auto-approve gibberish or keyboard mash.
 */
export function computeServerIntelligibilityScore(rawText: string): ServerIntelligibilityVerdict {
  const cleanText = sanitizePlainText(rawText, 500);
  const chars = [...cleanText];
  if (chars.length < 10) {
    return { score: 0, cleanText, reason: 'too_short' };
  }
  const nonSpace = chars.filter((c) => c !== ' ');
  if (nonSpace.length < 8) {
    return { score: 0.1, cleanText, reason: 'too_few_characters' };
  }

  const freq = new Map<string, number>();
  for (const ch of nonSpace) {
    const low = ch.toLowerCase();
    freq.set(low, (freq.get(low) ?? 0) + 1);
  }
  const maxFreq = Math.max(...freq.values());
  if (freq.size < 5 || maxFreq / nonSpace.length >= 0.5 || REPEAT_CHAR_RE.test(cleanText)) {
    return { score: 0.2, cleanText, reason: 'repetitive_text' };
  }

  const words = cleanText.match(WORD_RE) ?? [];
  const distinctWords = new Set(words.map((w) => w.toLowerCase()));
  if (words.length < 2 || distinctWords.size < 2) {
    return { score: 0.25, cleanText, reason: 'too_few_words' };
  }

  const longAscii = words.filter((w) => w.length >= 4 && ASCII_WORD_RE.test(w));
  if (longAscii.length > 0) {
    const plausible = longAscii.filter((w) => VOWEL_RE.test(w) && !CONSONANT_RUN_RE.test(w));
    if (plausible.length / longAscii.length < 0.6) {
      return { score: 0.3, cleanText, reason: 'implausible_words' };
    }
  }

  const base = distinctWords.size >= 4 && chars.length >= 20 ? 0.95 : 0.75;
  return { score: base, cleanText, reason: null };
}

/**
 * Evaluate a validated `bobochang.youtube.video_permission.v1` request
 * deterministically with strict zero-owner-brain isolation.
 */
export interface VideoPermissionPolicyOptions {
  /**
   * Optional parent-owned kill switch from `RelayPolicyProvider`. When
   * explicitly `false`, instant AI approval is disabled server-side even if
   * the child device sets `allow_ai_instant_decision: true`.
   */
  parentAllowAiInstantDecision?: boolean | null;
}

export function evaluateVideoPermissionPolicy(
  request: VideoPermissionRequest,
  nowMs: number = Date.now(),
  undoWindowMs: number = VIDEO_PERMISSION_UNDO_WINDOW_MS,
  options?: VideoPermissionPolicyOptions,
): VideoPermissionPolicyVerdict {
  const { safety_scan } = request;
  const parentDisabledAi = options?.parentAllowAiInstantDecision === false;
  const allow_ai_instant_decision = request.allow_ai_instant_decision && !parentDisabledAi;
  const flags = new Set<VideoPermissionSafetyFlag>(safety_scan.flags);
  const serverCheck = computeServerIntelligibilityScore(request.explanation_text);
  const clampedClient = Number.isFinite(request.intelligibility_score)
    ? Math.max(0, Math.min(1, request.intelligibility_score))
    : 0;
  const effectiveScore = Math.min(clampedClient, serverCheck.score);
  const undoUntilIso = new Date(nowMs + undoWindowMs).toISOString();

  const hasHardBlockFlag = [...flags].some((f) => HARD_BLOCK_FLAGS.has(f));
  const hasExcessiveProfanity =
    flags.has('profanity_excessive') ||
    safety_scan.profanity_count >= VIDEO_PERMISSION_EXCESSIVE_PROFANITY_COUNT ||
    safety_scan.profanity_per_minute >= VIDEO_PERMISSION_EXCESSIVE_PROFANITY_PER_MIN;
  const hasHighRiskFlag = hasExcessiveProfanity || [...flags].some((f) => HIGH_RISK_FLAGS.has(f));
  const hasUncertainFlag = [...flags].some((f) => UNCERTAIN_FLAGS.has(f));

  // 1. Hard-blocked / dangerous items ALWAYS decline and require parent PIN override.
  if (safety_scan.risk_level === 'blocked' || hasHardBlockFlag) {
    return {
      action: 'decline',
      decision: 'declined_by_ai',
      decided_by: 'ai_policy',
      reply_message:
        'This video was flagged as unsafe or blocked, so it cannot be watched right now. A parent can review it in the parent app.',
      undoable_until: undoUntilIso,
      requires_parent_pin: true,
      effective_intelligibility_score: effectiveScore,
      reason_code: hasHardBlockFlag ? 'dangerous_activity_blocked' : 'risk_blocked',
    };
  }

  // 2. High-risk, excessive profanity, mature, or violent items NEVER auto-approve.
  if (safety_scan.risk_level === 'high' || hasHighRiskFlag) {
    if (allow_ai_instant_decision) {
      return {
        action: 'decline',
        decision: 'declined_by_ai',
        decided_by: 'ai_policy',
        reply_message: hasExcessiveProfanity
          ? 'This video has too much rough language for automatic approval. A parent can still review your request.'
          : 'This video looks too mature or high-risk for automatic approval. A parent can review your request.',
        undoable_until: undoUntilIso,
        requires_parent_pin: false,
        effective_intelligibility_score: effectiveScore,
        reason_code: hasExcessiveProfanity ? 'profanity_excessive' : 'high_risk',
      };
    }
    return {
      action: 'escalate',
      decision: 'awaiting_parent',
      decided_by: 'parent',
      reply_message: null,
      undoable_until: null,
      requires_parent_pin: false,
      effective_intelligibility_score: effectiveScore,
      reason_code: 'high_risk_escalated_to_parent',
    };
  }

  // 3. Low risk + intelligible + instant AI enabled + clean flags -> instant approval + 10m undo audit.
  if (
    safety_scan.risk_level === 'low' &&
    allow_ai_instant_decision &&
    effectiveScore >= VIDEO_PERMISSION_MIN_INTELLIGIBILITY &&
    !hasUncertainFlag &&
    safety_scan.profanity_count <= VIDEO_PERMISSION_MAX_AUTO_PROFANITY_COUNT &&
    safety_scan.profanity_per_minute <= VIDEO_PERMISSION_MAX_AUTO_PROFANITY_PER_MIN
  ) {
    return {
      action: 'approve',
      decision: 'approved_by_ai',
      decided_by: 'ai_policy',
      reply_message: 'Approved! Thanks for giving a clear reason for wanting to watch this video.',
      undoable_until: undoUntilIso,
      requires_parent_pin: false,
      effective_intelligibility_score: effectiveScore,
      reason_code: 'low_risk_intelligible',
    };
  }

  // 4. Medium risk, uncertain flags, low intelligibility, or instant AI off -> parent triage.
  const reasonCode = parentDisabledAi
    ? 'ai_instant_disabled_by_parent_policy'
    : !allow_ai_instant_decision
      ? 'ai_instant_disabled'
    : safety_scan.risk_level === 'medium'
      ? 'medium_risk'
      : effectiveScore < VIDEO_PERMISSION_MIN_INTELLIGIBILITY
        ? (serverCheck.reason ?? 'low_intelligibility')
        : hasUncertainFlag
          ? 'uncertain_flags'
          : 'moderate_profanity';

  return {
    action: 'escalate',
    decision: 'awaiting_parent',
    decided_by: 'parent',
    reply_message: null,
    undoable_until: null,
    requires_parent_pin: false,
    effective_intelligibility_score: effectiveScore,
    reason_code: reasonCode,
  };
}
