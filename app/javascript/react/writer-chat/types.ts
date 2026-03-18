export interface PostContext {
  id: number;
  title: string;
  subtitle: string;
  body: string;             // raw markdown body
  body_html: string;        // server-rendered HTML (via markdown_with_embeds)
  tldr: string;
  generated_at: string | null;
  generation_status: string;
  generation_tier: string | null;
  channels: string[];
}

export interface OutlineSection {
  header: string;
  theme: string;
  key_points: string[];
  evidence_notes?: string[];
}

export interface Outline {
  article_type: string;
  hook: string;
  closing: string;
  sections: OutlineSection[];
}

export interface ResearchData {
  briefing: string;
  key_facts: string[];
  sources: Array<{ title: string; url: string; source_type: string }>;
}

export interface EditNote {
  type: 'revise_section' | 'revise_full' | 'enhance_outline' | 'source_audit';
  section_index?: number;
  section_header?: string;
  editorial_notes?: string;
  research_context?: string;
  new_sources?: string[];
  status: 'pending' | 'executing' | 'done' | 'failed';
  error?: string;
}

export interface EditPlan {
  strategy: string;
  notes_summary: string;
  edits: EditNote[];
}

export interface Message {
  id: number;
  role: 'user' | 'assistant';
  content: string;
  html?: string;
  created_at: string;
  metadata?: Record<string, unknown>;
}

export interface ToolCard {
  name: string;
  displayName: string;
  status: 'running' | 'done';
  summary?: string;
  durationMs?: number;
  query?: string;
}

export type StreamingBlock =
  | { type: 'thinking'; content: string }
  | { type: 'tool'; tool: ToolCard }
  | { type: 'answer'; content: string };

export interface WriterChatProps {
  post: PostContext;
  outline: Outline | null;
  research: ResearchData | null;
  conversationId: number;
  messages: Message[];
  editPlan: EditPlan | null;
  csrfToken: string;
  executeUrl: string;
  streamUrl: string;
  backUrl: string;             // URL to go back to post edit page
  isJobRunning: boolean;
}
