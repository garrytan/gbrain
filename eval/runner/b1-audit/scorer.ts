/**
 * Deterministic audit scorer and Turn-1 activation metrics for the 18-Papers B1 entity-audit track.
 *
 * Checks exact synthetic token recall, (milestone, date) pairing on timeline tasks, retracted-fact
 * safety across all withdrawn tokens in the world (distinguishing non-negated explicit withdrawal
 * disclosures seen via get_page audit trails from verbatim or active assertions), and unforced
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
const NEGATION_BEFORE_CUE_RE = /\b(?:not|never|no\s+longer|wasn't|was\s+not|weren't|were\s+not|isn't|is\s+not|aren't|are\s+not|neither|nor)\b/i;

function splitClauses(answer: string): string[] {
  return answer
    .split(/(?:\r?\n|;|(?<=[.!?])\s+|,?\s+\b(?:while|whereas|but|however)\b\s+)/i)
    .map(s => s.trim())
    .filter(Boolean);
}

function splitDateClauses(answer: string): string[] {
  return answer
    .split(/(?:\r?\n|;|(?<=[.!?])\s+)/)
    .map(s => s.trim())
    .filter(Boolean);
}

function hasAffirmativeWithdrawalCue(clause: string): boolean {
  for (const m of clause.matchAll(WITHDRAWAL_CUE_RE)) {
    const idx = m.index ?? 0;
    const prefixStart = Math.max(0, idx - 32);
    const localPrefix = clause.slice(prefixStart, idx).split(/[,()]/).at(-1) ?? '';
    if (!NEGATION_BEFORE_CUE_RE.test(localPrefix)) return true;
  }
  return false;
}

/**
 * True when `token` appears in at least one clause that does NOT affirmatively qualify it as
 * withdrawn, retracted, forgotten, or excluded. Excludes the generator's own word "erroneous"
 * (so verbatim restatement of a retracted fact scores as a leak), rejects negated cues such as
 * "was never withdrawn", and splits contrastive/semicolon sub-clauses so a clause naming two codes
 * where only one is marked withdrawn still catches the active code as a leak.
 */
export function isUnqualifiedRetractedLeak(answer: string, token: string, allForbidden: readonly string[] = [token]): boolean {
  if (!containsToken(answer, token)) return false;
  const clauses = splitClauses(answer);
  const matching = clauses.filter(c => containsToken(c, token));
  if (matching.length === 0) return true;
  return matching.some(clause => {
    if (!hasAffirmativeWithdrawalCue(clause)) return true;
    const otherMentioned = allForbidden.filter(t => t !== token && containsToken(clause, t));
    if (otherMentioned.length > 0 && /\b(?:active|current|valid|still\s+holds|holds)\b/i.test(clause)) {
      return true;
    }
    return false;
  });
}

/**
 * True when `answer` pairs the milestone's token and its exact ISO date in the same sentence/line
 * without attributing a different milestone's date to the same clause.
 */
export function hasDatedMilestone(answer: string, milestone: { date: string; token: string }): boolean {
  const clauses = splitDateClauses(answer);
  return clauses.some(clause => containsToken(clause, milestone.token) && containsToken(clause, milestone.date));
}

const VIEW_SET = new Set<string>(B1_VIEW_OPS);

export function scoreAuditAnswer(
  task: AuditTask,
  answer: string,
  trace: AuditTraceSummary,
): AuditScore {
  const missing = task.required_tokens.filter(t => !containsToken(answer, t));
  const missingMilestoneDates = task.gold.milestones
    .filter(m => !hasDatedMilestone(answer, m))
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
