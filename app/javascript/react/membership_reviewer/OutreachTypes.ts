// Outreach-specific types for MembershipReviewer
export interface OutreachThreadMessage {
  type: 'outbound' | 'inbound';
  at: string;
  subject?: string | null;
  body: string | null;
  step?: string | null;
  status?: string;
  from?: string;
}

export interface OutreachDraft {
  id: number;
  step: string | null;
  status: string;
  subject: string | null;
  body: string | null;
  generated_subject: string | null;
  generated_body: string | null;
}

export interface ScoreHistoryEntry {
  score: number;
  previous_score: number | null;
  delta: number | null;
  scored_at: string;
  trigger: string;
}

export interface OutreachDraftByStep {
  id: number;
  step: string | null;
  status: string;
  subject: string | null;
  body: string | null;
  generated_subject: string | null;
  generated_body: string | null;
  final_subject: string | null;
  final_body: string | null;
  sent_at: string | null;
  approved_at: string | null;
  metadata?: Record<string, string> | null;
}

export interface OutreachData {
  step: string | null;
  conversation_id: number | null;
  shared_personal_example: boolean;
  extracted_profile_data: Record<string, { value: string; confidence: string; extracted_at: string }> | null;
  score_history: ScoreHistoryEntry[] | null;
  conversation_thread: OutreachThreadMessage[];
  current_draft: OutreachDraft | null;
  drafts: OutreachDraftByStep[];
}

// ─── Thread Helpers ─────────────────────────────────────────────
//
// findTriggeringReply: For step N (N≥2), finds the last inbound message
// BEFORE step N's outbound — the applicant reply that triggered step N.
//
// hasReplyAfterStep: Checks if any inbound message exists AFTER step N's
// outbound — used to decide whether to show "Simulate Reply".
//
//   thread (sorted by at):
//     outbound step_1 → inbound(reply_1) → outbound step_2 → inbound(reply_2) → outbound step_3
//                        ↑                                     ↑
//                        triggeringReply for step_2             triggeringReply for step_3
//

/**
 * Find the last inbound message before a step's outbound.
 * Returns the "triggering reply" — the applicant message that prompted this step.
 * Returns null for step_1 (no prior reply) or if step has no outbound yet.
 */
export function findTriggeringReply(
  thread: OutreachThreadMessage[],
  step: string,
): OutreachThreadMessage | null {
  const outbound = thread.filter(m => m.type === 'outbound' && m.step === step);
  const lastOutbound = outbound.length > 0 ? outbound[outbound.length - 1] : null;
  if (!lastOutbound) return null;

  const outboundIdx = thread.indexOf(lastOutbound);
  for (let i = outboundIdx - 1; i >= 0; i--) {
    if (thread[i].type === 'inbound') return thread[i];
  }
  return null;
}

/**
 * Check if any inbound message exists after a step's outbound.
 * Used to decide whether "Simulate Reply" should be shown (only when no reply yet).
 */
export function hasReplyAfterStep(
  thread: OutreachThreadMessage[],
  step: string,
): boolean {
  const outbound = thread.filter(m => m.type === 'outbound' && m.step === step);
  const lastOutbound = outbound.length > 0 ? outbound[outbound.length - 1] : null;
  if (!lastOutbound) return false;

  const outboundIdx = thread.indexOf(lastOutbound);
  for (let i = outboundIdx + 1; i < thread.length; i++) {
    if (thread[i].type === 'inbound') return true;
  }
  return false;
}
