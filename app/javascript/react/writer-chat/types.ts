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
  image_workshop?: any;     // ImageWorkshopData from server (initial load)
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
  type: 'revise' | 'revise_section' | 'revise_full' | 'enhance_outline' | 'source_audit' | 'revise_research' | 'generate_body' | 'set_featured_image' | 'synthesize_versions' | 'apply_fact_check';
  description?: string;
  section_index?: number;
  section_header?: string;
  editorial_notes?: string;
  research_context?: string;
  new_sources?: string[];
  media_id?: number;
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

export interface VersionEntry {
  id: number;
  version_number: number;
  sub_version: number;
  display_version: string;
  trigger: string;
  title: string | null;
  created_at: string;
  generated_at: string | null;
  duration_ms: number | null;
  generation_tier: string | null;
  initiated_by: string | null;
  plan_summary: string | null;
  plan_strategy: string | null;
  plan_edits_count: number;
  edit_log: Array<{ at: string; by_user_id: number; changed_fields: string[] }> | null;
}

export interface OriginSource {
  role: string;
  title: string | null;
  author: string | null;
  handle: string | null;
  source_type: string | null;
  source_url: string | null;
  published_at: string | null;
  text: string | null;
}

export interface PostOrigin {
  bundle_type: string;
  is_admin_created: boolean;
  source_count: number;
  sources: OriginSource[];
  merges: Array<{
    merged_at: string;
    source_count: number;
    bundle_type: string;
  }>;
}

export interface VersionContent {
  label: string;
  title: string;
  subtitle: string;
  tldr: string;
  body: string;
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
  versions: VersionEntry[];
  origin: PostOrigin | null;
  postId: number;
  voiceSettings?: {
    postVoiceId: number | null;
    postContextId: number | null;
    overrideVoiceId: number | null;
    overrideContextId: number | null;
    availableVoices: VoiceOption[];
    availableContexts: ContextOption[];
  };
}
