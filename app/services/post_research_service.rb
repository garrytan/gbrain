# PostResearchService performs agentic research to find prior Garry takes
# and related context before generating a post. Also decides whether to
# create an outline for complex content.
#
# Uses search_knowledge, search_garry_takes, and complete_research tools
# in an agentic loop to gather relevant background material.
class PostResearchService
  include TokenBudgetEnforcement
  include AntiAiWritingConcern
  include GarryVoiceConcern
  include VoicePromptConcern
  include LlmOutputValidator

  class ResearchFailedError < StandardError; end

  def self.max_iterations
    AppConstants.max_research_iterations || 5
  end

  def initialize(bundle, llm: nil, post: nil, processing_run: nil, associated_bundles: [], thinking_mode: :standard, prior_insights: nil, synthesis_context: nil, skip_discovery: false, deadline: nil, newsroom: nil)
    @bundle = bundle
    @post = post
    @processing_run = processing_run
    @deadline = deadline
    @associated_bundles = associated_bundles || []
    @thinking_mode = thinking_mode
    @prior_insights = prior_insights
    @synthesis_context = synthesis_context
    @skip_discovery = skip_discovery
    # bundle.newsroom is NOT NULL post-Schema C — drop the GL fallback that
    # would silently route research-system-prompt copy through GL framing.
    @newsroom = newsroom || bundle.newsroom
    @llm = llm || LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS))
    @tool_log = []
    @tool_log_mutex = Mutex.new  # Thread-safe access for parallel execution
    @source_stats = nil
    @excluded_raw_content_ids = Set.new  # Sources whose raw_content was removed for budget
    @discovered_source_counts = Hash.new(0)  # Frequency counter for RAG-discovered sources
    @discovered_source_order = []  # Track first-seen order for tie-breaking
    @discovered_source_mutex = Mutex.new  # Thread-safe access for parallel tool calls
    @bundle_source_ids = Set.new  # Pre-loaded source IDs already in bundle
  end

  def site_name
    @newsroom.outlet.respond_to?(:site_name) ? @newsroom.outlet.site_name : @newsroom.name
  end

  # Returns all bundles (primary + associated) for content gathering
  # Eager loads content_sources and content_media to reduce N+1 queries
  def all_bundles
    return @all_bundles_cache if @all_bundles_cache

    bundle_ids = [@bundle, *@associated_bundles].compact.map(&:id)
    @all_bundles_cache = ContentBundle.where(id: bundle_ids)
                                      .includes(content_sources: [:content_media, :linked_articles])
                                      .to_a
  end

  # Returns a hash with research results and optional outline
  # {
  #   prior_takes: [...],    # Garry's prior positions on related topics
  #   related_context: [...], # Related news, articles, background
  #   key_facts: [...],      # Key facts extracted from research
  #   outline: { ... } | nil, # Optional outline for complex content
  #   skip_outline: true|false,
  #   skip_outline_reason: "...",
  #   tool_log: [...],       # Log of tool calls made (for evals)
  #   research_prompt: "...",  # Full prompt sent to LLM (system + user)
  #   research_response: "..." # Raw JSON from complete_research tool
  # }
  def research!
    Rails.logger.info "[PostResearchService] Starting research for bundle #{@bundle.id}"

    # Pre-load source IDs already in bundle to exclude from discoveries
    @bundle_source_ids = @bundle.content_bundle_items.pluck(:content_source_id).to_set

    user_prompt = build_research_prompt
    sys_prompt = nil
    messages = [{ role: :user, content: [{ type: "text", text: user_prompt, cache_control: { type: "ephemeral" } }] }]
    research_result = nil
    raw_response_json = nil
    iterations = 0

    max_iter = self.class.max_iterations

    last_response = nil  # Store for debugging if we fail

    loop do
      iterations += 1
      if iterations > max_iter
        Rails.logger.warn "[PostResearchService] Max iterations (#{max_iter}) exceeded"
        break
      end

      check_deadline!  # Safe point: between agentic iterations

      # Compact old tool results to reduce context window. Keep last 2 iterations
      # of full results; older results get summarized to one-line digests.
      # This reduces context by ~40% on iterations 3+, improving output generation speed.
      compact_old_tool_results(messages, keep_recent: 2) if iterations > 2

      Rails.logger.info "[PostResearchService] Iteration #{iterations}/#{max_iter}"

      # Recompute system prompt each iteration so dynamic sections
      # (e.g. discover_related_content availability) reflect current state
      sys_prompt = system_prompt

      # Verbose logging for evals
      if eval_verbose?
        log_llm_input(iteration: iterations, system: sys_prompt, messages: messages)
      end

      start_time = Time.current
      # All research uses adaptive thinking — Opus benefits from thinking on
      # tool-heavy agentic loops. Research uses high effort (not max) to avoid
      # unbounded depth. Max effort is reserved for the writing phase.
      llm_params = {
        messages: messages,
        system: sys_prompt,
        tools: tool_definitions,
        thinking: { type: "adaptive" },
        max_tokens: 32768
      }

      # OPTIMIZATION: On final iteration, force complete_research and drop thinking.
      # The research is done — the model just needs to organize findings into structured output.
      # Eliminates ~20-30s of thinking overhead on the slowest iteration (67x slower than 1-4).
      if iterations == max_iter
        llm_params[:tool_choice] = { type: "tool", name: "complete_research" }
        llm_params.delete(:thinking)
        llm_params[:max_tokens] = 16384  # Structured output doesn't need 32K
        Rails.logger.info "[PostResearchService] Final iteration: forcing complete_research (no thinking)"
      end

      response = @llm.chat(**llm_params)

      last_response = response  # Store for debugging if we fail

      if eval_verbose?
        log_llm_output(iteration: iterations, response: response, duration: Time.current - start_time)
      end

      # Log what tools were called (or not)
      tool_names = response[:tool_use]&.map { |t| t[:name] } || []
      Rails.logger.info "[PostResearchService] Iteration #{iterations}: tools called = #{tool_names.inspect}"

      # Check if we need to handle tool calls
      if response[:tool_use].present?
        tool_results = handle_tool_calls(response[:tool_use])

        # Use raw content blocks (includes thinking blocks for interleaved thinking).
        # Falls back to manual construction for backward compat (tests, no-thinking callers).
        assistant_content = response[:content_blocks] || build_assistant_content(response)
        messages << { role: "assistant", content: assistant_content }

        # Add tool results as user message with tool_result blocks
        tool_result_content = tool_results.map do |result|
          {
            type: "tool_result",
            tool_use_id: result[:id],
            content: result[:result].to_s
          }
        end

        # Check if we got a complete_research tool call (final output)
        final_result = tool_results.find { |r| r[:name] == "complete_research" }
        if final_result
          messages << { role: "user", content: tool_result_content }
          research_result = final_result[:parsed_input]
          raw_response_json = final_result[:raw_json]
          # Save messages for potential truncation retry (performed outside the loop)
          @retry_messages = messages.dup
          break
        end

        # If we've done enough searches, nudge the model to complete (once at iteration 3, again at max-1).
        # Merge nudge into the tool_result message to avoid consecutive user messages (API contract violation).
        if iterations == 3 || iterations == max_iter - 1
          useful_results = @tool_log.count { |entry| (entry[:result_count] || entry["result_count"] || 0) > 0 }
          total_searches = @tool_log.length

          nudge = if iterations == 3
            "You have done #{total_searches} searches. Before completing, check:\n" \
            "1. Did you find any cross-domain connections or generalizing examples?\n" \
            "2. Did you follow up on any interesting 'green shoots' from results?\n" \
            "If not, do one more search. If yes, call complete_research."
          else
            "You have done #{total_searches} searches across #{iterations} iterations. " \
            "You MUST call complete_research on your next response."
          end

          tool_result_content << { type: "text", text: nudge }
          Rails.logger.info "[PostResearchService] Added completion nudge at iteration #{iterations} (#{useful_results}/#{total_searches} useful)"
        end

        messages << { role: "user", content: tool_result_content }

        next
      end

      # No tool calls - should not happen, but break anyway
      Rails.logger.warn "[PostResearchService] No tool calls in iteration #{iterations}"
      break
    end

    # ─────────────────────────────────────────────────────────────
    # POST-LOOP VALIDATION: Check all required fields are present.
    # If truncated (stop_reason == "max_tokens"), retry for missing fields.
    # ─────────────────────────────────────────────────────────────
    if research_result
      required_fields = %w[prior_takes related_context key_facts evidence_inventory source_density weakest_point outline]
      validation = validate_tool_output(research_result, required_fields: required_fields)

      Rails.logger.info "[PostResearchService] Research validation: " \
        "valid=#{validation[:valid]}, missing=#{validation[:missing_fields].inspect}, " \
        "output_tokens=#{last_response&.dig(:metadata, :output_tokens)}, " \
        "max_tokens=#{@thinking_mode == :max_thinking ? 32768 : 16384}, " \
        "stop_reason=#{last_response&.dig(:stop_reason)}"

      unless validation[:valid]
        research_result = retry_for_missing_fields(
          research_result,
          validation[:missing_fields],
          stop_reason: last_response&.dig(:stop_reason),
          context: { bundle_id: @bundle.id, post_id: @post&.id }
        )
      end
    end

    # If we didn't get a structured result, raise an error - don't use stub outlines
    if research_result.nil?
      max_iter = self.class.max_iterations
      Rails.logger.error "[PostResearchService] Research failed: complete_research tool was never called after #{iterations} iterations"

      # Build debug info about what happened
      tool_summary = @tool_log.group_by { |t| t[:tool] || t["tool"] }.transform_values(&:count)

      # Extract info from last response for debugging
      last_response_info = if last_response
        {
          had_content: last_response[:content].present?,
          content_preview: last_response[:content].to_s.truncate(500),
          tool_use_count: last_response[:tool_use]&.length || 0,
          tool_names: last_response[:tool_use]&.map { |t| t[:name] } || [],
          stop_reason: last_response[:stop_reason]
        }
      else
        { error: "No response captured" }
      end

      error_context = {
        bundle_id: @bundle.id,
        post_id: @post&.id,
        iterations: iterations,
        max_iterations: max_iter,
        tool_calls: @tool_log.length,
        tool_breakdown: tool_summary,
        last_response: last_response_info,
        message_count: messages.length
      }

      Rails.logger.error "[PostResearchService] Debug context: #{error_context.inspect}"

      # Alert via Sentry with full context
      if defined?(Sentry)
        Sentry.capture_message("PostResearchService: complete_research never called", extra: error_context)
      end

      raise ResearchFailedError, "Research phase incomplete after #{iterations}/#{max_iter} iterations. Tool calls: #{tool_summary.inspect}"
    end

    research_result[:tool_log] = @tool_log

    # Pre-ranked array of discovered source IDs, sorted by frequency descending,
    # ties broken by first-seen order. Consumer just iterates.
    research_result[:discovered_source_ids] = ranked_discovered_source_ids

    # Store the full prompt (system + user) and raw response for debugging UI
    research_result[:research_prompt] = "#{sys_prompt}\n\n---\n\n#{user_prompt}"
    research_result[:research_response] = raw_response_json

    # Log summary
    has_outline = research_result[:outline].present?
    Rails.logger.info "[PostResearchService] Research complete: #{research_result[:prior_takes]&.length || 0} prior takes, #{research_result[:related_context]&.length || 0} context items, outline=#{has_outline}"

    research_result
  end

  # Accessor for evals to check tool calls
  attr_reader :tool_log

  private

  # Cooperative deadline check — mirrors PostGenerationCore#check_deadline!
  def check_deadline!
    return unless @deadline
    return if Time.current <= @deadline
    overshoot = (Time.current - @deadline).round(1)
    raise PostGenerationCore::DeadlineExceeded, "exceeded deadline by #{overshoot}s"
  end

  def source_stats
    @source_stats ||= calculate_source_stats
  end

  def build_research_prompt
    prompt = build_research_prompt_content
    enforce_token_budget(prompt, rebuild_method: :build_research_prompt_content)
  end

  def build_research_prompt_content
    stats = source_stats
    media_catalog = build_media_catalog

    <<~PROMPT
      Research background context for a blog post about the following content:

      ## Source Content (JSON)

      The following JSON contains the structured source material for this post:

      ```json
      #{format_source_content_json}
      ```

      ## Source Content Statistics

      - Total source words: #{stats[:total_words]}
      - Has linked article: #{stats[:has_article] ? 'Yes' : 'No'}
      - Article word count: #{stats[:article_words]}
      - Tweet thread length: #{stats[:thread_length]} tweets

      ## Understanding Verbatim Tags

      Some linked articles contain `{{verbatim: "..."}}` tags, optionally with `source:` for people.

      **Verbatim tag format:**
      - Person quotes: `{{verbatim: "quote", source: "Person Name, Title"}}`
      - Statistics/findings: `{{verbatim: "73% of millennials..."}}` (no source: field)

      **The `source:` field is for PEOPLE only.** Statistics and article quotes don't have it.

      **When planning sections with verbatim content:**
      - Quotes WITH source: → plan to attribute to the PERSON named
      - Quotes WITHOUT source: → plan to attribute to the ContentSource (publication, author, organization)
        - Use the article's author field if available (e.g., "Heather Knight reports...")
        - Use the publication name (e.g., "According to the Chronicle...")
        - Use the organization (e.g., "A UC Berkeley study found...")

      **How to use verbatim content in your outline:**
      - Plan MORE sections for articles with many verbatim quotes (rich material = deeper article)
      - Include `verbatim_quotes` in section key_points referencing which quotes to use
      - Feature notable figures prominently in `notable_figures` array
      - Structure the article to build toward the most impactful verbatim content
      - Note which ContentSource each statistic comes from for attribution

      ## Available Media (JSON)

      ```json
      #{media_catalog}
      ```

      ## Your Task

      Search the knowledge base from MULTIPLE ANGLES to build comprehensive context.

      ### Required searches (do ALL of these):

      1. **Entity searches** — Named people, organizations, laws from the source content
         (see Entity-First Search Protocol below)
      2. **Prior coverage** — Search with `source_type: "blog_post"` to find what #{site_name}
         has already published on this topic. CRITICAL for avoiding contradictions and building
         on prior coverage.
      3. **Author's prior takes** — Use search_garry_takes for the author's prior positions

      ### Strongly recommended searches:

      4. **News context** — Search with `source_type: "article"` for news coverage that adds depth
      5. **Channel deep-dive** — If the topic maps to a clear channel (housing, crime, education),
         search with that `channel` filter to find related content across all source types
      6. **Counterpoint** — Search for the OTHER side of the argument. Strong articles address
         objections head-on.
      7. **Related policy** — Search for adjacent policies (housing → CEQA, crime → Prop 47)
      8. **Web search** — Search the web for current information about named entities,
         policies, or events. Web results are often more recent and detailed than the
         knowledge base. Use alongside search_knowledge, not just as a fallback.
         Attribute web results: "According to the SF Chronicle..." or "per a recent LAO report..."

      ### Search quality tips:
      - Use SPECIFIC terms, not vague ones ("SB 423 housing" not "California housing law")
      - If a search returns no results, try SYNONYMS or BROADER terms
      - Search for 2-3 word phrases, not single words or long sentences
      - Issue MULTIPLE searches in the SAME response when they're independent

      When done searching, use the complete_research tool to compile your findings.

      ### Entity-First Search Protocol (CRITICAL)

      Before formulating general concept queries, scan the source text for **Named Entities**.

      1. **Extraction:** Identify all People (e.g., "Jan Sramek"), Organizations (e.g., "California Forever", "TODCO"), Laws (e.g., "AB 1705", "Prop 57"), and Locations (e.g., "Solano County").
      2. **Priority:** Your first round of searches **MUST** include these specific entities.
         - Example: If the tweet mentions "California Forever," search for "California Forever lawsuit status," NOT just "new city projects California."
         - Example: If the tweet mentions "@jansramek", search for "Jan Sramek" by name.
         - You cannot write a factual post without the specific history of the people and projects named in the source.
      3. **Then broaden:** After entity-specific searches, do concept searches for themes.

      ## Article Type Classification (REQUIRED — DO THIS FIRST)

      Before planning the outline, classify this article's ENGINE. This determines voice, structure,
      length, and closing style. The classification drives everything downstream.

      | Type | When to Use | Engine |
      |------|-------------|--------|
      | **policy_argument** | Evidence-driven, specific policy, data-heavy | Evidence + structure |
      | **tech_vision** | New technology, scientific discovery, builder excitement | Wonder + implications |
      | **community_defense** | Identity, personal experience, "we belong here" | Personal voice + lived experience |
      | **profile_piece** | About a specific person's journey, character, humanity | Subject's humanity |
      | **expose_accountability** | Follow-the-money, name names, dollar amounts, demand accountability | Follow the money |
      | **character_study** | One revealing detail, persona vs. voting record contrast | Forensic character analysis |
      | **data_demolition** | Lead with THE number, dismantle prevailing narrative with data | THE number |
      | **satire_creative** | Humor as weapon, unconventional structure, commit to the bit | Humor + truth payload |

      **Default to policy_argument** if unclear. Most posts are policy_argument.
      **community_defense** is rare but critical — it's when Garry speaks from personal experience
      about identity, community, or belonging. The personal voice IS the content.

      Set the `article_type` field in your outline based on this classification.

      ## Outline Decision (REQUIRED)

      You MUST ALWAYS include an outline in your complete_research response. Every post needs planning.

      **Outline structure by content complexity:**

      #{content_complexity_hint(stats)}

      ## OUTLINE QUALITY RULES (MANDATORY)

      1. **Sections proportional to material**: Plan sections based on total available material
         (source content + RAG discoveries + generalizing examples). A 3-fact source that sparks
         rich RAG results can support 4-5 sections. Only cap at 1-2 sections if you truly found nothing.

      2. **No restatement sections**: If two sections make the same point with different words,
         merge them. Phase 2 will pad them both and the editor will call it "restating."

      3. **Every key_point must be specific**: "Housing is a crisis" is not a key point.
         "SB 423 streamlined approvals for 30,000 units in its first year" is a key point.
         If you can't write a specific key_point, you don't have enough material for that section.

      **For SIMPLE content (short tweets, no substantial article):**
      - Create a minimal outline with 1-2 sections
      - Hook + 1 section + closing is fine
      - Still helps Phase 2 make consistent decisions

      **For COMPLEX content (articles 1000+ words, multiple themes):**
      - Create detailed outline with 4-8 sections - MORE sections = deeper article
      - Each section should have specific key_points that BUILD on each other
      - Plan featured_media_id and suggested_media_id carefully
      - Include experimental_ideas for Phase 2 to consider

      **NOTABLE FIGURES - Feature Their Words:**
      If the content includes quotes/arguments from influential figures (Marc Andreessen, Elon Musk,
      prominent politicians, respected experts), LIST THEM in notable_figures. Their words should be:
      - Prominently featured with direct quotes
      - Given their own section if the quote is substantial enough
      - Used as anchor points in your argument

      **BUILD TO A CRESCENDO:**
      Structure the article as a RISING TIDE that builds toward ACTION:
      1. Hook catches attention
      2. Early sections establish facts and stakes
      3. Middle sections deepen the argument with evidence
      4. Later sections raise the emotional stakes
      5. Closing is the CRESCENDO - the most powerful, action-compelling moment
      Don't let the energy peter out. Each section should build on the last.

      ## Tweet Embed Planning

      In the outline, plan which tweets to embed using the `tweet_embeds` array.

      **MODES:**
      - `expanded` (default): Shows the tweet with media cards (images/videos visible)
      - `compact`: Hides media cards - use when the tweet's attached media would duplicate:
        - The featured image
        - Another inline media embed
        - Another tweet's expanded media

      **QUOTE TWEETS - CRITICAL:**
      When a tweet **quotes** another tweet (is_quote_tweet: true), the quoted tweet's content
      is shown INLINE inside the quoting tweet's embed. This happens regardless of mode.

      Therefore:
      - If you embed a quote tweet, the quoted content is ALREADY visible
      - DO NOT also include media from the quoted tweet as a separate {{media:ID}} embed
      - DO NOT embed the quoted tweet separately - it's already shown inside the quote

      **CRITICAL RULE - NO DOUBLE MEDIA:**
      When you embed a tweet, you must choose ONE of:
      - `expanded` mode (shows tweet WITH its image) - do NOT also use {{media:ID}} for that image
      - `compact` mode (hides image) + {{media:ID}} separately if you want a custom caption

      NEVER show both the tweet embed AND the same image separately. Pick one.

      **Example decisions:**
      - Tweet A has an image you're using as featured_media → use `compact` for Tweet A
      - Tweet B has a unique image not shown elsewhere → use `expanded`, NO separate {{media:ID}}
      - Tweet C is text-only → mode doesn't matter, use `expanded`
      - Tweet D quotes Tweet E → only embed Tweet D, DO NOT also use Tweet E's media separately
      - You want Tweet F's image with custom caption → use `compact` for Tweet F, then {{media:ID}}

      **IMPORTANT:** The goal is to avoid showing the same content twice in the post.

      **EDITORIAL EMBED RULES (beyond media duplication):**

      1. **Quote tweets with long quoted content → prefer compact.**
         When a quote tweet's quoted content is much longer than the wrapper (quoted_chars > 500),
         expanding it dumps a wall of tangential text into the article. Use compact UNLESS
         the quoted content IS the central evidence for that section.
         - Ask: "Is the quoted tweet's full text essential to the reader's understanding here?"
         - If the wrapper tweet (Garry's commentary) is the point → compact
         - If the quoted tweet contains data/argument the article depends on → expanded

      2. **Final section / closing → prefer compact for remaining embeds.**
         The article should BUILD TO A CRESCENDO that ends with powerful prose, not a tweet dump.
         Use compact in the last section unless the tweet IS the climactic evidence.

      3. **Relevance test → expand central evidence, compact tangential support.**
         "Would removing this tweet's full text hurt the reader's understanding?"
         YES → expanded. NO → compact.

      ## Featured Image Captions

      ALWAYS write a `featured_media_caption` for the featured image. Captions serve two purposes:
      1. **Explain what's shown** - Help readers understand the image
      2. **Connect to the thesis** - Explain why it matters to the article

      **BAD captions** (just describe the image):
      - "A photo of people at a city council meeting"
      - "Screenshot of the SF Chronicle headline"

      **GOOD captions** (add meaning + source):
      - "The contrast says it all: inherited wealth toasts champagne while working people build engines. This is the real class war playing out in California's tax debates. Image: AI-generated illustration"
      - "Board of Supervisors members vote 8-3 against the housing project. The same faces that claim to support affordable housing keep killing actual units. Photo: SF Chronicle"

      **Source attribution:** Always include the source:
      - From article: "Photo: SF Chronicle" or "Image: SFist"
      - From tweet: "Image: @garrytan tweet" or "Photo: @BillAckman"
      - AI-generated: "Illustration: AI-generated"

      ## Sounds Like Garry (VOICE ANALYSIS - REQUIRED)

      As you analyze the source content, identify elements that exemplify Garry's distinctive voice.
      Look for patterns like:
      - **Cross-domain connections** - Linking housing policy to school policy to self-driving cars
      - **Bold claims** - Direct accusations, strong statements
      - **Personal vulnerability** - "I was wrong", "I donated", personal stake
      - **Optimistic action** - "It's not too late", "we're going to win"
      - **Naming villains** - Specific people called out by name
      - **Punchy standalone sentences** - "That's him." "We won."
      - **Genuine curiosity** - "What if...", "I wonder...", asking real questions (especially tech_vision)
      - **Celebration** - Genuine admiration for someone's achievement (especially profile_piece)
      - **Observational humor** - Wry, specific humor about a situation (any type)
      - **Narrative tension** - Sustained effort arc: "He drove to Sacramento every month for a year" (especially profile_piece)
      - **First-person proposals** - "I think there's a pathway...", "Here's what I'd do...", personal policy mechanisms.
        These are HIGHEST-VALUE voice markers. If the source contains Garry making a specific first-person proposal
        (ballot measures, legislative pathways, legal strategies), score it 85+ and mark location_hint as "closing".

      Include at least 1-3 elements in the `sounds_like_garry` array in your complete_research output.
      High-score elements (75+) should be prominently featured in the opening or closing of the article.

      #{resolved_edge_case_guidance}
      #{format_user_prompt_for_research}

      #{dont_sound_like_ai_guide}

      #{voice_dna}
      #{prior_insights_prompt_section}
      #{synthesis_context_prompt_section}
    PROMPT
  end

  # NOTE: In Phase 1 (research), we don't know the article_type yet — the LLM is about
  # to classify it. So dont_sound_like_ai_guide and voice_dna are called without
  # article_type here. Type-specific guidance applies in Phase 2 only.

  def format_user_prompt_for_research
    return "" unless @post&.has_user_prompt?

    <<~PROMPT

      ═══════════════════════════════════════════════════════════════════════════
      ## REVISION INSTRUCTIONS (CONTENT OVERRIDES)
      ═══════════════════════════════════════════════════════════════════════════

      #{@post.formatted_user_prompt}

      These instructions override CONTENT and FACTUAL guidance only. They do NOT change the task itself.
      You MUST still:
      - Use the search tools to gather context
      - Call complete_research when done
      - Include an outline in your response

      But when these instructions conflict with content in the source material or earlier guidance
      about WHAT to write, follow these instructions.
    PROMPT
  end

  def prior_insights_prompt_section
    return "" unless @prior_insights.present?

    parts = ["\n## Prior Generation Insights",
             "A previous pass identified these gaps. Prioritize researching these:"]
    if @prior_insights[:suggested_searches]&.any?
      parts << "**Priority searches (use search_web for these FIRST):**"
      @prior_insights[:suggested_searches].each { |s| parts << "- #{s}" }
    end
    if @prior_insights[:improvements_for_next_pass]&.any?
      parts << "**Research tasks from prior pass:**"
      @prior_insights[:improvements_for_next_pass].each { |s| parts << "- #{s}" }
    end
    parts << "**Missing info:** #{@prior_insights[:missing_info].join('; ')}" if @prior_insights[:missing_info]&.any?
    parts << "**Confusing points:** #{@prior_insights[:confusion].join('; ')}" if @prior_insights[:confusion]&.any?
    parts.join("\n")
  end

  # Injects synthesis context (from PostVersionComparator) into the research prompt.
  # Provides structural guidance so the outline reflects the best elements of prior versions.
  # Uses PostGenerationCore#format_synthesis_for_research which is available via the
  # including service (PostRegenerationService includes PostGenerationCore).
  def synthesis_context_prompt_section
    return "" unless @synthesis_context.present?

    # Delegate to PostGenerationCore's formatter if available (when called from a service
    # that includes PostGenerationCore). Otherwise, format inline.
    parts = ["\n## Prior Version Comparison (Synthesis Context)",
             "A senior editor compared prior versions of this post. Key findings:"]

    if @synthesis_context["overall_assessment"].present?
      parts << ""
      parts << @synthesis_context["overall_assessment"].truncate(800)
    end

    if @synthesis_context["synthesis_instructions"].present?
      parts << ""
      parts << "**Structural guidance for your outline:**"
      parts << @synthesis_context["synthesis_instructions"].truncate(600)
    end

    if @synthesis_context["gaps_all_versions_missed"].is_a?(Array) && @synthesis_context["gaps_all_versions_missed"].any?
      parts << ""
      parts << "**Research gaps to fill (prioritize these searches):**"
      @synthesis_context["gaps_all_versions_missed"].each { |gap| parts << "- #{gap}" }
    end

    parts << ""
    parts << "Use this analysis to guide your research focus and outline structure."
    parts.join("\n")
  end

  def content_complexity_hint(stats)
    # community_defense targets are MINIMUMS (personal voice IS the content)
    # This hint is used before classification, but the outline's article_type
    # will override in Phase 2 via format_length_guidance.
    if stats[:article_words] >= 3000
      "VERY LONG ARTICLE (#{stats[:article_words]} words) - MUST include outline with 5-8 sections, 800-1100 word target"
    elsif stats[:article_words] >= 2000
      "LONG ARTICLE (#{stats[:article_words]} words) - MUST include outline with 4-6 sections, 650-900 word target"
    elsif stats[:article_words] >= 1000
      "SUBSTANTIAL ARTICLE (#{stats[:article_words]} words) - Should include outline with 3-5 sections, 500-750 word target"
    elsif stats[:total_words] >= 500 || stats[:thread_length] >= 5
      "MODERATE CONTENT - Consider outline with 2-4 sections if multiple themes present"
    else
      "MODERATE SOURCE (#{stats[:total_words]} words, #{stats[:thread_length]} tweets).\n" \
      "Start with the source material, then EXPAND using what your searches found.\n" \
      "- If searches found rich context (3+ results with concrete details), plan 3-5 sections.\n" \
      "- If searches found moderate context (1-2 useful results), plan 2-3 sections.\n" \
      "- Only plan 1 section if searches returned nothing useful AND the tweet is truly simple.\n" \
      "- A short tweet that sparks a rich search can become a great 500-word article."
    end
  end

  def calculate_source_stats
    total_words = 0
    article_words = 0
    has_article = false
    thread_length = 0

    # Include content from ALL bundles (primary + associated)
    all_bundles.each do |bundle|
      bundle.content_sources.each do |source|
        content = source.raw_content.to_s
        total_words += content.split.length

        if source.source_type == "tweet"
          thread_length += 1
        end

        source.linked_articles.each do |article|
          has_article = true
          article_content = article.clean_content.presence || article.raw_content.to_s
          article_words += article_content.split.length
          total_words += article_content.split.length
        end
      end
    end

    {
      total_words: total_words,
      has_article: has_article,
      article_words: article_words,
      thread_length: thread_length
    }
  end

  def format_source_content_json
    # Collect items from ALL bundles (primary + associated)
    all_root_items = []
    all_quoted_items = []
    all_thread_items = []
    all_linked_items = []

    all_bundles.each do |bundle|
      all_root_items += bundle.content_bundle_items.where(role: :root).includes(:content_source).to_a
      all_quoted_items += bundle.content_bundle_items.where(role: :quoted).includes(:content_source).to_a
      all_thread_items += bundle.content_bundle_items.where(role: [:thread_item, :thread_context]).includes(:content_source).to_a
      all_linked_items += bundle.content_bundle_items.where(role: :linked_article).includes(:content_source).to_a
    end

    data = {
      bundle_type: @bundle.bundle_type,
      bundle_count: all_bundles.length,
      root_tweets: all_root_items.map { |item| format_tweet_json(item.content_source) },
      quoted_tweets: all_quoted_items.map { |item| format_tweet_json(item.content_source) },
      thread_tweets: all_thread_items.map { |item| format_tweet_json(item.content_source) },
      linked_articles: format_linked_articles_json(all_linked_items)
    }

    JSON.pretty_generate(data)
  end

  def format_tweet_json(source)
    return nil unless source
    metrics = source.metadata&.dig("public_metrics") || {}
    is_quote = source.metadata&.dig("referenced_tweets")&.any? { |rt| rt["type"] == "quoted" }

    data = {
      author_username: source.metadata&.dig("author_username"),
      author_name: source.metadata&.dig("author_name"),
      text: source.raw_content,
      url: source.source_url,
      posted_at: source.published_at&.iso8601,
      likes: metrics["like_count"],
      retweets: metrics["retweet_count"],
      replies: metrics["reply_count"],
      is_quote_tweet: is_quote,
      is_repost: source.metadata&.dig("referenced_tweets")&.any? { |rt| rt["type"] == "retweeted" }
    }

    # Surface quoted content length for quote tweets (helps LLM decide expand vs compact)
    if is_quote
      full_text = source.raw_content.to_s
      quoted_match = full_text.match(TweetEmbedRenderer::QUOTE_TWEET_PATTERN)
      if quoted_match
        quoted_content = quoted_match[2].strip
        main_text_only = full_text.sub(TweetEmbedRenderer::QUOTE_TWEET_PATTERN, "").strip
        main_text_only = main_text_only.gsub(%r{https?://t\.co/\S+}, "").strip
        data[:own_text_chars] = main_text_only.length
        data[:quoted_username] = quoted_match[1]
        data[:quoted_chars] = quoted_content.length
        data[:total_rendered_chars] = main_text_only.length + quoted_content.length
      end
    end

    data.compact
  end

  def format_linked_articles_json(linked_items)
    articles = []
    article_id = 1

    # Also check for articles via tweet_links
    all_articles = Set.new

    # From bundle items
    linked_items.each do |item|
      source = item.content_source
      next if all_articles.include?(source.source_url)
      all_articles.add(source.source_url)

      articles << format_article_entry(source, article_id)
      article_id += 1
    end

    # Also get articles from tweet_links - from ALL bundles
    all_bundles.each do |bundle|
      bundle.content_sources.each do |source|
        source.linked_articles.each do |article|
          next if all_articles.include?(article.source_url)
          all_articles.add(article.source_url)

          articles << format_article_entry(article, article_id)
          article_id += 1
        end
      end
    end

    articles.compact
  end

  # Format a single article/document for the prompt
  # Uses generated_summary (with verbatim tags) when available for long content
  #
  # Token budget strategy:
  # - Include BOTH summary AND raw_content when available
  # - If budget enforcement excludes a source's raw_content, only include summary
  def format_article_entry(source, article_id)
    # Check if this source's raw_content was excluded for budget
    raw_excluded = @excluded_raw_content_ids.include?(source.id)

    # Get summary (with verbatim tags) if available
    has_summary = source.generated_summary.present?
    summary_content = source.generated_summary if has_summary
    verbatim_count = has_summary ? summary_content.scan(/\{\{verbatim:/).count : 0

    # Get raw content
    raw_content = source.clean_content.presence || source.raw_content.to_s

    # Skip if no content at all
    return nil if summary_content.blank? && raw_content.blank?

    domain = begin
      URI.parse(source.source_url).host&.sub(/^www\./, "")
    rescue StandardError
      nil
    end

    entry = {
      id: article_id,
      title: source.title,
      url: source.source_url,
      source: domain
    }

    # Build content based on what's available and budget constraints
    if has_summary && !raw_excluded && raw_content.present?
      # Best case: include both summary (for verbatim quotes) and full content
      entry[:summary] = summary_content
      entry[:content] = raw_content
      entry[:word_count] = raw_content.split.length
      entry[:is_summarized] = true
      entry[:verbatim_quotes] = verbatim_count
      entry[:original_word_count] = source.word_count
    elsif has_summary
      # Budget excluded raw content OR no raw content - use summary only
      entry[:content] = summary_content
      entry[:word_count] = summary_content.split.length
      entry[:is_summarized] = true
      entry[:verbatim_quotes] = verbatim_count
      entry[:original_word_count] = source.word_count
      entry[:raw_content_trimmed] = true if raw_excluded && raw_content.present?
    elsif raw_excluded
      # CRITICAL: No summary AND budget excluded raw content - include only metadata
      # The model knows this article exists and can search for it, but we don't blow up the token budget
      entry[:content_excluded] = true
      entry[:original_word_count] = raw_content.split.length
      entry[:note] = "Full content excluded for token budget. Article title and URL available for reference."
      Rails.logger.info "[PostResearchService] Article #{source.id} content excluded (no summary, #{raw_content.length} chars)"
    else
      # No summary, not excluded - use raw content
      entry[:content] = raw_content
      entry[:word_count] = raw_content.split.length
    end

    entry
  end

  # Collect linked articles sorted by raw_content size (largest first)
  # Required by TokenBudgetEnforcement concern
  def collect_linked_articles_for_budget
    articles = []

    all_bundles.each do |bundle|
      bundle.content_bundle_items.where(role: PostPromptBuilder::ARTICLE_ROLES).includes(:content_source).each do |item|
        article = item.content_source
        next unless article
        next unless article.raw_content.present?

        articles << article
      end

      # Also get articles from tweet_links
      bundle.content_sources.each do |source|
        source.linked_articles.each do |article|
          next unless article.raw_content.present?
          articles << article unless articles.any? { |a| a.id == article.id }
        end
      end
    end

    # Sort by raw_content token count, largest first (use cached count for efficiency)
    articles.sort_by { |a| -TokenCounter.count_cached(a.raw_content.to_s) }
  end

  def build_media_catalog
    all_media = collect_all_bundle_media
    return "[]" if all_media.empty?

    media_data = all_media.map do |media|
      build_media_json(media)
    end

    JSON.pretty_generate(media_data)
  end

  def build_media_json(media)
    source = media.content_source

    data = {
      id: media.id,
      type: media.video? ? "video" : "photo"
    }

    # Source context
    if source.source_type == "tweet"
      username = source.metadata&.dig("author_username") || "unknown"
      author_name = source.metadata&.dig("author_name")
      data[:source_type] = "tweet"
      data[:tweet_author] = username
      data[:author_name] = author_name if author_name
      data[:tweet_text] = source.raw_content.to_s
    else
      data[:source_type] = "article"
      data[:article_title] = source.title || source.source_url
    end

    # Visual description for photos (naturally short from Claude Vision)
    if media.photo? && media.visual_description.present?
      data[:visual_description] = media.displayable_visual_description
    end

    # Transcript for videos (uses summary if available, token-capped)
    if media.video? && media.extracted_text.present?
      data[:transcript] = media.displayable_transcript
    end

    # OCR text for images with text (token-capped)
    if media.photo? && media.extracted_text.present?
      data[:ocr_text] = media.displayable_ocr_text
    end

    data.compact
  end

  def collect_all_bundle_media
    media = []

    # Collect media from ALL bundles (primary + associated)
    all_bundles.each do |bundle|
      bundle.content_sources.each do |source|
        # Photos (excluding video thumbnails)
        source.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |m|
          media << m
        end

        # Videos (with transcripts if available)
        source.content_media.videos.each do |m|
          media << m
        end

        # Media from linked articles
        source.linked_articles.each do |article|
          article.content_media.photos.where("COALESCE(metadata->>'source', '') != ?", "video_thumbnail").each do |m|
            media << m
          end
          article.content_media.videos.each do |m|
            media << m
          end
        end
      end
    end

    # Deduplicate by original_url
    media.uniq { |m| m.original_url || m.id }
  end

  def build_media_description(media)
    parts = []

    if media.video?
      # For videos, show transcript excerpt if available
      if media.extracted_text.present?
        parts << "transcript: \"#{media.extracted_text.truncate(80)}\""
      else
        parts << "no transcript"
      end
    else
      # For photos, show visual description or OCR
      if media.visual_description.present?
        parts << media.visual_description.truncate(80)
      elsif media.extracted_text.present?
        parts << "OCR: \"#{media.extracted_text.truncate(60)}\""
      else
        # Try to get dimensions
        width = media.metadata&.dig("width")
        height = media.metadata&.dig("height")
        if width && height
          parts << "#{width}x#{height} image"
        else
          parts << "image"
        end
      end
    end

    # Add source context
    source = media.content_source
    if source.source_type == "tweet"
      username = source.metadata&.dig("author_username")
      parts << "from @#{username}" if username
    else
      domain = begin
        URI.parse(source.source_url).host&.sub(/^www\./, "")
      rescue StandardError
        nil
      end
      parts << "from #{domain}" if domain
    end

    parts.join(" - ")
  end

  def system_prompt
    site = site_name
    default_author_label = @newsroom.default_author&.name.presence || "the lead author"
    base_prompt = <<~PROMPT
      You are a research assistant helping prepare background material for a #{site} blog post.

      Your job is to:
      1. Search the knowledge base for relevant prior takes and context
      2. Decide whether the content needs a structured outline

      Focus on:
      - What has #{default_author_label} said about this topic before?
      - What's the broader context readers should know?
      - Are there specific facts, numbers, or quotes that add depth?

      Make targeted searches - think about what specific topics, people, or policies are mentioned
      in the source content and search for those.

      Always end by calling complete_research with your compiled findings AND your outline decision.

      ## What's in the Knowledge Base

      The knowledge base contains several types of content you can search:
      - **Tweets** from accounts subscribed to this newsroom
      - **News articles** ingested from publication sources tracked by this newsroom
      - **#{site} blog posts** — our own published coverage (search with source_type: "blog_post")
      - **PDF documents** — policy papers, reports, studies
      - **YouTube transcripts** — interviews, debates, meetings

      Content is organized by **channels** (topic categories) — use the `channel` filter
      to search within a topic area when you want comprehensive coverage of one issue.

      **Tip:** Always search for our own blog posts on this topic (source_type: "blog_post").
      If we've already covered something, you need to know — both to avoid contradicting prior
      coverage and to build on it.

      #{related_content_discovery_prompt}
      #{newspaper_archive_prompt}
      ## Efficiency
      You can call multiple search tools in a single response. When exploring a topic,
      issue 4-6 searches simultaneously — the system executes them in parallel so there is
      no penalty for batching. In your FIRST response, call search_garry_takes AND
      search_knowledge (with source_type: "blog_post") AND search_knowledge (for named
      entities) AND search_web — all in one response. Every round-trip costs 5-7 seconds
      of latency, so maximize parallelism.
    PROMPT

    # Add revision instructions notice if present
    if @post&.has_user_prompt?
      base_prompt += <<~REVISION

        **REVISION INSTRUCTIONS (CONTENT OVERRIDES)**

        Revision instructions are provided at the END of the user prompt. They override CONTENT guidance only.
        You must still complete the research task (search, then call complete_research with an outline).
        But when instructions conflict with source material facts or content direction, follow the instructions.
        Factual corrections in revision instructions are AUTHORITATIVE - treat them as ground truth.
      REVISION
    end

    if @skip_discovery
      base_prompt += <<~SKIP

        **SKIP DISCOVERY MODE**

        Web search, newspaper archives, and related content discovery are disabled for this pass.
        The editor requested regeneration without new source discovery. Focus on internal knowledge
        (search_knowledge, search_garry_takes) and compile research from existing sources only.
      SKIP
    end

    base_prompt
  end

  def discover_related_available?
    !@discover_related_called && @bundle.persisted?
  end

  def related_content_discovery_prompt
    return "" unless discover_related_available?

    <<~PROMPT
      ## Related Content Discovery
      You have access to `discover_related_content` which finds content from other posts (draft,
      published, rejected) that could strengthen this article. It evaluates each source by its
      ARGUMENT ROLE — how it would help this specific post. Call it early in research (iteration 1-2).
      After reviewing results, use search_knowledge to pull in specific sources you want to incorporate.

    PROMPT
  end

  def newspaper_archive_prompt
    return "" unless CaptainService.available?

    <<~PROMPT
      ## Newspaper Archive Strategy

      You have access to `search_newspaper_archives` which searches major newspapers
      (WaPo, NYT, SF Standard, New Yorker, Atlantic, LA Times, Sac Bee, SF Chronicle, Mercury News).
      ALWAYS call this tool at least once per research pass.

      These outlets generally lean progressive/left. When they publish takes that break
      from progressive orthodoxy — pro-housing, pro-merit, critical of progressive DAs,
      supportive of business/growth — that is EXCEPTIONALLY powerful for our arguments.
      A NYT columnist agreeing that rent control doesn't work carries more weight than
      any libertarian think tank saying the same thing.

      Craft queries to surface heterodox positions:
      - "[topic] criticism progressive" or "[topic] moderate reform"
      - "[politician/policy] bipartisan support"
      - "[issue] unintended consequences" or "[issue] rethinking"

    PROMPT
  end

  def tool_definitions
    tools = [search_knowledge_tool, search_garry_takes_tool]
    unless @skip_discovery
      tools << search_web_tool if WebSearchService.available?
      tools << search_newspaper_archives_tool if CaptainService.available?
      tools << discover_related_content_tool if discover_related_available?
    end
    tools << complete_research_tool
    tools
  end

  def search_knowledge_tool
    {
      name: "search_knowledge",
      description: "Search the #{site_name} knowledge base for articles, news, tweets, " \
                   "and background context. Use source_type to filter to specific content " \
                   "(e.g., 'blog_post' for our own prior coverage, 'article' for news). " \
                   "Use channel to search within a topic area.",
      input_schema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query (e.g., 'California wealth tax', 'SF housing policy')"
          },
          limit: {
            type: "integer",
            description: "Number of results (1-10, default 5)"
          },
          source_type: {
            type: "string",
            enum: %w[tweet article blog_post pdf_document youtube_video],
            description: "Filter to specific content type. Use 'blog_post' to find our " \
                         "own prior coverage. Use 'article' for news. Optional."
          },
          channel: {
            type: "string",
            description: "Filter to a topic channel (e.g., 'housing', 'crime', 'education'). " \
                         "Useful when you want all content about one policy area. Optional."
          }
        },
        required: ["query"]
      }
    }
  end

  def search_garry_takes_tool
    {
      name: "search_garry_takes",
      description: "Search specifically for Garry Tan's prior tweets and positions on a topic.",
      input_schema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Topic to search for Garry's takes on (e.g., 'housing', 'wealth tax', 'tech exodus')"
          },
          limit: {
            type: "integer",
            description: "Number of results (1-5, default 3)"
          }
        },
        required: ["query"]
      }
    }
  end

  def search_web_tool
    {
      name: "search_web",
      description: "Search the public web for current information about people, policies, events, " \
                   "or any topic you're researching. Use freely alongside search_knowledge — " \
                   "web results often have more recent and detailed information. " \
                   "Attribute web results properly (e.g., 'According to the SF Chronicle...').",
      input_schema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query — use specific names, policies, or events " \
                         "(e.g., 'California Teachers Association SB 1234', not 'education reform')"
          },
          num_results: {
            type: "integer",
            description: "Number of results (1-5, default 3)"
          },
          category: {
            type: "string",
            enum: %w[news company research github],
            description: "Optional category filter. Use 'news' for current events, " \
                         "'research' for academic/policy papers, 'company' for org info."
          },
          recency: {
            type: "string",
            enum: %w[day week month year],
            description: "How recent the results should be. Use 'day' or 'week' for breaking news, " \
                         "'month' for recent developments, 'year' for general context."
          }
        },
        required: ["query"]
      }
    }
  end

  def search_newspaper_archives_tool
    {
      name: "search_newspaper_archives",
      description: "Search newspaper archives (NY Times, Washington Post, SF Standard, " \
                   "New Yorker, Atlantic, LA Times, Sacramento Bee, SF Chronicle, SJ Mercury News) " \
                   "for coverage of this topic. ESPECIALLY useful for finding HETERODOX " \
                   "and CENTRIST takes from mainstream outlets. When NYT or WaPo publishes " \
                   "something pro-housing, pro-growth, or critical of progressive orthodoxy " \
                   "— that is POWERFUL evidence. A WaPo columnist saying CEQA needs reform " \
                   "is worth more than 10 conservative sources saying the same. " \
                   "Craft queries to find these surprising takes.",
      input_schema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query — craft to surface heterodox/centrist takes " \
                         "(e.g., 'rent control criticism', 'housing reform bipartisan')"
          },
          outlet: {
            type: "string",
            enum: CaptainService::DATASETS.values,
            description: "Search a specific outlet. Omit to search all outlets in parallel."
          }
        },
        required: ["query"]
      }
    }
  end

  def discover_related_content_tool
    {
      name: "discover_related_content",
      description: "Find content from related posts (draft, published, rejected) that could " \
                   "strengthen this article's argument. Returns sources evaluated by HOW they " \
                   "help: supporting evidence, case studies, counter-narratives, authority quotes, " \
                   "or recent developments. Call ONCE, early in research. Follow up with " \
                   "search_knowledge for specific sources you want to incorporate.",
      input_schema: { type: "object", properties: {}, required: [] }
    }
  end

  # complete_research output schema:
  #
  #   complete_research
  #   +-- prior_takes[]           <- Garry's prior positions
  #   +-- related_context[]       <- Background from RAG
  #   +-- key_facts[]             <- Freeform fact strings for Phase 2
  #   +-- evidence_inventory[]    <- Structured: { fact, source, type }
  #   |   +-- Gates outline size: sections.count <= evidence.count
  #   +-- source_density          <- rich | moderate | thin
  #   +-- weakest_point           <- Self-critique for Phase 2
  #   +-- outline
  #       +-- hook
  #       +-- sections[]
  #       |   +-- header, theme, key_points[], sources[]
  #       |   +-- evidence[]      <- Links section to inventory items
  #       +-- closing
  #       +-- sounds_like_garry[]
  #       +-- tweet_embeds[]
  #       +-- featured_media_id
  #
  def complete_research_tool
    {
      name: "complete_research",
      description: "Compile your research findings and create an outline. " \
                   "BEFORE calling this, verify you searched for: (1) Garry's prior takes, " \
                   "(2) our own published blog posts on this topic (source_type: 'blog_post'), " \
                   "(3) named entities from the source content, (4) news articles for context. " \
                   "Call this when you have enough context to plan the article.",
      input_schema: {
        type: "object",
        properties: {
          # Research output
          prior_takes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                topic: { type: "string", description: "What topic this relates to" },
                position: { type: "string", description: "Garry's position/take on this" },
                source: { type: "string", description: "Source URL or description" },
                quote: { type: "string", description: "Direct quote if available" }
              },
              required: ["topic", "position"]
            },
            description: "Garry's prior positions and takes found in research"
          },
          related_context: {
            type: "array",
            maxItems: 5,
            items: {
              type: "object",
              properties: {
                topic: { type: "string", description: "What this context relates to" },
                summary: { type: "string", description: "Brief summary (1-2 sentences)" },
                source: { type: "string", description: "Source URL or description" }
              },
              required: ["topic", "summary"]
            },
            description: "Top 5 most relevant background context items"
          },
          key_facts: {
            type: "array",
            items: { type: "string" },
            description: "Specific facts, numbers, or quotes worth including"
          },

          # Evidence gate — forces the LLM to enumerate concrete facts before planning sections
          evidence_inventory: {
            type: "array",
            maxItems: 15,
            items: {
              type: "object",
              properties: {
                fact: { type: "string", description: "A specific fact in 1-2 sentences max (name, number, date, quote, or event)" },
                source: { type: "string", description: "Where this came from (source tweet, RAG search, linked article)" },
                type: {
                  type: "string",
                  enum: %w[statistic quote named_person event date policy mechanism],
                  description: "What kind of evidence this is"
                }
              },
              required: %w[fact source type]
            },
            description: "BEFORE planning sections, inventory EVERY concrete piece of evidence you have. " \
                         "A fact is a name, number, date, quote, or specific event. " \
                         "'Housing is important' is NOT a fact. 'SB 423 streamlined approvals for 30,000 units' IS. " \
                         "For policy_argument and tech_vision: sections MUST NOT exceed evidence items. " \
                         "For community_defense and profile_piece: narrative sections (personal stories, memories, " \
                         "character moments) are VALID even without bullet-pointed facts."
          },
          source_density: {
            type: "string",
            enum: %w[rich moderate thin],
            description: "How much concrete evidence you found. " \
                         "rich = 5+ evidence items with names/numbers/quotes. " \
                         "moderate = 2-4 evidence items. " \
                         "thin = 0-1 evidence items beyond the source tweet itself. " \
                         "BE HONEST. If searches returned nothing useful and all you have is the tweet, this is 'thin'."
          },
          weakest_point: {
            type: "string",
            description: "What would a sharp editor criticize about this outline? " \
                         "What claim has no evidence? What section is padding? " \
                         "If source_density is 'thin', say so: 'All I have is the tweet, no supporting data.'"
          },

          # Outline (REQUIRED - all posts need planning)
          outline: {
            type: "object",
            description: "REQUIRED. Every post needs an outline for Phase 2 to follow. Even simple tweets need minimal planning.",
            properties: {
              hook: {
                type: "string",
                description: "Opening hook - the most provocative/attention-grabbing angle (1-2 sentences)"
              },
              featured_media_id: {
                type: "integer",
                description: "ContentMedia ID for hero/featured image. REQUIRED if any media exists. Check 'Available Media' table for IDs. Prefer editorial photos over screenshots, but ALWAYS pick something if media is available - a screenshot is better than nothing. This is a FINAL decision - Phase 2 must use this ID."
              },
              featured_media_rationale: {
                type: "string",
                description: "Brief explanation of why this media was chosen for the featured image (e.g., 'Editorial photo showing street scene' or 'High-res infographic with key stats')."
              },
              featured_media_caption: {
                type: "string",
                description: "Caption for the featured image that adds context and meaning to the article. Should explain what's shown AND connect to the article's thesis. Don't just describe the image - explain why it matters. Example: 'The contrast says it all: inherited wealth toasts itself while working people build engines. This is the real class war.' Include source attribution if from an article (e.g., 'Photo: SF Chronicle')."
              },
              tweet_embeds: {
                type: "array",
                description: "Plan which tweets to embed and their display mode. Phase 2 will use these exact settings.",
                items: {
                  type: "object",
                  properties: {
                    tweet_url: {
                      type: "string",
                      description: "Full URL of the tweet to embed (from Available Tweets)"
                    },
                    mode: {
                      type: "string",
                      enum: ["expanded", "compact"],
                      description: "Display mode: 'expanded' shows full tweet with media (default), 'compact' hides media and truncates quoted tweets. Use compact when: (1) media duplicates featured/other embed, (2) quote tweet has long quoted content tangential to the section, (3) tweet is in closing section and prose should carry the crescendo, (4) tweet is supporting rather than central evidence"
                    },
                    rationale: {
                      type: "string",
                      description: "Why this mode was chosen (e.g., 'Has unique image not shown elsewhere' or 'Image same as featured, use compact')"
                    }
                  },
                  required: ["tweet_url", "mode"]
                }
              },
              sections: {
                type: "array",
                description: "1-8 sections. CRITICAL: number of sections MUST NOT exceed evidence_inventory count. " \
                             "For thin sources (0-2 evidence items), use 1-2 sections max. " \
                             "Each section should have specific evidence in its key_points, not just assertions.",
                items: {
                  type: "object",
                  properties: {
                    header: {
                      type: "string",
                      description: "Section header (## format) - punchy, specific, not generic like 'Background'"
                    },
                    theme: {
                      type: "string",
                      description: "What angle/theme this section covers"
                    },
                    key_points: {
                      type: "array",
                      items: { type: "string" },
                      description: "3-5 bullet points to expand on (specific facts, quotes, analysis)"
                    },
                    sources: {
                      type: "array",
                      items: { type: "string" },
                      description: "Which sources to cite (article URLs, tweet URLs)"
                    },
                    suggested_media_id: {
                      type: "integer",
                      description: "ContentMedia ID to embed inline in this section. Use null if no media fits. Do NOT reuse featured_media_id or any ID used in another section."
                    },
                    suggested_media_caption: {
                      type: "string",
                      description: "Caption for the inline media. Like featured_media_caption, should explain why the image matters to THIS section's argument, not just describe it. Include source attribution (e.g., 'Photo: @username' or 'Image: SF Chronicle')."
                    },
                    evidence: {
                      type: "array",
                      items: { type: "string" },
                      description: "Specific facts/quotes/numbers this section will use (from evidence_inventory). " \
                                   "For policy_argument/tech_vision: if empty, merge or cut this section. " \
                                   "For community_defense/profile_piece: narrative sections (personal stories, " \
                                   "character moments) may have empty evidence and that's OK."
                    }
                  },
                  required: ["header", "theme", "key_points"]
                },
                minItems: 1,
                maxItems: 8
              },
              closing: {
                type: "string",
                description: "Closing angle - the CRESCENDO. " \
                             "policy_argument: specific action CTA with MECHANISM for change (legal precedent, ballot measure, " \
                             "legislative pathway, who to call). A policy article that diagnoses without prescribing treatment is incomplete. " \
                             "If the source has a first-person proposal from the author, it belongs here. " \
                             "If the source contains a specific mechanism (ballot measure, legal precedent, legislative pathway), NAME IT. " \
                             "If no mechanism exists in the source, note 'no mechanism in source' — do NOT invent one. " \
                             "tech_vision: vision/wonder ('What does this mean for the future?'). " \
                             "community_defense: crescendo manifesto (build to it, then let it rip). " \
                             "profile_piece: end with a human moment, not a policy point."
              },
              cta_recommendation: {
                type: "string",
                enum: ["read", "sign", "attend", "apply", "email", "call", "share"],
                description: "Recommended CTA type: read=link to source article, sign=petitions, attend=events, etc."
              },
              notable_figures: {
                type: "array",
                items: { type: "string" },
                description: "List any notable/influential figures whose quotes or arguments should be prominently featured (e.g., 'Marc Andreessen', 'Elon Musk', 'Governor Newsom'). Their words carry weight - use them."
              },
              experimental_ideas: {
                type: "array",
                items: { type: "string" },
                description: "2-4 'wild card' ideas that MIGHT make this article more compelling. Angles not in the main sections but worth considering. Phase 2 can use these if they fit. Examples: 'Could tie to the Prop 13 debate', 'The irony of progressives opposing housing', 'Historical parallel to 1970s rent control failure'"
              },
              # Article type classification (drives Phase 2 voice/structure)
              article_type: {
                type: "string",
                enum: PostGenerationCore::ARTICLE_TYPES,
                description: "The ENGINE for this article. " \
                             "policy_argument = evidence-driven advocacy, specific CTA + mechanism. " \
                             "community_defense = personal voice, lived experience, crescendo manifesto. " \
                             "tech_vision = wonder/implications, builder excitement, vision closing. " \
                             "profile_piece = subject's humanity, telling details, human moment closing. " \
                             "expose_accountability = follow-the-money, name names, cite $ amounts, demand answers. " \
                             "character_study = one revealing detail, contrast public persona vs private record. " \
                             "data_demolition = lead with THE number, dismantle prevailing narrative with data. " \
                             "satire_creative = humor as weapon, commit to the bit, punchline = thesis."
              },
              classification_confidence: {
                type: "string",
                enum: %w[high medium low],
                description: "How confident are you in the article_type classification? " \
                             "high = clearly one type, medium = could be 2 types but one is stronger, " \
                             "low = genuinely ambiguous between multiple types."
              },
              classification_notes: {
                type: "string",
                description: "Brief (1-2 sentence) explanation of why this article_type was chosen. " \
                             "If confidence is medium/low, mention what other type was considered."
              },
              screenshottable_lines: {
                type: "array",
                items: { type: "string" },
                maxItems: 3,
                description: "1-3 planned moments of maximum emotional impact. Lines angry/vivid enough that someone would screenshot and share. NOT full sentences — just the idea or angle. Phase 2 will write them."
              },
              # Voice analysis - elements that sound like Garry
              sounds_like_garry: resolved_voice_trait_schema
            },
            required: ["hook", "sections", "closing", "cta_recommendation", "sounds_like_garry"]
          }

        },
        required: ["prior_takes", "related_context", "key_facts", "evidence_inventory", "source_density", "weakest_point", "outline"]
      }
    }
  end

  def handle_tool_calls(tool_uses)
    tool_uses = [tool_uses] unless tool_uses.is_a?(Array)
    return [] if tool_uses.empty?

    # Execute tools in parallel using threads
    results = Array.new(tool_uses.length)
    threads = tool_uses.map.with_index do |tool_use, idx|
      Thread.new do
        results[idx] = execute_single_tool(tool_use)
      end
    end

    threads.each(&:join)
    results
  end

  def execute_single_tool(tool_use)
    name = tool_use[:name]
    input = tool_use[:input] || {}
    start_time = Time.current

    # Real-time progress via ProcessingRun
    @processing_run&.record_tool_call(name)

    # Prepare log entry (use symbol keys for in-memory, stringified when persisted to JSON)
    entry = { tool: name, input: input.deep_dup, timestamp: start_time }

    begin
      raw_result = case name
      when "search_knowledge"
        execute_search_knowledge(input)
      when "search_garry_takes"
        execute_search_garry_takes(input)
      when "search_web"
        execute_search_web(input)
      when "search_newspaper_archives"
        execute_search_newspaper_archives(input)
      when "discover_related_content"
        execute_discover_related_content(input)
      when "complete_research"
        "Research compiled successfully."
      else
        "Unknown tool: #{name}"
      end

      # search_web/search_newspaper_archives return { text:, raw_results: } hash; extract text for LLM, store raw for debugging
      if raw_result.is_a?(Hash)
        result_text = raw_result[:text]
        entry[:raw_results] = raw_result[:raw_results]
      else
        result_text = raw_result
      end

      duration_ms = ((Time.current - start_time) * 1000).round
      entry[:output] = result_text.to_s.truncate(5000)
      entry[:duration_ms] = duration_ms
      entry[:result_count] = count_results(result_text)

    rescue => e
      entry[:error] = "#{e.class}: #{e.message}"
      @processing_run&.record_tool_error("#{e.class}: #{e.message}")
      raise
    ensure
      # Thread-safe append to tool_log
      @tool_log_mutex.synchronize { @tool_log << entry }
    end

    # Return format for LLM conversation
    if name == "complete_research"
      # Defensive: ensure input is a Hash (API sometimes returns stringified JSON)
      parsed = if input.is_a?(Hash)
        input.deep_symbolize_keys
      elsif input.is_a?(String)
        begin
          JSON.parse(input, symbolize_names: true)
        rescue JSON::ParserError => e
          Rails.logger.warn "[PostResearchService] Failed to parse complete_research input as JSON: #{e.message}"
          nil
        end
      end
      { id: tool_use[:id], name: name, result: result_text, parsed_input: parsed, raw_json: JSON.pretty_generate(input) }
    else
      { id: tool_use[:id], name: name, result: result_text }
    end
  end

  def count_results(text)
    return 0 if text.nil? || text.include?("No results") || text.include?("No prior")
    # Count "Result N:" or similar patterns, or count result blocks
    text.scan(/\*\*.*?\*\*/).count
  end

  # Compact old tool_result content in the message history to reduce context window.
  # Keeps the most recent `keep_recent` iterations of full tool results intact.
  # Older tool results are replaced with a one-line summary preserving the tool_use_id
  # and type (required by the Anthropic API contract).
  #
  # This reduces context by ~40% on iterations 3+, improving output generation speed
  # and reducing cost. The model already processed these results and made decisions
  # based on them — the full text is redundant for later iterations.
  def compact_old_tool_results(messages, keep_recent: 2)
    # Find all user messages that contain tool_result blocks
    tool_result_indices = messages.each_with_index.filter_map do |msg, idx|
      next unless msg[:role] == :user || msg[:role] == "user"
      content = msg[:content]
      next unless content.is_a?(Array) && content.any? { |block| block[:type] == "tool_result" || block["type"] == "tool_result" }
      idx
    end

    # Keep the last `keep_recent` tool_result messages intact
    indices_to_compact = tool_result_indices[0..-(keep_recent + 1)] || []
    return if indices_to_compact.empty?

    compacted_count = 0
    indices_to_compact.each do |idx|
      msg = messages[idx]
      next unless msg[:content].is_a?(Array)

      msg[:content] = msg[:content].map do |block|
        type = block[:type] || block["type"]
        next block unless type == "tool_result"

        original_content = block[:content] || block["content"] || ""
        result_count = count_results(original_content.to_s)
        summary = "[Prior search result: #{result_count} items found — full text compacted to save context]"
        compacted_count += 1

        # Preserve structure, replace content
        block.merge(content: summary)
      end
    end

    Rails.logger.info "[PostResearchService] Compacted #{compacted_count} old tool results (kept last #{keep_recent} iterations full)" if compacted_count > 0
  end

  # LlmOutputValidator template method: retry for missing fields after truncation.
  # Makes a direct LLM call (outside the agentic loop) asking for just the missing fields.
  # Uses forced tool_choice to guarantee complete_research is called.
  def perform_truncation_retry(missing_fields, context)
    Rails.logger.info "[PostResearchService] Attempting truncation retry for: #{missing_fields.join(', ')}"

    retry_prompt = "Your previous complete_research response was truncated at max_tokens. " \
      "The following required fields are missing: #{missing_fields.join(', ')}. " \
      "Please call complete_research again with ONLY these fields filled in. " \
      "All other fields can be empty arrays or empty strings — we already have them."

    response = @llm.chat(
      messages: @retry_messages + [{ role: "user", content: [{ type: "text", text: retry_prompt }] }],
      tools: [complete_research_tool],
      tool_choice: { type: "tool", name: "complete_research" },
      max_tokens: 16384
    )

    tool_use = response[:tool_use]&.find { |t| t[:name] == "complete_research" }
    unless tool_use
      Rails.logger.warn "[PostResearchService] Truncation retry: LLM did not call complete_research"
      return nil
    end

    input = tool_use[:input]
    return nil unless input.is_a?(Hash)

    result = input.deep_symbolize_keys
    Rails.logger.info "[PostResearchService] Truncation retry returned fields: #{result.keys.join(', ')}"
    result
  rescue => e
    Rails.logger.error "[PostResearchService] Truncation retry failed: #{e.class}: #{e.message}"
    Sentry.capture_exception(e, extra: context) if defined?(Sentry)
    nil
  end

  def execute_search_knowledge(input)
    query = input["query"] || input[:query]
    limit = (input["limit"] || input[:limit] || 5).to_i.clamp(1, 10)
    source_type = input["source_type"] || input[:source_type]
    channel_name = input["channel"] || input[:channel]

    return "Please provide a search query." if query.blank?

    # Build source_scope from filters
    source_scope = nil
    if source_type.present? || channel_name.present?
      source_scope = ContentSource.all
      source_scope = source_scope.where(source_type: source_type) if source_type.present?
      if channel_name.present?
        channel = Channel.find_for_issue(channel_name, newsroom: @newsroom)
        if channel
          channel_source_ids = XPost.where(channel_id: channel.id)
            .where.not(content_source_id: nil)
            .select(:content_source_id)
          source_scope = source_scope.where(id: channel_source_ids)
        end
      end
    end

    chunks = ContentChunk.search(query, limit: limit, source_scope: source_scope, exclude_source_ids: excluded_source_ids, newsroom: @newsroom)

    if chunks.empty?
      filter_info = [
        source_type.present? ? "source_type: #{source_type}" : nil,
        channel_name.present? ? "channel: #{channel_name}" : nil
      ].compact.join(", ")
      return "No results found for: \"#{query}\"#{" (#{filter_info})" if filter_info.present?}"
    end

    # Track discovered sources (exclude those already in bundle)
    track_discovered_sources(chunks)

    # Format results with enriched content (ai_readable_content + bundle context)
    results = chunks.map { |chunk| enrich_search_result(chunk) }

    "Found #{chunks.length} results for \"#{query}\":\n\n#{results.join("\n---\n")}"
  end

  def execute_search_garry_takes(input)
    query = input["query"] || input[:query]
    limit = (input["limit"] || input[:limit] || 3).to_i.clamp(1, 5)

    return "Please provide a search query." if query.blank?

    # Direct scope to @garrytan tweets — finds relevant takes that global search misses
    garry_scope = ContentSource.where(source_type: "tweet")
      .where("metadata->>'author_username' = ?", "garrytan")

    chunks = ContentChunk.search(query, limit: limit, source_scope: garry_scope, exclude_source_ids: excluded_source_ids, newsroom: @newsroom)

    if chunks.empty?
      return "No prior Garry takes found for: \"#{query}\""
    end

    # Track discovered sources (exclude those already in bundle)
    track_discovered_sources(chunks)

    results = chunks.map do |chunk|
      source = chunk.content_source
      parts = []
      parts << "**@garrytan** (#{source.published_at&.strftime('%Y-%m-%d') || 'undated'})"
      parts << "URL: #{source.source_url}"
      parts << source.raw_content.to_s  # full tweet text, no truncation
      bundle_ctx = tweet_bundle_summary(source)
      parts << bundle_ctx if bundle_ctx.present?
      parts.join("\n")
    end

    "Found #{chunks.length} prior Garry takes for \"#{query}\":\n\n#{results.join("\n---\n")}"
  end

  def execute_search_web(input)
    query = input["query"] || input[:query]
    num_results = (input["num_results"] || input[:num_results] || 3).to_i.clamp(1, 5)
    category = input["category"] || input[:category]
    recency = input["recency"] || input[:recency]

    return "Please provide a search query." if query.blank?

    # Enforce per-research web search limit
    @web_search_count ||= 0
    max_searches = AppConstants.web_search[:max_searches_per_research] || 3
    if @web_search_count >= max_searches
      return "Web search limit reached (#{max_searches} per article). Use search_knowledge for additional research."
    end
    @web_search_count += 1

    # Map recency to start_date
    start_date = case recency
    when "day" then 1.day.ago.to_date.iso8601
    when "week" then 1.week.ago.to_date.iso8601
    when "month" then 1.month.ago.to_date.iso8601
    when "year" then 1.year.ago.to_date.iso8601
    end

    # Exa-only — newspaper archives are handled by search_newspaper_archives
    all_results = begin
      WebSearchService.search(query, num_results: num_results, category: category, start_date: start_date)[:results]
    rescue WebSearchService::Error => e
      Rails.logger.warn "[PostResearchService] Web search failed: #{e.message}"
      []
    end

    if all_results.empty?
      return "No web results found for: \"#{query}\""
    end

    formatted = all_results.map.with_index(1) do |r, i|
      parts = []
      parts << "**Result #{i}: #{r[:title] || 'Untitled'}**"
      parts << "URL: #{r[:url]}" if r[:url]
      parts << "Published: #{r[:published_date]}" if r[:published_date]
      if r[:content].present?
        parts << r[:content]
      else
        parts << "(no content available)"
      end
      parts.join("\n")
    end

    formatted_text = "Found #{all_results.size} web results for \"#{query}\":\n\n#{formatted.join("\n---\n")}"

    # Return hash so caller can store raw results in tool_log for admin debugging
    { text: formatted_text, raw_results: all_results }
  end

  # Search newspaper archives via Captain (all supported datasets).
  # Separate from search_web so the LLM can craft queries specifically for
  # heterodox/centrist takes from mainstream outlets.
  def execute_search_newspaper_archives(input)
    query = input["query"] || input[:query]
    outlet = input["outlet"] || input[:outlet]

    return "Please provide a search query." if query.blank?

    # Enforce per-research newspaper search limit
    @newspaper_search_count ||= 0
    max_searches = AppConstants.captain[:max_searches_per_research] || 3
    if @newspaper_search_count >= max_searches
      return "Newspaper archive search limit reached (#{max_searches} per article). Use search_knowledge for additional research."
    end
    @newspaper_search_count += 1

    # Optimize query for better Captain hit rates
    optimized_query = CaptainQueryOptimizer.optimize_with_llm(query)
    captain_metadata = { pre_optimization_query: query }

    # Single outlet or parallel search all
    caller_context = "bundle_#{@bundle&.id}"
    all_results = if outlet.present?
      result = CaptainService.search(outlet, optimized_query, limit: 5,
        caller_name: "post_research", caller_context: caller_context,
        metadata: captain_metadata)
      result[:results]
    else
      result = CaptainService.search_all(optimized_query, limit_per_dataset: 3,
        caller_name: "post_research", caller_context: caller_context,
        metadata: captain_metadata)
      result[:results]
    end

    if all_results.empty?
      return "No newspaper archive results found for: \"#{query}\""
    end

    formatted = all_results.map.with_index(1) do |r, i|
      parts = []
      parts << "**Result #{i}: #{r[:title] || 'Untitled'}** [#{r[:source] || outlet || 'newspaper'}]"
      parts << "URL: #{r[:url]}" if r[:url]
      parts << "Date: #{r[:date]}" if r[:date]
      parts << r[:snippet] if r[:snippet].present?
      parts.join("\n")
    end

    formatted_text = "Found #{all_results.size} newspaper archive results for \"#{query}\":\n\n#{formatted.join("\n---\n")}"

    { text: formatted_text, raw_results: all_results }
  end

  def execute_discover_related_content(_input)
    @discover_related_called = true
    discovery = RelatedBundleDiscovery.new(
      @bundle,
      excluded_bundle_ids: [@bundle.id, *@associated_bundles.map(&:id)]
    )
    results = discovery.discover

    return "No related content found that would strengthen this article." if results.empty?

    formatted = results.map.with_index(1) do |r, i|
      bundle = ContentBundle.find_by(id: r[:bundle_id])
      post_info = bundle&.post ? " (Post: \"#{bundle.post.title}\")" : ""
      source_info = if r[:best_source_ids].present?
        sources = ContentSource.where(id: r[:best_source_ids]).pluck(:source_type, :title)
        sources.map { |type, title| "  - [#{type}] #{title}" }.join("\n")
      else
        ""
      end

      parts = []
      parts << "**#{i}. #{r[:argument_role].humanize}** (relevance: #{r[:relevance_score]}/10)#{post_info}"
      parts << "#{r[:how_it_helps]}"
      parts << "Key sources:\n#{source_info}" if source_info.present?
      parts.join("\n")
    end

    "Found #{results.size} related content bundles:\n\n#{formatted.join("\n---\n")}"
  end

  # ============================================================
  # RAG Search Exclusion
  # ============================================================

  # Source IDs to exclude from RAG search results:
  # - Sources already in the bundle (already in the research prompt)
  # - The post's own blog_post ContentSource (prevents self-reference during reingest)
  def excluded_source_ids
    @excluded_source_ids ||= begin
      ids = @bundle_source_ids.dup
      if @post
        blog_source = ContentSource.find_by("metadata->>'post_id' = ?", @post.id.to_s)
        ids << blog_source.id if blog_source
      end
      ids
    end
  end

  # ============================================================
  # RAG Discovery Tracking
  # ============================================================

  # Track content sources found during search, excluding those already in bundle
  def track_discovered_sources(chunks)
    @discovered_source_mutex.synchronize do
      chunks.each do |chunk|
        source_id = chunk.content_source_id
        next if @bundle_source_ids.include?(source_id)

        @discovered_source_order << source_id unless @discovered_source_order.include?(source_id)
        @discovered_source_counts[source_id] += 1
      end
    end
  end

  # Return source IDs ranked by frequency descending, ties broken by first-seen order
  def ranked_discovered_source_ids
    @discovered_source_counts
      .sort_by { |source_id, count| [-count, @discovered_source_order.index(source_id) || 0] }
      .map(&:first)
  end

  # ============================================================
  # Search Result Enrichment
  # ============================================================
  #
  # Instead of returning truncated chunk_text (500 chars), follow the chain:
  #   ContentChunk → ContentSource → ai_readable_content / generated_summary
  #                → ContentBundle  → thread/quote context (tweets only)

  ENRICHMENT_LIMITS = {
    "tweet" => 0,          # no limit — tweets are short
    "blog_post" => 2000,   # our own prior coverage, need full context
    "article" => 1500      # news articles, summary preferred
  }.freeze
  DEFAULT_ENRICHMENT_LIMIT = 1500

  # Enrich a single search result from a RAG chunk.
  # Returns formatted string with full context instead of just chunk_text.
  def enrich_search_result(chunk)
    source = chunk.content_source
    pub = source.publication&.name || source.organization&.name
    date = source.published_at&.strftime("%Y-%m-%d")
    meta = [source.source_type, pub, date].compact

    parts = []
    parts << "**#{source.title || 'Untitled'}** (#{meta.join(' | ')})"
    parts << "URL: #{source.source_url}"
    parts << enriched_content_for(source, chunk)
    parts << tweet_bundle_summary(source) if source.tweet?
    parts.compact.join("\n")
  end

  # Get the best available content for a search result, tiered by source type.
  # Prefer generated_summary (preserves verbatim tags, concise) → ai_readable_content → chunk_text.
  def enriched_content_for(source, chunk)
    limit = ENRICHMENT_LIMITS[source.source_type] || DEFAULT_ENRICHMENT_LIMIT

    if source.tweet?
      source.raw_content.to_s  # always full text, tweets are short
    elsif source.has_valid_summary?
      truncate_enriched(source.generated_summary, limit)
    elsif source.ai_readable_content.present?
      truncate_enriched(source.ai_readable_content, limit)
    else
      chunk.chunk_text.truncate([limit, 500].max)
    end
  end

  # Compact bundle summary for tweet search results.
  # Returns nil if no meaningful bundle context exists.
  # CRITICAL: lookup-only query — do NOT use ContentBundle.for_tweet which creates bundles.
  def tweet_bundle_summary(source)
    bundle = ContentBundle.joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: source.id, role: :root })
      .first
    return nil unless bundle&.has_context?

    items = bundle.content_bundle_items.includes(:content_source).to_a
    parts = []

    # Thread context
    thread_items = items.select { |i| i.role.in?(%w[thread_item thread_context]) }
    if thread_items.any?
      texts = thread_items.sort_by(&:position).map { |i| i.content_source.raw_content.to_s.truncate(200) }
      parts << "[Thread #{thread_items.length + 1} tweets]: #{texts.join(' | ')}"
    end

    # Quoted tweets
    quoted_items = items.select { |i| i.role == "quoted" }
    quoted_items.each do |qi|
      qs = qi.content_source
      author = qs.metadata&.dig("author_username") || "unknown"
      parts << "[Quotes @#{author}]: #{qs.raw_content.to_s.truncate(300)}"
    end

    # Linked articles (titles only — the search itself found the right content)
    linked_items = items.select { |i| i.role == "linked_article" }
    if linked_items.any?
      titles = linked_items.first(3).map { |i| i.content_source.title || i.content_source.source_url }
      parts << "[Linked: #{titles.join(', ')}]"
    end

    parts.empty? ? nil : parts.join("\n")
  end

  def truncate_enriched(text, limit)
    return text if limit == 0 || text.length <= limit
    text.truncate(limit, omission: "... [#{text.length} chars total]")
  end

  # Build assistant content manually from text + tool_use blocks.
  # Used as fallback when content_blocks is not available (e.g. tests, non-thinking callers).
  def build_assistant_content(response)
    content = []
    content << { type: "text", text: response[:content] } if response[:content].present?
    response[:tool_use]&.each do |tool|
      content << {
        type: "tool_use",
        id: tool[:id],
        name: tool[:name],
        input: tool[:input]
      }
    end
    content
  end

  # ============================================================
  # Verbose Logging for Evals (EVAL_VERBOSE=1)
  # ============================================================

  def eval_verbose?
    ENV["EVAL_VERBOSE"] == "1"
  end

  def log_llm_input(iteration:, system:, messages:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_start("PostResearchService", phase: "Phase 1 iteration #{iteration}")
    EvalLogger.llm_input(
      system: system,
      messages: messages,
      tools: tool_definitions.map { |t| t[:name] },
      tool_choice: nil
    )
  end

  def log_llm_output(iteration:, response:, duration:)
    return unless defined?(EvalLogger)
    EvalLogger.llm_output(response, duration_ms: (duration * 1000).round)
    EvalLogger.llm_complete(
      "PostResearchService iteration #{iteration}",
      duration_s: duration,
      tokens: response.dig(:metadata, :input_tokens).to_i + response.dig(:metadata, :output_tokens).to_i,
      output_tokens: response.dig(:metadata, :output_tokens),
      max_tokens: @thinking_mode == :max_thinking ? 32768 : 16384,
      stop_reason: response[:stop_reason],
      success: true
    )
  end

  # Guidance for finding the genuine tension when source has no obvious hook
  def garry_voice_edge_case_guidance
    <<~GUIDANCE
      ## If Source Content Has No Obvious Bold Claim

      Look for the CONTRAST or IRONY that makes it interesting. Find the genuine tension.
      Don't manufacture outrage, discover the angle that makes this worth reading.

      - What's the gap between what someone says and what they do?
      - What's the unexpected consequence nobody's talking about?
      - Who benefits from the status quo? Who loses?

      Never return an empty sounds_like_garry array. There's always an angle.
    GUIDANCE
  end

  def resolve_author
    @post&.author
  end

  def resolve_post
    @post
  end

  # VoicePromptConcern calls this as fallback — PostResearchService doesn't
  # use resolved_context_instructions but needs the method to exist.
  def default_context_instructions
    ""
  end
end
