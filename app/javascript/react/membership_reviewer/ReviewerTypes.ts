// Shared types for MembershipReviewer and its sub-components

import type { SocialConnection, ScreeningFlag, Memory } from '../shared/types';
import type { OutreachData } from './OutreachTypes';

export interface Screening {
  affinity_score: number | null;
  affinity_reasoning: string | null;
  admin_summary: string | null;
  recommendation: string | null;
  flags: ScreeningFlag[] | null;
}

export interface DeliveryEvent {
  event_type: string;
  at: string;
}

export interface WelcomeEmail {
  id: number;
  status: string;
  subject: string | null;
  body: string | null;
  generated_subject: string | null;
  generated_body: string | null;
  final_subject: string | null;
  final_body: string | null;
  edited: boolean;
  diff: string | null;
  generated_at: string | null;
  approved_at: string | null;
  sent_at: string | null;
  error_message: string | null;
  sent_message_id: string | null;
  retry_count: number;
  delivery_events: DeliveryEvent[];
}

export interface ApplicantUser {
  id: number;
  name: string | null;
  email: string;
  location: string | null;
  why_join: string | null;
  civic_issues: string | null;
  most_broken: string | null;
  influential_leader: string | null;
  grew_up: string | null;
  civic_anger_story: string | null;
}

export interface MembershipData {
  id: number;
  status: string;
  membership_version: number;
  skipped_at: string | null;
  user: ApplicantUser;
  applied_at: string | null;
  approved_at: string | null;
  approved_by: { id: number; name: string } | null;
  lifetime: boolean;
  memories: Memory[];
  screening: Screening | null;
  social_connections: SocialConnection[];
  welcome_email: WelcomeEmail | null;
  outreach?: OutreachData;
}

// Lightweight sidebar item from server (list endpoint)
export interface ListItem {
  id: number;
  label: string;
  sub_label: string;
  status: string;
  score: number | null;
  outreach_step?: string | null;
  exchange_count?: number | null;
  last_activity_at?: string | null;
  awaiting_reply?: boolean;
}

// Server list response shape
export interface ListResponse {
  items: ListItem[];
  counts: Record<string, number>;
  page: number;
  pages: number;
  has_more: boolean;
}

export interface MembershipReviewerProps {
  reviewUrl: string;
  detailUrl: string;
  csrfToken: string;
  initialId?: number;
}
