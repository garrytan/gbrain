class ChatResponderService
  TOOLS = [
    ChatTools::CandidateLookupTool,
    ChatTools::MeasureLookupTool,
    ChatTools::EndorsementsLookupTool,
    ChatTools::MyBallotTool,
    ChatTools::SetUserDistrictTool,
    ChatTools::SetAddressTool,
    ChatTools::SearchKnowledgeTool,
    ChatTools::ElectionResultsTool
  ].freeze

  MAX_TOOL_ITERATIONS = 5

  def initialize(conversation:, user_message:)
    @conversation = conversation
    @user = conversation.user
    @user_message = user_message
    @llm = LlmClient.new(adapter: AnthropicAdapter.for_user(@user))
  end

  def call(stream: false, &block)
    # Save user message
    @conversation.add_user_message(@user_message)

    # Build messages for context
    messages = build_messages

    # Get response (with tool handling)
    response = get_response_with_tools(messages, stream: stream, &block)

    # Save assistant response
    @conversation.add_assistant_message(
      response[:content],
      metadata: response[:metadata]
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
    # For onboarding, we prompt the LLM to initiate the conversation
    messages = [
      {
        role: "user",
        content: "[System: User just opened the chat for the first time. Initiate the onboarding conversation as described in your instructions. Welcome them warmly and ask for their address to determine their district.]"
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
    prompt += "\n\n## User Context\n"
    prompt += build_user_context
    prompt
  end

  def load_system_prompt
    prompt_path = Rails.root.join("config", "system_prompts", "garry_agent.txt")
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

  def build_user_context
    parts = []

    # Current date/time context
    parts << "Current date: #{Time.current.strftime('%B %d, %Y')}"
    parts << "Current time: #{Time.current.strftime('%I:%M %p %Z')}"
    parts << ""

    parts << "Name: #{@user.name}" if @user.name.present?

    # Address info
    if @user.address_1.present?
      address_parts = [@user.address_1]
      address_parts << @user.address_2 if @user.address_2.present?
      address_parts << [@user.city, @user.state].compact.join(", ")
      parts << "Address on file: #{address_parts.join(', ')}"
    end

    if @user.supervisor_district.present?
      parts << "SF Supervisor District: #{@user.supervisor_district} (confirmed)"

      # Include other districts if available
      if @user.districts.present?
        districts = @user.districts.symbolize_keys
        parts << "CA Assembly District: #{districts[:assembly]}" if districts[:assembly]
        parts << "CA State Senate District: #{districts[:senate]}" if districts[:senate]
        parts << "US Congressional District: #{districts[:congressional]}" if districts[:congressional]
        parts << "DCCC District: #{districts[:dccc]}" if districts[:dccc]
      end
    elsif @user.zip_code.present?
      parts << "ZIP code: #{@user.zip_code} (district not yet confirmed - ask for their address)"
    else
      parts << "District: Not yet determined (ask for their address)"
    end

    parts << "Verified member: #{@user.verified? ? 'Yes' : 'No'}"
    parts << "First conversation: #{(@conversation.message_count || 0) <= 1 ? 'Yes' : 'No'}"
    parts.join("\n")
  end

  def tool_definitions
    TOOLS.map(&:to_tool_definition)
  end

  def get_response_with_tools(messages, stream:, &block)
    iterations = 0
    current_messages = messages.dup
    final_response = nil

    loop do
      iterations += 1
      break if iterations > MAX_TOOL_ITERATIONS

      response = if stream && block_given?
        @llm.chat(
          messages: current_messages,
          system: build_system_prompt,
          tools: tool_definitions,
          stream: true,
          &block
        )
      else
        @llm.chat(
          messages: current_messages,
          system: build_system_prompt,
          tools: tool_definitions,
          stream: false
        )
      end

      # Check if we need to handle tool calls
      if response[:tool_use].present?
        tool_results = handle_tool_calls(response[:tool_use])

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

    # Ensure we have some content to save
    if final_response.nil? || final_response[:content].blank?
      Rails.logger.error("ChatResponderService: Empty response from LLM")
      { content: "I wasn't able to respond to that due to AI safety guidelines. Could you try rephrasing your question? I'm happy to discuss policy critiques and political opinions - just try a slightly different wording.", metadata: { safety_filtered: true } }
    else
      final_response
    end
  end

  def handle_tool_calls(tool_uses)
    tool_uses = [tool_uses] unless tool_uses.is_a?(Array)

    tool_uses.map do |tool_use|
      tool_class = TOOLS.find { |t| t.name == tool_use[:name] }

      if tool_class
        tool = tool_class.new(user: @user)
        result = tool.call(tool_use[:input] || {})
        { id: tool_use[:id], name: tool_use[:name], result: result }
      else
        { id: tool_use[:id], name: tool_use[:name], result: "Unknown tool: #{tool_use[:name]}" }
      end
    end
  end
end
