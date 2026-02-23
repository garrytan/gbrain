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
#   │  (with 7 tools)    │◄────│ Tool: grok_*     │  │
#   └────────┬───────────┘     │ Tool: get_*      │  │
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
#            ├── YES ──► Enrich with atom media/quotes, save
#            └── NO ───► Nudge once, then fail
#
class XThreadDesignerService
  include ToolCallingLoop
  include VerboseLogging

  def initialize(x_thread, direction: nil)
    @x_thread = x_thread
    @post = x_thread.post
    @direction = direction || x_thread.direction
    @grok_service = GrokSearchService.new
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
      tools: [XThreadTools::CreateThreadTool.to_tool_definition]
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
        tools: [XThreadTools::CreateThreadTool.to_tool_definition]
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

      @x_thread.update!(
        tweets: thread_data[:tweets],
        generation_status: "generated",
        generation_response: "Assembled from #{atoms.length} atoms. Rationale: #{thread_data[:rationale]}",
        generated_at: Time.current
      )
      log "[XThreadDesignerService:#{@x_thread.id}].assemble! - success, #{thread_data[:tweets].length} tweets"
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

    @x_thread.update!(generation_status: "generating")

    prompt_builder = XThreadPromptBuilder.new(@post, direction: @direction)
    system_prompt = prompt_builder.build_system_prompt
    user_prompt = prompt_builder.build_user_prompt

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
        tools: [XThreadTools::CreateThreadTool.to_tool_definition]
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

    if thread_data
      @x_thread.update!(
        tweets: thread_data[:tweets],
        generation_status: "generated",
        generation_response: result[:content].to_s + "\n\nRationale: #{thread_data[:rationale]}",
        generated_at: Time.current
      )
      log "[XThreadDesignerService:#{@x_thread.id}].design! - success, #{thread_data[:tweets].length} tweets"
    else
      @x_thread.update!(
        generation_status: "failed",
        generation_response: result[:content],
        last_error: "LLM did not call create_thread tool"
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
      XThreadTools::GetThreadExamplesTool,
      XThreadTools::CreateThreadTool
    ]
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
        tool = tool_class.new(user: loop_user)
        # Inject grok service for the grok search tool
        tool.grok_service = @grok_service if tool.respond_to?(:grok_service=)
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
    prompt_builder = XThreadPromptBuilder.new(@post)
    examples = XThreadTools::GetThreadExamplesTool.new(user: @x_thread.created_by).call({})

    <<~PROMPT
      You are a thread designer for @garrytan on X/Twitter. Your job is to create
      a thread of 3-8 tweets from pre-selected content atoms.

      The atoms are the RAW MATERIAL. The article context gives you NARRATIVE ARC.
      Your job: turn atoms into a thread that builds to a crescendo —
      each tweet more compelling than the last.

      CRITICAL: You MUST call the create_thread tool with your final thread.
      Do NOT respond with text — only call the tool.

      #{prompt_builder.thread_design_rules}

      #{prompt_builder.voice_rules}

      ## Reference: @garrytan's Top Viral Threads
      #{examples}
    PROMPT
  end

  def build_assemble_prompt(atoms)
    prompt_builder = XThreadPromptBuilder.new(@post)

    sections = []
    sections << "## Article\n"
    sections << "Title: #{@post.title}"
    sections << "URL: https://garryslist.org/posts/#{@post.to_param}"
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
      line += " (Quote: #{atom[:quote_tweet_url]})" if atom[:quote_tweet_url].present?
      sections << line
    end
    sections << ""

    # Crescendo-aware instructions
    sections << "## Instructions"
    sections << ""
    sections << "BUILD A CRESCENDO: The thread must escalate in intensity."
    sections << "- Tweet 1: Hook that stops the scroll. Use the article's hook angle above."
    sections << "- Middle tweets: Each MUST incorporate its atom's content directly into"
    sections << "  punchy text. Don't just mention it — weave the stat/quote/fact in."
    sections << "- Final tweets: Peak intensity ('so what' moment), then CTA with article link."
    sections << ""
    sections << "ATOM INCORPORATION RULES:"
    sections << "- STAT atoms: Lead with the number. '$6.5B/yr' not 'significant impact'"
    sections << "- BANGER TAKE atoms: Use the take AS the tweet, edit for punch only"
    sections << "- QUOTE TWEET atoms: Write a reaction/setup, set quote_tweet_url in the tool call"
    sections << "- IMAGE atoms: Write text that complements the image, set media_content_media_ids"
    sections << "- NEWS FACT atoms: Frame with 'why it matters' angle"
    sections << "- LINK CARD: Last tweet. Punchy CTA + URL"
    sections << ""
    sections << "CRITICAL CHARACTER LIMIT:"
    sections << "- EVERY tweet MUST be under 280 weighted chars. URLs count as 23, emoji as 2."
    sections << "- Hook tweet (tweet 1) must be SHORT and punchy — don't cram the entire stat."
    sections << "  Pull ONE number or ONE claim for the hook, save detail for tweet 2."
    sections << "- If a tweet is close to 280 chars, CUT words. Shorter is better."
    sections << ""
    sections << "- Call create_thread with the result"

    if @direction.present?
      sections << "\n## Direction from Editor\n#{@direction}"
    end

    sections.join("\n")
  end

  # Auto-populate media IDs and quote URLs from atoms onto generated tweets
  def enrich_tweets_with_atoms!(tweets, atoms)
    atoms_by_type = atoms.group_by { |a| (a["type"] || a[:type]).to_s }

    # For image atoms, attach media_id to tweets that reference them
    image_atoms = (atoms_by_type["image"] || []).select { |a| (a["media_id"] || a[:media_id]).present? }
    quote_atoms = (atoms_by_type["quote_tweet"] || []).select { |a| (a["quote_tweet_url"] || a[:quote_tweet_url]).present? }

    tweets.each do |tweet|
      text = tweet["text"].to_s.downcase

      # Try to match image atoms to tweets by content overlap
      image_atoms.each do |atom|
        content = (atom["content"] || atom[:content]).to_s.downcase
        # Simple overlap: if tweet text contains key words from atom content
        key_words = content.split(/\s+/).select { |w| w.length > 4 }.first(3)
        if key_words.any? && key_words.any? { |w| text.include?(w) }
          media_id = atom["media_id"] || atom[:media_id]
          tweet["media_content_media_ids"] ||= []
          tweet["media_content_media_ids"] << media_id unless tweet["media_content_media_ids"].include?(media_id)
        end
      end

      # Try to match quote tweet atoms
      quote_atoms.each do |atom|
        content = (atom["content"] || atom[:content]).to_s.downcase
        key_words = content.split(/\s+/).select { |w| w.length > 4 }.first(3)
        if key_words.any? && key_words.any? { |w| text.include?(w) }
          tweet["quote_tweet_url"] ||= atom["quote_tweet_url"] || atom[:quote_tweet_url]
        end
      end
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
      {
        "position" => i,
        "text" => t["text"] || t[:text] || "",
        "media_content_media_ids" => t["media_content_media_ids"] || t[:media_content_media_ids] || [],
        "quote_tweet_url" => t["quote_tweet_url"] || t[:quote_tweet_url],
        "card_url" => t["card_url"] || t[:card_url],
        "x_tweet_id" => nil,
        "posted_at" => nil
      }
    end

    { tweets: formatted_tweets, rationale: rationale }
  end
end
