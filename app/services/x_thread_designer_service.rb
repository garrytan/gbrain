# Designs X/Twitter threads for promoting Garry's List posts.
#
# Two modes: design! (agentic research + composition) and
# assemble! (single-shot composition from pre-selected atoms).
#
# ─── Agentic Design Flow (design!) ─────────────────────────────
#
#   ┌────────────────────┐
#   │ Build prompt from  │
#   │ Post + direction   │
#   └────────┬───────────┘
#            ▼
#   ┌────────────────────┐     ┌──────────────────┐
#   │  Opus LLM call     │────►│ Tool: search_*   │──┐
#   │  (with 8 tools)    │◄────│ Tool: grok_*     │  │
#   └────────┬───────────┘     │ Tool: exa_*      │  │
#                              │ Tool: get_*      │  │
#            │                 └──────────────────┘  │
#            │ (up to 8 iterations)                   │
#            │◄──────────────────────────────────────┘
#            │
#            │  create_thread tool called?
#            ├── YES ──► Parse thread JSON, save to XThread
#            │
#            └── NO ───► Nudge: one more call with full
#                        conversation context + "MUST call
#                        create_thread now"
#                        │
#                        ├── YES ──► Parse + save
#                        └── NO ───► Mark failed
#
# ─── Assembly Flow (assemble!) ─────────────────────────────────
#
#   ┌────────────────────┐
#   │ Build prompt from  │
#   │ Atoms + Phase 1    │
#   │ context + examples │
#   └────────┬───────────┘
#            ▼
#   ┌────────────────────┐
#   │  Single Opus call  │
#   │  (create_thread    │
#   │   tool only)       │
#   └────────┬───────────┘
#            │  create_thread called?
#            ├── YES ──► Enrich with atom media/quotes
#            │           + ensure article URL in last tweet
#            │           save
#            └── NO ───► Nudge once, then fail
#
class XThreadDesignerService
  include ToolCallingLoop
  include VerboseLogging

  def initialize(x_thread, direction: nil)
    @x_thread = x_thread
    @post = x_thread.post
    @direction = direction || x_thread.direction
    @posting_mode = x_thread.posting_mode || "auto"
    @max_tweet_chars = x_thread.max_tweet_chars
    @target_tweet_count = x_thread.target_tweet_count
    @grok_service = GrokSearchService.new
    @exa_service = ExaService.new
    @llm = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_OPUS)
  end

  # Assemble a thread from pre-selected content atoms.
  # Simpler than design! — no research tools needed, just writes tweets around atoms.
  #
  # @param atoms [Array<Hash>] Selected atoms with type, content, media_id, quote_tweet_url
  # @return [XThread] the updated thread
  def assemble!(atoms:)
    log "[XThreadDesignerService:#{@x_thread.id}].assemble! - #{atoms.length} atoms"

    @x_thread.update!(generation_status: "generating", atoms: atoms)

    system_prompt = build_assemble_system_prompt
    user_prompt = build_assemble_prompt(atoms)

    response = @llm.chat(
      system: system_prompt,
      messages: [{ role: "user", content: user_prompt }],
      tools: [XThreadTools::CreateThreadTool.to_tool_definition(posting_mode: @posting_mode, max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count)],
      thinking: { type: "enabled", budget_tokens: 10_000 },
      max_tokens: 16_000
    )

    thread_data = nil

    if response[:tool_use].present?
      create_call = response[:tool_use].find { |t| t[:name] == "create_thread" }
      if create_call
        result = { tool_call_log: [{ name: "create_thread", input: create_call[:input] }] }
        thread_data = extract_thread_from_result(result)
      end
    end

    # Nudge if needed
    if thread_data.nil?
      nudge = @llm.chat(
        system: system_prompt,
        messages: [
          { role: "user", content: user_prompt },
          { role: "assistant", content: response[:content].to_s },
          { role: "user", content: "You MUST call the create_thread tool now with your thread design." }
        ],
        tools: [XThreadTools::CreateThreadTool.to_tool_definition(posting_mode: @posting_mode, max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count)],
        thinking: { type: "enabled", budget_tokens: 10_000 },
        max_tokens: 16_000
      )

      if nudge[:tool_use].present?
        create_call = nudge[:tool_use].find { |t| t[:name] == "create_thread" }
        if create_call
          result = { tool_call_log: [{ name: "create_thread", input: create_call[:input] }] }
          thread_data = extract_thread_from_result(result)
        end
      end
    end

    if thread_data
      enrich_tweets_with_atoms!(thread_data[:tweets], atoms)
      ensure_article_url_in_last_tweet!(thread_data[:tweets])

      @x_thread.update!(
        tweets: thread_data[:tweets],
        generation_status: "generated",
        generation_response: "Assembled from #{atoms.length} atoms. Rationale: #{thread_data[:rationale]}",
        generated_at: Time.current,
        source_content_hash: @post.structured_content.present? ? Digest::SHA256.hexdigest(@post.structured_content.to_json) : nil
      )
      log "[XThreadDesignerService:#{@x_thread.id}].assemble! - success, #{thread_data[:tweets].length} tweets"
      compress_overlong_tweets!
    else
      @x_thread.update!(
        generation_status: "failed",
        last_error: "LLM did not call create_thread tool during assembly"
      )
      log "[XThreadDesignerService:#{@x_thread.id}].assemble! - failed: no create_thread call"
    end

    @x_thread
  rescue => e
    log "[XThreadDesignerService:#{@x_thread.id}].assemble! - error: #{e.class}: #{e.message}"
    @x_thread.update!(
      generation_status: "failed",
      last_error: "#{e.class}: #{e.message}".truncate(2000)
    )
    @x_thread
  end

  # Design a thread. Updates the XThread in place.
  #
  # @return [XThread] the updated thread
  def design!
    log "[XThreadDesignerService:#{@x_thread.id}].design! - starting"
    design_start = Process.clock_gettime(Process::CLOCK_MONOTONIC)

    @x_thread.update!(generation_status: "generating")

    prompt_builder = XThreadPromptBuilder.new(@post, direction: @direction, posting_mode: @posting_mode,
      max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count,
      writing_voice_id: @x_thread.writing_voice_id)
    system_prompt = prompt_builder.build_system_prompt
    user_prompt = prompt_builder.build_user_prompt

    # If editor curated atoms, inject them as guidance for the agentic loop
    if @x_thread.atoms.present? && @x_thread.atoms.any?
      atom_lines = @x_thread.atoms.each_with_index.map do |atom, i|
        atom = atom.with_indifferent_access
        line = "#{i + 1}. [#{atom[:type]}] #{atom[:content]}"
        line += " (Media ID: #{atom[:media_id]})" if atom[:media_id].present?
        line += " (Quote: #{atom[:quote_tweet_url]})" if atom[:quote_tweet_url].present? && @posting_mode == "manual"
        line
      end

      user_prompt += <<~ATOMS

        ## Editor's Selected Atoms (prioritize these)
        The editor curated these content atoms as the strongest material.
        Your thread SHOULD incorporate most of these. You may research
        additional supporting evidence, but these are the core building blocks.

        #{atom_lines.join("\n")}
      ATOMS
    end

    # Save the full prompt for debugging/evals
    @x_thread.update!(generation_prompt: "SYSTEM:\n#{system_prompt}\n\nUSER:\n#{user_prompt}")

    messages = [{ role: "user", content: user_prompt }]

    # Override system prompt for the loop
    @system_prompt = system_prompt

    result = run_tool_loop(messages)

    if result[:content].blank? && result[:tool_call_log].blank?
      @x_thread.update!(generation_status: "failed", last_error: "Empty response from LLM")
      return @x_thread
    end

    # Look for create_thread output in tool results
    thread_data = extract_thread_from_result(result)

    # Nudge: if the loop ended without create_thread but did research,
    # send one more call with full conversation context + only create_thread tool
    if thread_data.nil? && result[:tool_call_log].present?
      log "[XThreadDesignerService:#{@x_thread.id}].design! - nudge: loop ended without create_thread"

      nudge_messages = @_last_loop_messages + [{
        role: "user",
        content: "You have not called the create_thread tool yet. You MUST call create_thread now " \
                 "with your thread design based on your research above. Do not respond with text."
      }]

      nudge_response = @llm.chat(
        messages: nudge_messages,
        system: @system_prompt,
        tools: [XThreadTools::CreateThreadTool.to_tool_definition(posting_mode: @posting_mode, max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count)]
      )

      if nudge_response[:tool_use].present?
        create_call = nudge_response[:tool_use].find { |t| t[:name] == "create_thread" }
        if create_call
          result[:tool_call_log] << { name: "create_thread", input: create_call[:input] }
          thread_data = extract_thread_from_result(result)
          log "[XThreadDesignerService:#{@x_thread.id}].design! - nudge succeeded"
        end
      end
    end

    # Persist telemetry
    duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - design_start) * 1000).round
    telemetry = {
      "tool_calls" => result[:tool_call_log] || [],
      "messages" => @_last_loop_messages || [],
      "model" => AnthropicAdapter::MODEL_OPUS,
      "duration_ms" => duration_ms
    }

    if thread_data
      ensure_article_url_in_last_tweet!(thread_data[:tweets])

      @x_thread.update!(
        tweets: thread_data[:tweets],
        generation_status: "generated",
        generation_response: result[:content].to_s + "\n\nRationale: #{thread_data[:rationale]}",
        generated_at: Time.current,
        tool_call_log: telemetry,
        source_content_hash: @post.structured_content.present? ? Digest::SHA256.hexdigest(@post.structured_content.to_json) : nil
      )
      log "[XThreadDesignerService:#{@x_thread.id}].design! - success, #{thread_data[:tweets].length} tweets (#{duration_ms}ms)"
      compress_overlong_tweets!
    else
      @x_thread.update!(
        generation_status: "failed",
        generation_response: result[:content],
        last_error: "LLM did not call create_thread tool",
        tool_call_log: telemetry
      )
      log "[XThreadDesignerService:#{@x_thread.id}].design! - failed: no create_thread call"
    end

    @x_thread
  rescue => e
    log "[XThreadDesignerService:#{@x_thread.id}].design! - error: #{e.class}: #{e.message}"
    @x_thread.update!(
      generation_status: "failed",
      last_error: "#{e.class}: #{e.message}".truncate(2000)
    )
    @x_thread
  end

  private

  # ─── ToolCallingLoop interface ─────────────────────────────

  def tool_classes
    [
      XThreadTools::SearchKnowledgeTool,
      XThreadTools::SearchGarryTakesTool,
      XThreadTools::SearchXPostsTool,
      XThreadTools::GetStoryContextTool,
      XThreadTools::GrokXSearchTool,
      XThreadTools::ExaWebSearchTool,
      XThreadTools::GetThreadExamplesTool,
      XThreadTools::CreateThreadTool
    ]
  end

  # Override tool definitions to pass posting_mode + constraints to CreateThreadTool
  def loop_tool_definitions
    tool_classes.map do |tc|
      if tc == XThreadTools::CreateThreadTool
        tc.to_tool_definition(posting_mode: @posting_mode,
          max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count)
      else
        tc.to_tool_definition
      end
    end
  end

  def loop_system_prompt
    @system_prompt
  end

  def loop_llm_client
    @llm
  end

  def loop_user
    @x_thread.created_by
  end

  def loop_max_iterations
    8
  end

  # Override tool execution to inject grok_service into GrokXSearchTool
  def execute_tool_calls(tool_uses, tool_call_log, &block)
    tool_uses = [tool_uses] unless tool_uses.is_a?(Array)

    tool_uses.map do |tool_use|
      tool_class = tool_classes.find { |t| t.name == tool_use[:name] }

      block&.call({ type: :tool_execute, name: tool_use[:name], input: tool_use[:input] })

      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      result = if tool_class
        tool_kwargs = { user: loop_user }
        if tool_class == XThreadTools::CreateThreadTool
          tool_kwargs[:posting_mode] = @posting_mode
          tool_kwargs[:max_tweet_chars] = @max_tweet_chars
          tool_kwargs[:target_tweet_count] = @target_tweet_count
        end
        tool = tool_class.new(**tool_kwargs)
        # Inject shared service instances for search tools
        tool.grok_service = @grok_service if tool.respond_to?(:grok_service=)
        tool.exa_service = @exa_service if tool.respond_to?(:exa_service=)
        tool.call(tool_use[:input] || {})
      else
        "Unknown tool: #{tool_use[:name]}"
      end
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      log "[XThreadDesignerService:#{@x_thread.id}] tool=#{tool_use[:name]} duration=#{duration_ms}ms result_length=#{result.to_s.length}"

      tool_call_log << {
        name: tool_use[:name],
        input: tool_use[:input],
        duration_ms: duration_ms,
        result_length: result.to_s.length,
        result_count: (m = result.to_s.match(/Found (\d+)/)) ? m[1].to_i : nil
      }

      block&.call({ type: :tool_result, name: tool_use[:name], result: result, duration_ms: duration_ms })

      { id: tool_use[:id], name: tool_use[:name], result: result }
    end
  end

  # ─── Assemble prompt building ──────────────────────────────

  def build_assemble_system_prompt
    prompt_builder = XThreadPromptBuilder.new(@post, posting_mode: @posting_mode,
      max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count,
      writing_voice_id: @x_thread.writing_voice_id)
    examples = XThreadTools::GetThreadExamplesTool.new(user: @x_thread.created_by).call({})

    <<~PROMPT
      You are writing an X/Twitter thread promoting an article.

      #{@target_tweet_count ? "Write a thread of exactly #{@target_tweet_count} tweets" : "Write a thread of 3-8 tweets"} that a founder would actually post — specific,
      punchy, opinionated. Every tweet must earn the next click.

      IRON RULE: Never repeat content across tweets. Each quote tweet URL, each image,
      each stat appears in exactly ONE tweet. If you have 3 quote tweets, spread them
      across different tweets. Never attach the same media or quote to multiple tweets.

      IRON RULE: The last tweet MUST include the article URL (https://garryslist.org/posts/...).
      The entire point of the thread is driving traffic to our article. No exceptions.

      #{assemble_mode_rules}

      You MUST call the create_thread tool with your final thread.

      #{prompt_builder.voice_rules}

      ## Character Limits
      - Each tweet: max #{@max_tweet_chars || 280} weighted characters
      - URLs count as 23 characters (t.co wrapping)
      - Emojis count as 2 characters each
      - Attached media (images/video) count as 0 characters

      ## Opener Archetypes (pick the best fit)
      1. GUT PUNCH + MEDIA: Ultra-short (< 10 words), blunt moral claim. Image does the talking.
      2. MYSTERY BOX: Withhold the answer. Make them click for the reveal.
      3. BOLD CLAIM + SHOCKING MATH: Specific numbers that make you stop scrolling.
      4. CONTRARIAN PROVOCATION: Statement so bold people have to engage.
      5. INSIDER ACCESS: You were there, you saw it, authority from experience.
      6. PHILOSOPHICAL FOUNDER TAKE: Big-picture truth that resonates with builders.

      ## Reference: Top Viral Threads
      Study the arc, the specificity, the voice. These are the standard.
      #{examples}
    PROMPT
  end

  def build_assemble_prompt(atoms)
    prompt_builder = XThreadPromptBuilder.new(@post, posting_mode: @posting_mode,
      max_tweet_chars: @max_tweet_chars, target_tweet_count: @target_tweet_count,
      writing_voice_id: @x_thread.writing_voice_id)

    sections = []
    sections << "## Article\n"
    sections << "Title: #{@post.title}"
    sections << "URL: #{@post.article_url}"
    sections << "TLDR: #{@post.tldr}" if @post.tldr.present?
    sections << ""

    # Phase 1 context (shared with design prompt via XThreadPromptBuilder)
    sections += prompt_builder.article_context_sections

    # Selected atoms (the actual thread building blocks)
    sections << "## Selected Content Atoms (build your thread from these)\n"
    atoms.each_with_index do |atom, i|
      atom = atom.with_indifferent_access
      line = "#{i + 1}. [#{atom[:type]}] #{atom[:content]}"
      line += " (Media ID: #{atom[:media_id]})" if atom[:media_id].present?
      line += " (Quote: #{atom[:quote_tweet_url]})" if atom[:quote_tweet_url].present? && @posting_mode == "manual"
      sections << line
    end
    sections << ""

    # Media catalog: give the LLM full descriptions of available images
    image_atoms = atoms.select { |a| a.with_indifferent_access[:type] == "image" && a.with_indifferent_access[:media_id].present? }
    if image_atoms.any?
      sections << "## Available Media for Attachment"
      sections << "When writing a tweet that references an image, set media_content_media_ids to the correct ID."
      sections << ""
      image_atoms.each do |atom|
        atom = atom.with_indifferent_access
        sections << "### Media ID #{atom[:media_id]}"
        sections << "  #{atom[:content]}"
        sections << ""
      end
    end

    sections << "## Instructions"
    sections << ""
    tweet_count_str = @target_tweet_count ? "exactly #{@target_tweet_count}" : "3-8"
    sections << "Write #{tweet_count_str} tweets that build to a crescendo."
    sections << ""
    sections << "- Use the article's actual numbers, names, and language — no vague paraphrasing"
    sections << "- Each tweet adds something new — never restate tweet 1"
    sections << "- Shorter tweets hit harder. Stay under #{@max_tweet_chars || 280} weighted chars."
    sections << "- Hook tweet (tweet 1) should be SHORT and punchy — one claim, one number, or one image"
    sections << "- Last tweet: punchy CTA + article URL: #{@post.article_url}"
    if @posting_mode == "manual"
      sections << "- Set media_content_media_ids for image atoms, quote_tweet_url for quote tweets"
      sections << "- IRON RULE: Each quote tweet URL and each image appears in exactly ONE tweet — never duplicate"
    else
      sections << "- Set media_content_media_ids for image atoms"
      sections << "- Do NOT use quote_tweet_url (X API blocks it for automated accounts)"
      sections << "- IRON RULE: Each image appears in exactly ONE tweet — never duplicate"
    end
    sections << ""
    sections << "Call create_thread when done."

    if @direction.present?
      sections << "\n## Direction from Editor\n#{@direction}"
    end

    sections.join("\n")
  end

  def assemble_mode_rules
    if @posting_mode == "manual"
      <<~RULES
        MENTIONS & QUOTES:
        - You CAN use @mentions where relevant (e.g. @garrytan, @elonmusk). Use them when
          quoting or referencing someone directly — they make tweets feel authentic.
        - You CAN use quote_tweet_url to quote another tweet as supporting evidence.
        - Make the thread feel like a real person wrote it — @mentions and quote tweets
          are what distinguish a great tweetstorm from a generic blog summary.
      RULES
    else
      <<~RULES
        API RESTRICTIONS (non-negotiable):
        - NEVER use @mentions (e.g. @username) in tweet text. The X API rejects posts with
          @mentions on most access tiers. Refer to people by name instead (e.g. "Elon Musk"
          not "@elonmusk", "Garry Tan" not "@garrytan").
        - NEVER use quote_tweet_url. The X API blocks quote tweets for automated accounts.
          Instead, reference other people's takes by describing what they said.
      RULES
    end
  end

  # Auto-populate media IDs and quote URLs from atoms onto generated tweets.
  # This is a FALLBACK — if the LLM already set media_content_media_ids or
  # quote_tweet_url on a tweet, we respect those and skip heuristic matching.
  def enrich_tweets_with_atoms!(tweets, atoms)
    atoms_by_type = atoms.group_by { |a| (a["type"] || a[:type]).to_s }

    # For image atoms, attach media_id to tweets that reference them
    image_atoms = (atoms_by_type["image"] || []).select { |a| (a["media_id"] || a[:media_id]).present? }

    # IRON RULE: Track used URLs/media to prevent duplicates across tweets
    used_media_ids = Set.new(tweets.flat_map { |t| t["media_content_media_ids"] || [] })

    tweets.each do |tweet|
      text = tweet["text"].to_s.downcase

      # Skip image enrichment if LLM already set media IDs
      unless tweet["media_content_media_ids"].present?
        image_atoms.each do |atom|
          content = (atom["content"] || atom[:content]).to_s.downcase
          key_words = content.split(/\s+/).select { |w| w.length > 4 }.first(3)
          if key_words.any? && key_words.any? { |w| text.include?(w) }
            media_id = atom["media_id"] || atom[:media_id]
            next if used_media_ids.include?(media_id)
            tweet["media_content_media_ids"] ||= []
            tweet["media_content_media_ids"] << media_id
            used_media_ids.add(media_id)
          end
        end
      end
    end

    # Quote tweet enrichment — manual mode only (auto mode can't use quote tweets)
    if @posting_mode == "manual"
      quote_atoms = (atoms_by_type["quote_tweet"] || []).select { |a| (a["quote_tweet_url"] || a[:quote_tweet_url]).present? }
      used_quote_urls = Set.new(tweets.filter_map { |t| t["quote_tweet_url"] })

      tweets.each do |tweet|
        text = tweet["text"].to_s.downcase

        unless tweet["quote_tweet_url"].present?
          quote_atoms.each do |atom|
            content = (atom["content"] || atom[:content]).to_s.downcase
            key_words = content.split(/\s+/).select { |w| w.length > 4 }.first(3)
            if key_words.any? && key_words.any? { |w| text.include?(w) }
              url = atom["quote_tweet_url"] || atom[:quote_tweet_url]
              next if used_quote_urls.include?(url)
              tweet["quote_tweet_url"] = url
              used_quote_urls.add(url)
            end
          end
        end
      end
    end
  end

  # Guarantee the last tweet contains the article URL.
  # Handles 4 cases:
  #   text has URL + card_url set   → no-op
  #   text has URL + card_url blank → set card_url
  #   card_url has URL + text lacks → append card_url to text
  #   neither has URL               → append article_url to text, set card_url
  def ensure_article_url_in_last_tweet!(tweets)
    last_tweet = tweets.last
    return unless last_tweet

    article_url = @post.article_url
    text = last_tweet["text"].to_s
    card = last_tweet["card_url"].to_s
    # Check for post path (/posts/slug) not just host — handles env mismatch
    # where LLM uses garryslist.org but article_url returns localhost:3000
    post_path = "/posts/#{@post.to_param}"
    text_has_url = text.include?(post_path)
    card_has_url = card.include?(post_path)

    if text_has_url
      # URL already in text — just ensure card_url is set for link card preview
      last_tweet["card_url"] = article_url if !card_has_url
    elsif card_has_url
      # URL in card_url but not in text — append the card_url value to text
      separator = text.rstrip.match?(/[:\u2014—-]\s*\z/) ? " " : "\n"
      last_tweet["text"] = text.rstrip + separator + card
      log "[XThreadDesignerService:#{@x_thread.id}] auto-injected article URL into last tweet (was in card_url only)"
    else
      # URL missing entirely — append article URL and set card_url
      separator = text.rstrip.match?(/[:\u2014—-]\s*\z/) ? " " : "\n"
      last_tweet["text"] = text.rstrip + separator + article_url
      last_tweet["card_url"] = article_url
      log "[XThreadDesignerService:#{@x_thread.id}] auto-injected article URL into last tweet (was missing entirely)"
    end
  end

  # Auto-compress any tweets that exceed the character limit.
  # Called after save in both design! and assemble! flows.
  # Uses XThreadEditService#rewrite_to_fit! (Sonnet-powered compression).
  # Rescues errors per-tweet so one failure doesn't block the rest.
  def compress_overlong_tweets!
    max_chars = @max_tweet_chars || 280
    overlong = @x_thread.tweets.select do |tweet|
      XThread.weighted_char_count(tweet["text"].to_s) > max_chars
    end
    return if overlong.empty?

    log "[XThreadDesignerService:#{@x_thread.id}] #{overlong.length} tweet(s) over #{max_chars} chars, compressing"
    edit_service = XThreadEditService.new(@x_thread)

    overlong.each do |tweet|
      pos = tweet["position"]
      char_count = XThread.weighted_char_count(tweet["text"].to_s)
      log "[XThreadDesignerService:#{@x_thread.id}] compressing tweet position #{pos} (#{char_count} > #{max_chars})"
      edit_service.rewrite_to_fit!(position: pos)
      @x_thread.reload
    rescue => e
      log "[XThreadDesignerService:#{@x_thread.id}] compress tweet position #{pos} failed: #{e.class}: #{e.message}"
    end
  end

  # Extract thread data from the create_thread tool result
  def extract_thread_from_result(result)
    return nil unless result[:tool_call_log]

    # Find the create_thread tool call
    create_call = result[:tool_call_log].reverse.find { |tc| tc[:name] == "create_thread" }
    return nil unless create_call

    # The create_thread tool returns JSON — but we need to find it in the actual tool results.
    # The tool_call_log only has metadata. We need to parse from the LLM's tool call input.
    input = create_call[:input]
    return nil unless input

    tweets = (input["tweets"] || input[:tweets] || [])
    rationale = input["thread_rationale"] || input[:thread_rationale] || ""

    formatted_tweets = tweets.each_with_index.map do |t, i|
      tweet = {
        "position" => i,
        "text" => t["text"] || t[:text] || "",
        "media_content_media_ids" => t["media_content_media_ids"] || t[:media_content_media_ids] || [],
        "card_url" => t["card_url"] || t[:card_url],
        "x_tweet_id" => nil,
        "posted_at" => nil
      }
      # Only include quote_tweet_url in manual mode
      tweet["quote_tweet_url"] = t["quote_tweet_url"] || t[:quote_tweet_url] if @posting_mode == "manual"
      tweet
    end

    { tweets: formatted_tweets, rationale: rationale }
  end
end
