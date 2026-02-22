# Designs X/Twitter threads for promoting Garry's List posts.
#
# Uses an agentic tool-calling loop (Opus 4.6) to research the topic,
# find quote-tweet targets, and design a thread of 3-8 tweets.
#
# ─── Agentic Loop Flow ──────────────────────────────────────────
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
