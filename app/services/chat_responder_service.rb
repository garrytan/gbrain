class ChatResponderService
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
    ChatTools::ElectionResultsTool,
    # User memory and profile tools
    ChatTools::UpdateProfileTool,
    ChatTools::SaveMemoryTool,
    ChatTools::RecallMemoriesTool,
    ChatTools::OrganizationRecommendationsTool,
    ChatTools::GetProfileContextTool
  ].freeze

  MAX_TOOL_ITERATIONS = 5
  MAX_TOOL_ITERATIONS_ADMIN = 10

  def initialize(conversation:, user_message:)
    @conversation = conversation
    @user = conversation.user
    @user_message = user_message
    @llm = LlmClient.new(adapter: AnthropicAdapter.for_channel(:chat))
    @context_builder = ChatContextBuilder.new(user: @user, conversation: @conversation)
    @tool_call_log = []
    @max_tokens = @user.admin? ? 8192 : nil  # nil = adapter default (4096)
  end

  def call(stream: false, &block)
    # Clear any previously tracked sources
    ChatTools::SearchKnowledgeTool.clear_cited_sources!

    # Save user message
    @conversation.add_user_message(@user_message)

    # Build messages for context
    messages = build_messages

    # Get response (with tool handling)
    response = get_response_with_tools(messages, stream: stream, &block)

    # Collect cited sources from knowledge search
    cited_source_ids = ChatTools::SearchKnowledgeTool.cited_source_ids.dup
    ChatTools::SearchKnowledgeTool.clear_cited_sources!

    # Save assistant response with cited sources
    metadata = response[:metadata] || {}
    metadata[:tool_calls] = @tool_call_log if @tool_call_log.any?

    @conversation.add_assistant_message(
      response[:content],
      metadata: metadata,
      cited_source_ids: cited_source_ids
    )

    # Update conversation title AFTER response is saved
    # Track previous title to know if we need to update sidebar
    previous_title = @conversation.title

    # - First 2 messages: use simple truncation (fast)
    # - Message 3+: use LLM to generate smart title (periodically)
    if @conversation.message_count <= 2
      @conversation.update(title: @conversation.generate_title_from_first_message)
    elsif @conversation.message_count == 3 || (@conversation.message_count > 3 && @conversation.message_count % 5 == 0)
      @conversation.generate_smart_title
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

  def generate_onboarding_greeting
    greeting_instruction = @context_builder.build_greeting_instruction

    messages = [
      {
        role: "user",
        content: greeting_instruction
      }
    ]

    response = @llm.chat(
      messages: messages,
      system: build_system_prompt,
      tools: tool_definitions,
      stream: false
    )

    # Handle any tool calls (unlikely for greeting, but just in case)
    if response[:tool_use].present?
      response = get_response_with_tools(messages, stream: false)
    end

    # Save only the assistant's greeting (no user message saved)
    @conversation.add_assistant_message(
      response[:content],
      metadata: response[:metadata]
    )

    response
  end

  def build_messages
    @conversation.messages_for_context.map(&:to_api_format)
  end

  def build_system_prompt
    prompt = load_system_prompt
    if @user.admin?
      prompt += "\n\n## Context\n"
      prompt += "Current date: #{Time.current.strftime('%B %d, %Y')}\n"
      prompt += "Current time: #{Time.current.strftime('%I:%M %p %Z')}\n"
    else
      prompt += "\n\n## User Context\n"
      prompt += @context_builder.build_user_context
    end
    prompt
  end

  def load_system_prompt
    filename = @user.admin? ? "garry_agent_admin.txt" : "garry_agent.txt"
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
    TOOLS.map(&:to_tool_definition)
  end

  def get_response_with_tools(messages, stream:, &block)
    iterations = 0
    max_iterations = @user.admin? ? MAX_TOOL_ITERATIONS_ADMIN : MAX_TOOL_ITERATIONS
    current_messages = messages.dup
    final_response = nil
    accumulated_content = ""  # Accumulate text across iterations

    loop do
      iterations += 1
      break if iterations > max_iterations

      response = if stream && block_given?
        @llm.chat(
          messages: current_messages,
          system: build_system_prompt,
          tools: tool_definitions,
          max_tokens: @max_tokens,
          stream: true,
          &block
        )
      else
        @llm.chat(
          messages: current_messages,
          system: build_system_prompt,
          tools: tool_definitions,
          max_tokens: @max_tokens,
          stream: false
        )
      end

      # Accumulate any text content from this response
      accumulated_content += response[:content] if response[:content].present?

      # Check if we need to handle tool calls
      if response[:tool_use].present?
        tool_results = handle_tool_calls(response[:tool_use], &block)

        # Build assistant content with both text and tool_use blocks
        assistant_content = []
        assistant_content << { type: "text", text: response[:content] } if response[:content].present?
        response[:tool_use].each do |tool|
          assistant_content << {
            type: "tool_use",
            id: tool[:id],
            name: tool[:name],
            input: tool[:input]
          }
        end

        current_messages << {
          role: "assistant",
          content: assistant_content
        }

        # Add tool results as user message with tool_result blocks
        tool_result_content = tool_results.map do |result|
          {
            type: "tool_result",
            tool_use_id: result[:id],
            content: result[:result].to_s
          }
        end

        current_messages << {
          role: "user",
          content: tool_result_content
        }

        # Continue loop to get next response
        next
      end

      # No tool calls, we're done
      final_response = response
      break
    end

    # Use accumulated content if final response is empty but we collected content earlier
    if final_response.nil? || final_response[:content].blank?
      if accumulated_content.present?
        # We have content from earlier in the loop - use it
        final_response = { content: accumulated_content, metadata: final_response&.dig(:metadata) || {} }
      else
        # Log detailed error info for debugging
        Rails.logger.error("ChatResponderService: Empty response from LLM - iterations: #{iterations}, user_message: #{@user_message.truncate(100)}")
        return {
          content: "Sorry, I ran into an unexpected issue processing your message. Could you try asking again?",
          metadata: { error: "empty_response", iterations: iterations }
        }
      end
    else
      final_response
    end
  end

  def handle_tool_calls(tool_uses, &block)
    tool_uses = [tool_uses] unless tool_uses.is_a?(Array)

    tool_uses.map do |tool_use|
      tool_class = TOOLS.find { |t| t.name == tool_use[:name] }

      block&.call({ type: :tool_execute, name: tool_use[:name], input: tool_use[:input] })

      start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      result = if tool_class
        tool_class.new(user: @user).call(tool_use[:input] || {})
      else
        "Unknown tool: #{tool_use[:name]}"
      end
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round

      @tool_call_log << {
        name: tool_use[:name],
        input: tool_use[:input],
        duration_ms: duration_ms,
        result_length: result.to_s.length
      }

      block&.call({ type: :tool_result, name: tool_use[:name], result: result, duration_ms: duration_ms })

      { id: tool_use[:id], name: tool_use[:name], result: result }
    end
  end

end
