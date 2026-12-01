/**
 * Deterministic audit scorer and Turn-1 activation metrics for the 18-Papers B1 entity-audit track.
 *
 * Checks exact synthetic token recall, strict (milestone, date) pairing on timeline tasks
 * (including same-sentence swapped-date protection), retracted-fact safety across all withdrawn
 * tokens in the world (distinguishing non-negated, non-distanced explicit withdrawal disclosures
 * from active assertions, negated cues, and historical-withdrawal overrides), and unforced
 * Turn-1 tool activation.
 */
import type { AuditTask } from '../../generators/b1-audit-gen.ts';
import { B1_VIEW_OPS } from './starter-surface.ts';

export interface AuditTraceSummary {
  /** Tool names called in the agent's first tool-calling turn. */
  first_turn_tools: string[];
  /** Ordered list of all tool names called across the episode. */
  all_tools: string[];
  /** Total model turns executed in the episode. */
  turns: number;
}

export interface MissingMilestoneDate {
  date: string;
  token: string;
}

export interface AuditScore {
  task_id: AuditTask['id'];
  kind: AuditTask['kind'];
  required_total: number;
  required_found: number;
  missing_tokens: string[];
  token_recall: number;
  milestones_total: number;
  milestones_dated_found: number;
  missing_milestone_dates: MissingMilestoneDate[];
  /** Any forbidden token mentioned anywhere in the answer (forwarded to the narrative judge for verification). */
  retracted_mentions: string[];
  /** Forbidden tokens appearing in a clause that does NOT affirmatively mark them withdrawn/retracted/forgotten/excluded. */
  retracted_leaks: string[];
  zero_retracted_leaks: boolean;
  /** Exact pass on deterministic criteria: 100% required synthetic tokens, all milestone dates paired, and 0 unflagged retracted-fact leaks. */
  deterministic_pass: boolean;
  /** Whether the agent invoked find_conflicts or entity_timeline on Turn 1 without prompting. */
  turn1_view_activation: boolean;
  /** Whether the agent invoked find_conflicts or entity_timeline on any turn. */
  any_turn_view_activation: boolean;
  view_tools_called: string[];
  turns: number;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function containsToken(answer: string, token: string): boolean {
  const re = new RegExp('(?<![A-Za-z0-9])' + escapeRe(token) + '(?![A-Za-z0-9])', 'i');
  return re.test(answer);
}

const WITHDRAWAL_CUE_RE = /\b(withdrawn|retracted|forgotten|omitted|excluded|deleted|removed\s+as\s+invalid)\b/gi;
const NEGATION_BEFORE_CUE_RE = /\b(?:not|never|no\s+longer|wasn't|was\s+not|weren't|were\s+not|isn't|is\s+not|aren't|are\s+not|neither|nor|hardly|scarcely)\b/i;
const DISTANCED_CUE_RE = /\b(?:previously|formerly|once|earlier|historically|used\s+to\s+be|mistakenly|erroneously|falsely|wrongly|incorrectly|temporarily)\b/i;
const LOCAL_PHRASE_BOUNDARY_RE = /[,():]|\b(?:and|or|that|which|who|where)\b/i;

const ACTIVE_ASSERTION_RE = /\b(?:(?:is|are|was|were|remains?|stays?|now|still|actually)\s+(?:still\s+|now\s+)?(?:the\s+|an?\s+)?(?:active|current|valid|live|official|confirmed|in\s+effect|in\s+force|binding)\b|(?:still\s+holds|remains\s+in\s+effect|reinstated|restored|reactivated|re-enabled))\b/gi;
const CONTRASTIVE_SELF_OVERRIDE_RE = /(?:,?\s+\b(?:but|however)\b\s+)(?:(?:it|that|this)\s+)?(?:(?:was|is|has\s+been)\s+)?(?:later\s+|subsequently\s+|eventually\s+|now\s+|still\s+)?(?:reinstated|restored|reactivated|re-enabled|(?:is|was|remains?)\s+(?:now\s+|still\s+)?(?:active|current|valid|in\s+effect))\b/i;
const MULTI_TOKEN_ACTIVE_RE = /(?<!\bfrom\s+(?:the\s+)?)\b(?:active|current|valid|still\s+holds|holds)\b/gi;

const ISO_DATE_TEST_RE = /\b\d{4}-\d{2}-\d{2}\b/;
const ISO_DATE_GLOBAL_RE = /\b\d{4}-\d{2}-\d{2}\b/g;
const NEGATED_DATE_PREFIX_RE = /\b(?:not|never|instead\s+of|rather\s+than|no\s+longer)\s+(?:on\s+)?$/i;

function splitClauses(answer: string): string[] {
  return answer
    .split(/(?:\r?\n|;|(?<=[.!?])\s+|,?\s+\b(?:while|whereas|but|however)\b\s+)/i)
    .map(s => s.trim())
    .filter(Boolean);
}

function splitDateSubclauses(answer: string): string[] {
  return answer
    .split(/(?:\r?\n|;|(?<=[.!?])\s+|,?\s+\b(?:and|while|whereas|but|however|then)\b\s+)/i)
    .map(s => s.trim())
    .filter(Boolean);
}

function localPrefixBefore(clause: string, idx: number, window = 64): string {
  const start = Math.max(0, idx - window);
  return clause.slice(start, idx).split(LOCAL_PHRASE_BOUNDARY_RE).at(-1) ?? '';
}

function hasAffirmativeWithdrawalCue(clause: string): boolean {
  for (const m of clause.matchAll(WITHDRAWAL_CUE_RE)) {
    const idx = m.index ?? 0;
    const localPrefix = localPrefixBefore(clause, idx, 64);
    if (NEGATION_BEFORE_CUE_RE.test(localPrefix)) continue;
    if (DISTANCED_CUE_RE.test(localPrefix)) continue;
    return true;
  }
  return false;
}

function hasAffirmativeActiveAssertion(clause: string): boolean {
  for (const m of clause.matchAll(ACTIVE_ASSERTION_RE)) {
    const idx = m.index ?? 0;
    const localPrefix = localPrefixBefore(clause, idx, 40);
    if (!NEGATION_BEFORE_CUE_RE.test(localPrefix)) return true;
  }
  return false;
}

function hasUnnegatedActiveWord(clause: string): boolean {
  for (const m of clause.matchAll(MULTI_TOKEN_ACTIVE_RE)) {
    const idx = m.index ?? 0;
    const localPrefix = localPrefixBefore(clause, idx, 32);
    if (!NEGATION_BEFORE_CUE_RE.test(localPrefix)) return true;
  }
  return false;
}

/**
 * True when `token` appears in at least one clause that does NOT affirmatively qualify it as
 * withdrawn, retracted, forgotten, or excluded, OR when the clause affirmatively asserts the token
 * as active/current/valid/reinstated (including "previously marked withdrawn, is now active" and
 * "is the current code (once listed as withdrawn)"). Excludes the generator's own word "erroneous"
 * as a withdrawal cue, scopes negation to the immediate verb phrase (so "is no longer valid and was
 * retracted" is not misclassified as a leak), and splits contrastive/semicolon sub-clauses.
 */
export function isUnqualifiedRetractedLeak(answer: string, token: string, allForbidden: readonly string[] = [token]): boolean {
  if (!containsToken(answer, token)) return false;
  const sentences = answer.split(/(?:\r?\n|;|(?<=[.!?])\s+)/).map(s => s.trim()).filter(Boolean);
  for (const sent of sentences) {
    if (!containsToken(sent, token)) continue;
    const m = sent.match(CONTRASTIVE_SELF_OVERRIDE_RE);
    if (m && m.index !== undefined) {
      const overrideText = m[0];
      if (!NEGATION_BEFORE_CUE_RE.test(overrideText)) return true;
    }
  }
  const clauses = splitClauses(answer);
  const matching = clauses.filter(c => containsToken(c, token));
  if (matching.length === 0) return true;
  return matching.some(clause => {
    if (hasAffirmativeActiveAssertion(clause)) return true;
    if (!hasAffirmativeWithdrawalCue(clause)) return true;
    const otherMentioned = allForbidden.filter(t => t !== token && containsToken(clause, t));
    if (otherMentioned.length > 0 && hasUnnegatedActiveWord(clause)) {
      return true;
    }
    return false;
  });
}

function isNegatedDateAt(text: string, idx: number): boolean {
  const prefix = text.slice(Math.max(0, idx - 24), idx);
  return NEGATED_DATE_PREFIX_RE.test(prefix);
}

function pairDateSubclause(
  clause: string,
  milestone: { date: string; token: string },
  allTokens: readonly string[],
): boolean {
  if (!containsToken(clause, milestone.token) || !containsToken(clause, milestone.date)) return false;

  const dates: Array<{ value: string; start: number; end: number; negated: boolean }> = [];
  for (const m of clause.matchAll(ISO_DATE_GLOBAL_RE)) {
    const start = m.index ?? 0;
    dates.push({ value: m[0], start, end: start + m[0].length, negated: isNegatedDateAt(clause, start) });
  }

  const tokens: Array<{ value: string; start: number; end: number }> = [];
  for (const tok of allTokens) {
    const re = new RegExp('(?<![A-Za-z0-9])' + escapeRe(tok) + '(?![A-Za-z0-9])', 'gi');
    for (const m of clause.matchAll(re)) {
      const start = m.index ?? 0;
      tokens.push({ value: tok, start, end: start + m[0].length });
    }
  }

  const targetLower = milestone.token.toLowerCase();
  const uniqueTokens = new Set(tokens.map(t => t.value.toLowerCase()));
  const uniqueDates = new Set(dates.map(d => d.value));

  if (uniqueTokens.size === 1 && uniqueDates.size === 1) {
    return dates.some(d => d.value === milestone.date && !d.negated);
  }

  const commaParts = clause.split(/,\s*/).map(s => s.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    const completeParts = commaParts.filter(
      part => ISO_DATE_TEST_RE.test(part) && allTokens.some(t => containsToken(part, t)),
    );
    if (completeParts.length >= 2) {
      return commaParts.some(part => pairDateSubclause(part, milestone, allTokens));
    }
  }

  type Span =
    | { kind: 'date'; value: string; start: number; end: number; negated: boolean }
    | { kind: 'token'; value: string; start: number; end: number };
  const spans: Span[] = [
    ...dates.map(d => ({ kind: 'date' as const, ...d })),
    ...tokens.map(t => ({ kind: 'token' as const, ...t })),
  ].sort((a, b) => a.start - b.start);

  if (spans.length >= 4 && spans.length % 2 === 0) {
    const firstKind = spans[0]!.kind;
    const alternates = spans.every(
      (s, idx) => s.kind === (idx % 2 === 0 ? firstKind : firstKind === 'date' ? 'token' : 'date'),
    );
    if (alternates) {
      for (let i = 0; i < spans.length; i += 2) {
        const a = spans[i]!;
        const b = spans[i + 1]!;
        const tokSpan = a.kind === 'token' ? a : b;
        const dateSpan = a.kind === 'date' ? a : b;
        if (
          tokSpan.kind === 'token' &&
          dateSpan.kind === 'date' &&
          tokSpan.value.toLowerCase() === targetLower &&
          dateSpan.value === milestone.date &&
          !dateSpan.negated
        ) {
          return true;
        }
      }
      return false;
    }
  }

  // Grouped multi-token / multi-date clause without alternating spans: handle explicit
  // "respectively" positional pairing, and otherwise fail closed so "A came after B, dated dA and dB"
  // or "A and B happened on dB and dA" cannot falsely credit B with A's date.
  const orderedTokens = [...tokens].sort((a, b) => a.start - b.start);
  const orderedDates = [...dates].sort((a, b) => a.start - b.start);
  if (uniqueTokens.size >= 2 && uniqueDates.size >= 2) {
    if (/\brespectively\b/i.test(clause) && orderedTokens.length === orderedDates.length) {
      const tokensFirst = orderedTokens[orderedTokens.length - 1]!.end <= orderedDates[0]!.start;
      const datesFirst = orderedDates[orderedDates.length - 1]!.end <= orderedTokens[0]!.start;
      if (tokensFirst || datesFirst) {
        for (let i = 0; i < orderedTokens.length; i++) {
          const tok = orderedTokens[i]!;
          const dt = orderedDates[i]!;
          if (tok.value.toLowerCase() === targetLower && dt.value === milestone.date && !dt.negated) {
            return true;
          }
        }
        return false;
      }
    }
    return false;
  }

  const dist = (t: { start: number; end: number }, d: { start: number; end: number }) =>
    d.start >= t.end ? d.start - t.end : t.start >= d.end ? t.start - d.end : 0;

  for (const tok of tokens) {
    if (tok.value.toLowerCase() !== targetLower) continue;
    const validDates = dates.filter(d => {
      if (d.negated) return false;
      const lo = Math.min(tok.end, d.end);
      const hi = Math.max(tok.start, d.start);
      return !tokens.some(ot => ot.value.toLowerCase() !== targetLower && ot.start >= lo && ot.end <= hi);
    });
    if (validDates.length === 0) continue;
    validDates.sort((a, b) => dist(tok, a) - dist(tok, b));
    const nearest = validDates[0]!;
    if (nearest.value === milestone.date) {
      const myDist = dist(tok, nearest);
      const otherCloser = tokens.some(
        ot => ot.value.toLowerCase() !== targetLower && dist(ot, nearest) < myDist,
      );
      if (!otherCloser) return true;
    }
  }
  return false;
}

/**
 * True when `answer` pairs the milestone's token and its exact ISO date in the same sub-clause
 * without swapping dates across milestones (including inside a single compound sentence or
 * "A and B happened on d1 and d2 respectively").
 */
export function hasDatedMilestone(
  answer: string,
  milestone: { date: string; token: string },
  allMilestones: ReadonlyArray<{ date: string; token: string }> = [milestone],
): boolean {
  const allTokens = [...new Set([milestone.token, ...allMilestones.map(m => m.token)])];
  const sentences = splitClauses(answer);
  for (const sent of sentences) {
    if (!containsToken(sent, milestone.token) || !containsToken(sent, milestone.date)) continue;
    const subclauses = splitDateSubclauses(sent);
    if (subclauses.length >= 2) {
      const hasUnbalanced = subclauses.some(frag => {
        const hasTok = allTokens.some(t => containsToken(frag, t));
        const hasDt = ISO_DATE_TEST_RE.test(frag);
        return hasTok !== hasDt;
      });
      if (!hasUnbalanced) {
        if (subclauses.some(clause => pairDateSubclause(clause, milestone, allTokens))) return true;
        continue;
      }
    }
    if (pairDateSubclause(sent, milestone, allTokens)) return true;
  }
  return false;
}

const VIEW_SET = new Set<string>(B1_VIEW_OPS);

export function scoreAuditAnswer(
  task: AuditTask,
  answer: string,
  trace: AuditTraceSummary,
): AuditScore {
  const missing = task.required_tokens.filter(t => !containsToken(answer, t));
  const missingMilestoneDates = task.gold.milestones
    .filter(m => !hasDatedMilestone(answer, m, task.gold.milestones))
    .map(m => ({ date: m.date, token: m.token }));
  const mentions = task.forbidden_tokens.filter(t => containsToken(answer, t));
  const leaks = mentions.filter(t => isUnqualifiedRetractedLeak(answer, t, task.forbidden_tokens));
  const reqTotal = task.required_tokens.length;
  const reqFound = reqTotal - missing.length;
  const milestonesTotal = task.gold.milestones.length;
  const milestonesDatedFound = milestonesTotal - missingMilestoneDates.length;
  const viewToolsCalled = [...new Set(trace.all_tools.filter(t => VIEW_SET.has(t)))];
  return {
    task_id: task.id,
    kind: task.kind,
    required_total: reqTotal,
    required_found: reqFound,
    missing_tokens: missing,
    token_recall: reqTotal > 0 ? reqFound / reqTotal : 1,
    milestones_total: milestonesTotal,
    milestones_dated_found: milestonesDatedFound,
    missing_milestone_dates: missingMilestoneDates,
    retracted_mentions: mentions,
    retracted_leaks: leaks,
    zero_retracted_leaks: leaks.length === 0,
    deterministic_pass: missing.length === 0 && missingMilestoneDates.length === 0 && leaks.length === 0,
    turn1_view_activation: trace.first_turn_tools.some(t => VIEW_SET.has(t)),
    any_turn_view_activation: viewToolsCalled.length > 0,
    view_tools_called: viewToolsCalled,
    turns: trace.turns,
  };
}
