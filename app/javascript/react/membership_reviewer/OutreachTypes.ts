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
