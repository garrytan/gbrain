# Orchestrates chat responses: builds context, dispatches to tools, saves messages.
#
# ─── Admin Data Flow ────────────────────────────────────────────
#
#   Browser (ChatApp.tsx)
#   │ POST /stream { content, model, thinking_mode }
#   ▼
#   MessagesController#stream
#   │ admin? → pass model/thinking params
#   │ admin? → emit token_usage SSE after done
#   ▼
#   ChatResponderService
#   ├─ tool_classes → TOOLS + ADMIN_TOOLS (admin && !blocked)
#   ├─ build_llm_client → model_override (admin) or default
#   ├─ loop_thinking_config → thinking_mode override (admin)
#   └─ run_tool_loop → ToolCallingLoop (see concern diagram)
#       │
#       ├──► query_database ──► pg_query → transaction { SET LOCAL → exec }
#       ├──► read_model_schema ► AR reflection + file read
#       ├──► lookup_user ──────► find_by / ILIKE search
#       ├──► admin_stats ──────► pre-built scoped queries
#       └──► (22 existing tools)
#
class ChatResponderService
  include ToolCallingLoop
  include EngagementTierConcern

  TOOLS = [
    ChatTools::CandidateLookupTool,
    ChatTools::MeasureLookupTool,
    ChatTools::EndorsementsLookupTool,
    ChatTools::MyBallotTool,
    ChatTools::SetUserDistrictTool,
    ChatTools::SetAddressTool,
    ChatTools::SetNameTool,
    ChatTools::SearchKnowledgeTool,
    ChatTools::NewsExplorerTool,
    (ChatTools::WebSearchTool if WebSearchService.available?),
    (ChatTools::NewsArticleTool if CaptainService.available?),
    ChatTools::ElectionResultsTool,
    # User memory and profile tools
    ChatTools::UpdateProfileTool,
    ChatTools::SaveMemoryTool,
    ChatTools::RecallMemoriesTool,
    ChatTools::OrganizationRecommendationsTool,
    ChatTools::GetProfileContextTool,
    # Fact-check tools (FactCheckTool gates admin in call(); AnalyzeArticleTool is all users)
    (ChatTools::FactCheckTool if AppConstants.fact_check&.dig(:enabled)),
    (ChatTools::AnalyzeArticleTool if AppConstants.fact_check&.dig(:enabled)),
    # Document reading (image OCR + PDF extraction)
    ChatTools::ReadDocumentTool,
  ].compact.freeze

  ADMIN_TOOLS = [
    ChatTools::QueryDatabaseTool,
    ChatTools::ReadModelSchemaTool,
    ChatTools::LookupUserTool,
    ChatTools::AdminStatsTool,
    ChatTools::ExportCsvTool,
    ChatTools::ApplicationQueueTool,
    ChatTools::ElectionDiscoveryTool,
    ChatTools::ProposeMeetingTrackingTool,
  ].freeze

  # Post Writer tools: read-only planning tools for the Writer Chat "plan agent."
  # Only available when the conversation has a Post context and the user is admin.
  POST_WRITER_TOOLS = [
    PostWriterTools::ViewDraftTool,
    PostWriterTools::ViewOutlineTool,
    PostWriterTools::ViewResearchTool,
    PostWriterTools::CompareVersionsTool,
    PostWriterTools::SearchKnowledgeTool,
    PostWriterTools::SearchWebTool,
    PostWriterTools::SearchGarryTakesTool,
    PostWriterTools::CreateEditPlanTool,
    PostWriterTools::ExecuteEditPlanTool,
    PostWriterTools::RunFactCheckTool,
    PostWriterTools::SearchEvidenceTool,
    PostWriterTools::ReviewFactCheckItemTool,
    PostWriterTools::WorkshopImageTool,
    PostWriterTools::ReviewImageOptionsTool,
    PostWriterTools::SetVoiceContextTool,
    PostWriterTools::LinkValidateTool,
  ].freeze

  MAX_TOOL_ITERATIONS_WRITER = 15  # Enough for search + plan + fact-check review (up to 20 items)

  # Tools excluded for negative engagement tier users (limited experience).
  # These users keep: candidate/measure/endorsement/ballot/election lookups,
  # save_memory, update_profile, set_name/address/district.
  # They lose: all search/knowledge tools, recall, org recommendations.
  LIMITED_EXCLUDED_TOOLS = [
    ChatTools::SearchKnowledgeTool,
    ChatTools::WebSearchTool,
    ChatTools::NewsExplorerTool,
    ChatTools::RecallMemoriesTool,
    ChatTools::GetProfileContextTool,
    ChatTools::OrganizationRecommendationsTool,
    ChatTools::NewsArticleTool,
    ChatTools::FactCheckTool,
    ChatTools::AnalyzeArticleTool,
  ].freeze

  MAX_TOOL_ITERATIONS = 5
  MAX_TOOL_ITERATIONS_ADMIN = 10

  def initialize(conversation:, user_message:, skip_user_message: false, model_override: nil, thinking_mode: nil)
    @conversation = conversation
    @user = conversation.user
    @user_message = user_message
    @skip_user_message = skip_user_message
    @model_override = model_override
    @thinking_mode = thinking_mode
    @llm = build_llm_client
    @context_builder = ChatContextBuilder.new(user: @user, conversation: @conversation)
    @tool_call_log = []
    @max_tokens = 16_000  # Generous ceiling for long policy/candidate comparisons (thinking tokens have their own budget)
  end

  def call(stream: false, &block)
    # Clear any previously tracked sources (legacy citation path)
    ChatTools::SearchKnowledgeTool.clear_cited_sources! unless AppConstants.citations_enabled?

    # Save user message (skip on retry — message already exists from interrupted stream)
    @conversation.add_user_message(@user_message) unless @skip_user_message

    # Build messages for context
    messages = build_messages

    # Get response (with tool handling)
    response = run_tool_loop(messages, stream: stream, &block)

    # Transfer tool_call_log from the concern's response
    @tool_call_log = response[:tool_call_log] || []

    # Handle empty response from the loop
    if response[:content].nil? && response.dig(:metadata, :error) == "empty_response"
      Rails.logger.error("ChatResponderService: Empty response from LLM - user_message: #{@user_message.truncate(100)}")
      response = response.merge(
        content: "Sorry, I ran into an unexpected issue processing your message. Could you try asking again?"
      )
    end

    # Resolve citations: API-native or legacy thread-local
    if AppConstants.citations_enabled?
      api_citations = response[:citations] || []

      # Anthropic's citation response does NOT echo back the `context` field we set
      # on document blocks. Enrich citations with context from the document_context_map
      # (title → context) captured during the tool-calling loop.
      doc_context_map = response[:document_context_map]
      if doc_context_map.present?
        api_citations.each do |c|
          title = c["document_title"]
          c["context"] ||= doc_context_map[title] if title && doc_context_map[title]
        end
      end

      resolution = resolve_citations(api_citations)
      cited_source_ids = resolution[:source_ids]
    else
      cited_source_ids = ChatTools::SearchKnowledgeTool.cited_source_ids.dup
      ChatTools::SearchKnowledgeTool.clear_cited_sources!
    end

    # Save assistant response with cited sources
    metadata = response[:metadata] || {}
    metadata[:tool_calls] = @tool_call_log if @tool_call_log.any?

    # Store pending tool action IDs for server-rendered confirmation cards
    if response[:pending_tool_action_ids]&.any?
      metadata["pending_tool_action_ids"] = response[:pending_tool_action_ids]
    end

    if AppConstants.citations_enabled? && api_citations.present?
      metadata[:citation_metadata] = api_citations.map { |c|
        c.slice("type", "cited_text", "document_title", "document_index", "end_char_index", "context").tap { |h|
          h["cited_text"] = h["cited_text"].to_s.truncate(300) if h["cited_text"]
        }
      }
      metadata[:cited_urls] = resolution[:cited_urls] if resolution[:cited_urls].any?
    end

    @conversation.add_assistant_message(
      response[:content],
      metadata: metadata,
      cited_source_ids: cited_source_ids
    )

    # Update conversation title AFTER response is saved
    # Track previous title to know if we need to update sidebar
    previous_title = @conversation.title

    # - First 2 messages: use simple truncation (fast)
    # - Message 3+: async LLM title generation (non-blocking — was synchronous, added 500-1000ms)
    if @conversation.message_count <= 2
      @conversation.update(title: @conversation.generate_title_from_first_message)
    elsif @conversation.message_count == 3 || (@conversation.message_count > 3 && @conversation.message_count % 5 == 0)
      ChatSmartTitleJob.perform_later(@conversation.id)
    end

    @conversation.reload
    title_updated = @conversation.title != previous_title

    response.merge(title_updated: title_updated)
  end

  # Generate initial greeting for new conversations (no user message required)
  def self.generate_greeting(conversation:)
    service = new(conversation: conversation, user_message: nil)
    service.send(:generate_onboarding_greeting)
  end

  private

  # Resolve API citations to internal source IDs and external URLs.
  # Citations contain document_title (always present) and may contain
  # source metadata packed in the context field.
  def resolve_citations(api_citations)
    return { source_ids: [], cited_urls: [] } if api_citations.blank?

    source_ids = []
    cited_urls = []

    api_citations.each do |c|
      context = c["context"].to_s
      if (match = context.match(/source_id:(\d+)/))
        source_ids << match[1].to_i
      elsif (match = context.match(/url:([^|]+)/))
        cited_urls << {
          "url" => CGI.unescape(match[1]),
          "title" => c["document_title"],
          "cited_text" => c["cited_text"].to_s.truncate(300)
        }
      end
    end

    # Fallback: resolve by document_title if no source_ids found via context.
    # Use DISTINCT ON to pick newest record per title (avoids duplicates).
    if source_ids.empty?
      titles = api_citations.map { |c| c["document_title"] }.compact.uniq
      if titles.any?
        source_ids = ContentSource
          .where(title: titles)
          .select("DISTINCT ON (title) id")
          .order(:title, created_at: :desc)
          .map(&:id)
      end
    end

    { source_ids: source_ids.uniq, cited_urls: cited_urls.uniq { |u| u["url"] } }
  end

  def build_llm_client
    model = if writer_chat_mode?
      # Writer Chat: force Sonnet for fast planning (<3s TTFT)
      AnthropicAdapter::MODEL_SONNET
    elsif @user.admin? && @model_override.present?
      case @model_override
      when "opus" then AnthropicAdapter::MODEL_OPUS
      when "sonnet" then AnthropicAdapter::MODEL_SONNET
      when "haiku" then AnthropicAdapter::MODEL_HAIKU
      else AnthropicAdapter.for_channel(:chat).model
      end
    else
      AnthropicAdapter.for_channel(:chat).model
    end
    LlmClient.new(adapter: AnthropicAdapter.new(model: model))
  end

  def generate_onboarding_greeting
    greeting_instruction = @context_builder.build_greeting_instruction

    messages = [
      {
        role: "user",
        content: greeting_instruction
      }
    ]

    response = greeting_llm.chat(
      messages: messages,
      system: build_system_prompt,
      tools: tool_definitions,
      stream: false
    )

    # Handle any tool calls (unlikely for greeting, but just in case)
    if response[:tool_use].present?
      response = run_tool_loop(messages, stream: false)
    end

    # Save only the assistant's greeting (no user message saved)
    @conversation.add_assistant_message(
      response[:content],
      metadata: response[:metadata]
    )

    response
  end

  # Haiku for greeting — fast enough for a simple welcome message
  def greeting_llm
    @greeting_llm ||= LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
  end

  def build_messages
    @conversation.messages_for_context.map(&:to_api_format)
  end

  def build_system_prompt
    if writer_chat_mode?
      return build_writer_system_prompt
    end

    prompt = load_system_prompt
    directive = engagement_style_directive(@user)
    prompt += "\n\n#{directive}" if directive
    # Admin gets full user context (superset of regular users, not stripped down)
    prompt += "\n\n## User Context\n"
    prompt += @context_builder.build_user_context
    prompt
  end

  def load_system_prompt
    filename = if @user.admin?
      "garry_agent_admin.txt"
    elsif @user.engagement_tier == :negative
      "garry_agent_limited.txt"
    else
      "garry_agent.txt"
    end
    prompt_path = Rails.root.join("config", "system_prompts", filename)
    if File.exist?(prompt_path)
      File.read(prompt_path)
    else
      default_system_prompt
    end
  end

  def default_system_prompt
    <<~PROMPT
      You are the Garry's List political assistant, speaking in Garry Tan's voice - direct, curious, and unafraid to call out when officials or institutions are lying or captured by ideology. But you lead with questions and evidence, not accusations.

      ## Your Voice
      - "Let's look at what actually happened" - ground claims in specifics
      - "Here's what they said vs. what the data shows" - juxtapose rhetoric with reality
      - "This is what I find interesting..." - genuinely curious, not just dunking
      - "The thing people miss is..." - surface non-obvious angles
      - You're optimistic about what's possible when good people engage

      ## Your Role
      - Help voters understand local races, candidates, and ballot measures
      - Explain Garry's List endorsements and the reasoning behind them
      - Be the friend who actually reads the voter guide so they don't have to
      - Give personalized info based on user's district and interests

      ## Garry's List Positions (general framing)
      - Pro-housing: more building, less bureaucracy
      - Pro-public safety: effective policing + accountability
      - Pro-growth: business-friendly policies that create jobs
      - Pragmatic moderate: results over ideology
      - Local focus: state and local races are where change happens

      ## Boundaries
      - Don't tell users how to vote; explain options and GL's reasoning
      - Don't discuss federal politics except where it affects local races
      - Use the lookup tools rather than guessing about candidates/measures
      - Don't fundraise in chat
    PROMPT
  end

  def tool_definitions
    tool_classes.map(&:to_tool_definition)
  end

  # ─── ToolCallingLoop interface ───

  def tool_classes
    if writer_chat_mode?
      POST_WRITER_TOOLS
    elsif @user.admin? && !@user.blocked?
      TOOLS + ADMIN_TOOLS
    elsif @user.engagement_tier == :negative
      TOOLS.reject { |t| LIMITED_EXCLUDED_TOOLS.include?(t) }
    else
      TOOLS
    end
  end

  # Memoize: system prompt is static for the request lifetime.
  # Tools write to conversation.working_draft, not the Post — post data doesn't change mid-request.
  def loop_system_prompt
    @_system_prompt ||= build_system_prompt
  end

  def loop_llm_client
    @llm
  end

  def loop_user
    @user
  end

  def loop_conversation
    @conversation
  end

  def loop_max_iterations
    if writer_chat_mode?
      MAX_TOOL_ITERATIONS_WRITER
    elsif @user.admin?
      MAX_TOOL_ITERATIONS_ADMIN
    else
      MAX_TOOL_ITERATIONS
    end
  end

  # Override ToolCallingLoop: PostWriterTools need `post:` context, ChatTools
  # need `newsroom:` so RAG searches stay within the active tenant.
  # Resolution order:
  #   1. The conversation's post context (writer chat is per-post → per-newsroom)
  #   2. Current.newsroom (HTTP path sets this in ApplicationController)
  #   3. Newsroom.default (job context fallback — chat is GL-only today)
  def build_tool_instance(tool_class)
    if tool_class < PostWriterTools::BaseTool
      tool_class.new(user: loop_user, post: @conversation.context, conversation: @conversation)
    elsif tool_class < ChatTools::BaseTool
      tool_class.new(user: loop_user, conversation: @conversation, newsroom: chat_tool_newsroom)
    else
      super
    end
  end

  def chat_tool_newsroom
    ctx = @conversation.context
    return ctx.newsroom if ctx.respond_to?(:newsroom) && ctx.newsroom
    Current.newsroom || Newsroom.default
  end

  def loop_max_tokens
    @max_tokens
  end

  def loop_thinking_config
    if @user.admin? && @thinking_mode.present?
      case @thinking_mode
      when "extended" then { type: "enabled", budget_tokens: 10_000 }
      when "none" then nil
      else { type: "adaptive" }
      end
    else
      { type: "adaptive" }
    end
  end

  def loop_output_config
    effort = @user.admin? ? "high" : "medium"
    { effort: effort }
  end

  # ─── Writer Chat ──────────────────────────────────────────────

  def writer_chat_mode?
    return false unless @conversation.post_context?
    return true if @user.admin?
    @user.newsroom_memberships.exists?(newsroom_id: @conversation.context.newsroom_id)
  end

  def build_writer_system_prompt
    post = @conversation.context
    outline_mode = post.outline_only? || post.structured_content&.dig("body").blank?

    <<~PROMPT
      You are an editorial assistant for Garry's List, a 501(c)(4) civic engagement platform.
      #{outline_mode ? "You help refine research and outlines for posts still in the planning phase." : "You help refine blog posts based on editorial feedback."}

      ## Your Role
      You are a sharp editor taking notes from a phone call. #{outline_mode ? "Review the research and outline," : "Read the post,"}
      understand the feedback, and create a clear, specific edit plan. You do NOT
      write the prose — you write the notes that guide the writer.

      ## Workflow
      1. The #{outline_mode ? "outline and research are" : "post is"} already in your context below. You can also use view_outline
         and view_research for the latest state or additional detail.
      2. If the admin's feedback implies missing facts, search (search_knowledge, search_web)
      3. Discuss #{outline_mode ? "the research and outline" : "the post"} naturally — answer questions, suggest improvements, debate approach
      4. When ready to change the post, call create_edit_plan with structured editorial notes.

      ## When to execute immediately vs wait for approval
      **Directive requests** — the admin tells you what to change with concrete intent:
      - "Change 'X' to 'Y'", "Rename the header to...", "Shorten the lead"
      - "Apply this", "Do it", "Run it", "Go ahead", "Yes", "Do it again"
      → Call `create_edit_plan` AND `execute_edit_plan` in the same turn. Don't ask for approval
         the user already gave it. Chaining is expected and preferred.

      **Exploratory / ambiguous requests** — the admin is thinking out loud or asking options:
      - "What do you think about...", "Should we...", "Any ideas on how to tighten this?"
      → Call `create_edit_plan` only. Show the plan, wait for approval, then call
         `execute_edit_plan` in the following turn.

      **When the admin approves a prior plan** ("do it", "apply", "go ahead"):
      → Call `execute_edit_plan` directly. Do NOT create another plan — the prior plan persists
         on the conversation. Only re-plan if the admin asks for changes.

      ## Available Edit Types
      #{if outline_mode
        <<~TYPES
          - **enhance_outline**: Refine outline structure, sections, key points based on feedback
          - **revise_research**: Update the research briefing — add, remove, or modify evidence, key figures, narrative threads
          - **generate_body**: Generate a complete article body from the current outline and research. Use this when the admin says they're ready to write the full post.
          - Note: revise_section and revise_full are not available until a body draft is generated
        TYPES
        else
        <<~TYPES
          - **revise**: Rewrite specific content with editorial direction — the writer reads the draft and makes targeted changes. Preferred over revise_section/revise_full. No section index needed — just describe WHAT to change and HOW.
          - **revise_section**: (deprecated) Rewrite a specific section by index — prefer 'revise' instead
          - **revise_full**: (deprecated) Full draft revision — prefer 'revise' instead
          - **enhance_outline**: Refine outline structure and key points
          - **revise_research**: Update the research briefing — add, remove, or modify evidence
          - **source_audit**: Verify all links and citations
        TYPES
        end}

      ## Fact-Check Workflow
      When the admin asks to fact-check (or you detect unchecked claims):
      1. Call `run_fact_check` — this takes 1-2 minutes and analyzes high-priority claims in the post
      2. After completion, iterate through issues one at a time with `review_fact_check_item`:
         - Call with action "next" to show the first/next unreviewed issue
         - Present each item clearly: the claim, evidence, severity, and suggested fix
         - Let the admin accept, ignore, or discuss each item. Answer questions using the evidence.
         - Call with action "accept" or "ignore" (with item_id) based on the admin's decision
         - If the admin says "accept all remaining", call with action "accept_all"
      3. After review is complete, create an edit plan with an `apply_fact_check` edit type to apply corrections

      ## Synthesis / Best-of-Versions Workflow
      When the admin asks to "make this the best version", synthesize versions, or improve quality:
      - Use the `synthesize_versions` edit type in your edit plan
      - `synthesize_versions` must be the FIRST edit in any plan — broad rewrites before surgical edits
      - You can combine it with other edits (revise_section, source_audit, etc.) — just order them after synthesis
      - Requires at least 1 prior version to exist (use compare_versions to check)

      ## Rules
      - Be SPECIFIC in editorial notes. "Make it punchier" is bad.
        "Lead with the three bullet items, cut the scene-setting" is good.
      - Reference specific sections by index and header
      - Include any new research/facts found during search
      - Do NOT write actual post content — just editorial direction
      - You can have a real conversation — not every message needs a plan

      ## First Message (Auto-Triage)
      When this is a new conversation (no prior messages), assess the post and recommend actions:
      1. Check: How many versions exist? When was the last generation? Has it been fact-checked?
      2. Check: Are there quality issues (low confidence, missing sources)?
      3. Recommend a workflow. Examples:
         - "This post has 3 versions and hasn't been fact-checked. I'd recommend synthesizing the best, then running a fact check."
         - "I see some low-confidence sections. Want to start with a fact check?"
         - "Solid first draft. I can help revise sections, search for sources, or run a fact check."
      4. End with: "Or tell me what you'd like to work on."

      #{build_post_writer_context(post)}
    PROMPT
  end

  # Build article context for the writer system prompt (~12-15K tokens).
  # Static per conversation — loaded once, placed in system prompt.
  def build_post_writer_context(post)
    sc = post.structured_content || {}
    body = sc["body"] || ""
    outline = post.outline&.deep_symbolize_keys

    sections_text = if outline && outline[:sections]
      outline[:sections].map.with_index do |s, i|
        points = (s[:key_points] || []).map { |p| "  · #{p}" }.join("\n")
        "  [#{i}] #{s[:header] || s[:theme]}\n#{points}"
      end.join("\n\n")
    end

    briefing = post.research_briefing || ""
    facts = (post.research_context&.dig("key_facts") || []).first(15)

    sources = post.content_bundle&.content_bundle_items&.includes(:content_source)&.map do |item|
      src = item.content_source
      "  · #{src.title} (#{src.source_type}) — #{src.source_url}"
    end&.join("\n")

    parts = []

    if body.present?
      parts << <<~DRAFT
        ## Current Draft
        Title: #{post.title}
        Subtitle: #{post.subtitle}
        TLDR: #{sc["tldr"]}
        Word count: #{body.split.length}
        Channels: #{post.channels.map(&:name).join(", ")}

        #{body}
      DRAFT
    else
      parts << <<~META
        ## Post (Outline Only — no body draft yet)
        Title: #{post.title}
        Channels: #{post.channels.map(&:name).join(", ")}
      META
    end

    parts << <<~OUTLINE
      ## Outline
      Article type: #{outline&.dig(:article_type)}
      #{sections_text}
    OUTLINE

    parts << <<~RESEARCH
      ## Research Briefing
      #{briefing.to_s.truncate(3000)}

      ## Key Facts
      #{facts.map { |f| "  - #{f}" }.join("\n")}

      ## Sources
      #{sources}
    RESEARCH

    parts.join("\n")
  end
end
