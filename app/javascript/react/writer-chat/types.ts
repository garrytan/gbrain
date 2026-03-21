export interface PostContext {
  id: number;
  title: string;
  subtitle: string;
  body: string;             // raw markdown body
  body_html: string;        // server-rendered HTML (via markdown_with_embeds)
  tldr: string;
  tldr_html?: string;       // server-rendered HTML (via markdown)
  image_caption?: string;
  image_caption_html?: string; // server-rendered HTML (via inline_markdown)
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

export interface ResearchBriefingItem {
  type: 'statistic' | 'quote' | 'story' | 'event' | 'policy';
  content: string;
  source_url?: string;
  source_label: string;
  speaker?: string;
  context?: string;
}

export interface ResearchBriefingSection {
  title: string;
  summary: string;
  items: ResearchBriefingItem[];
  sources?: Array<{ url: string; title?: string; domain: string }>;
}

export interface ResearchBriefing {
  topic_summary: string;
  sections: ResearchBriefingSection[];
  key_figures?: Array<{
    name: string;
    role: string;
    key_facts: string[];
    key_quotes?: string[];
    source_urls: string[];
  }>;
  open_questions?: Array<{ question: string; context: string }>;
  narrative_threads?: Array<{
    angle: string;
    supporting_evidence: string[];
    potential_strength: 'strong' | 'moderate' | 'speculative';
  }>;
}

export interface ResearchData {
  briefing: ResearchBriefing | null;
  key_facts: string[];
  sources: Array<{ title: string; url: string; source_type: string }>;
}

export interface EditNote {
  type: 'revise_section' | 'revise_full' | 'enhance_outline' | 'source_audit' | 'revise_research' | 'generate_body';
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

export interface VoiceOption {
  id: number;
  name: string;
  owner_name: string;
  is_primary: boolean;
}

export interface ContextOption {
  id: number;
  name: string;
  slug: string;
  is_global: boolean;
}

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
  voiceSettings?: {
    postVoiceId: number | null;
    postContextId: number | null;
    overrideVoiceId: number | null;
    overrideContextId: number | null;
    availableVoices: VoiceOption[];
    availableContexts: ContextOption[];
  };
}
