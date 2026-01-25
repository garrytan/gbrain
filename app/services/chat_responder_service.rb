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
    ChatTools::ElectionResultsTool,
    # User memory and profile tools
    ChatTools::UpdateProfileTool,
    ChatTools::SaveMemoryTool,
    ChatTools::RecallMemoriesTool,
    ChatTools::OrganizationRecommendationsTool,
    ChatTools::GetProfileContextTool
  ].freeze

  MAX_TOOL_ITERATIONS = 5

  def initialize(conversation:, user_message:)
    @conversation = conversation
    @user = conversation.user
    @user_message = user_message
    @llm = LlmClient.new(adapter: AnthropicAdapter.for_user(@user))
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
    @conversation.add_assistant_message(
      response[:content],
      metadata: response[:metadata],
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
    greeting_instruction = build_greeting_instruction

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

    # Location and district information
    if @user.districts.present? && @user.districts.any?
      parts << ""
      parts << "## Districts"

      # County/state context
      location_parts = []
      location_parts << @user.county if @user.county.present?
      location_parts << @user.state if @user.state.present?
      location_parts << @user.country if @user.country.present? && @user.country != "US"
      parts << "Location: #{location_parts.join(', ')}" if location_parts.any?

      # Primary district with supervisor info for SF
      if @user.primary_district_type.present?
        primary_label = format_district_label(@user.primary_district_type)
        primary_line = "**Primary**: #{primary_label} #{@user.primary_district_code}"

        # Add current supervisor for SF districts
        if @user.primary_district_type == "sf_supervisor" && @user.primary_district_code.present?
          supervisor_info = lookup_supervisor_info(@user.primary_district_code.to_i)
          primary_line += " (Supervisor: #{supervisor_info[:supervisor]})" if supervisor_info
        end
        parts << primary_line
      end

      # All other districts
      districts = @user.districts
      districts.each do |key, value|
        next if key == @user.primary_district_type  # Already shown as primary
        next if value.blank?

        label = format_district_label(key)
        parts << "#{label}: #{value}"
      end

    elsif @user.supervisor_district.present?
      # Legacy fallback for users with only supervisor_district
      supervisor_info = lookup_supervisor_info(@user.supervisor_district)
      if supervisor_info
        parts << "SF Supervisor District: #{@user.supervisor_district} - Current Supervisor: #{supervisor_info[:supervisor]}"
      else
        parts << "SF Supervisor District: #{@user.supervisor_district}"
      end
    elsif @user.zip_code.present?
      parts << "ZIP code: #{@user.zip_code} (district not yet confirmed - ask for their address)"
    else
      parts << "District: Not yet determined (ask for their address)"
    end

    parts << "Verified member: #{@user.verified? ? 'Yes' : 'No'}"
    parts << "First conversation: #{(@conversation.message_count || 0) <= 1 ? 'Yes' : 'No'}"

    # Political profile context
    profile_context = build_profile_context
    parts << profile_context if profile_context.present?

    parts.join("\n")
  end

  def build_profile_context
    profile = @user.political_profile
    memories = @user.memories.active.recent.limit(10)

    parts = ["\n## Political Profile"]

    if profile.present? && profile.completeness_score > 0
      parts << "Profile completeness: #{profile.completeness_score}%"

      if profile.profile_summary.present?
        parts << "Summary: #{profile.profile_summary}"
      end

      if profile.political_origin_story.present?
        parts << "Origin story: #{profile.political_origin_story}"
      end

      if profile.political_goals.present?
        parts << "Goals: #{profile.political_goals}"
      end

      if profile.issue_positions.present? && profile.issue_positions.any?
        positions = profile.issue_positions.map { |p| "#{p['issue']}: #{p['stance']}" }
        parts << "Key positions: #{positions.join('; ')}"
      end

      if profile.admired_politicians.present? && profile.admired_politicians.any?
        names = profile.admired_politicians.map { |p| p['name'] }
        parts << "Admires: #{names.join(', ')}"
      end

      if profile.disliked_politicians.present? && profile.disliked_politicians.any?
        names = profile.disliked_politicians.map { |p| p['name'] }
        parts << "Dislikes: #{names.join(', ')}"
      end
    else
      parts << "Profile completeness: 0% - You don't know anything about this user's political views yet."
      parts << "This is NOT a technical issue - you just haven't learned about them yet."
    end

    # Include memories
    if memories.any?
      parts << "\nThings you remember about this user:"
      memories.each do |m|
        confidence = m.confidence >= 70 ? "" : " (uncertain)"
        parts << "- [#{m.memory_type}] #{m.content}#{confidence}"
      end
    else
      parts << "\nNo memories stored yet - save insights as you learn about them."
    end

    # Suggest next profile question if incomplete
    if profile.blank? || profile.completeness_score < 80
      next_q = profile&.next_question || "What got you into politics in the first place?"
      parts << "\nSuggested question to ask (when natural): \"#{next_q}\""
    end

    parts.join("\n")
  end

  def tool_definitions
    TOOLS.map(&:to_tool_definition)
  end

  def get_response_with_tools(messages, stream:, &block)
    iterations = 0
    current_messages = messages.dup
    final_response = nil
    accumulated_content = ""  # Accumulate text across iterations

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

      # Accumulate any text content from this response
      accumulated_content += response[:content] if response[:content].present?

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

  # Format district type into a human-readable label
  def format_district_label(district_type)
    case district_type
    when "sf_supervisor" then "SF Supervisor District"
    when "oakland_city_council" then "Oakland City Council District"
    when "us_congress" then "US Congressional District"
    when "us_senate" then "US Senate"
    when /^(\w+)_assembly$/ then "#{$1.upcase} State Assembly"
    when /^(\w+)_senate$/ then "#{$1.upcase} State Senate"
    when /^(\w+)_county$/ then "#{$1.upcase} County"
    when "local" then "Local District"
    when "school_board" then "School Board"
    else district_type.to_s.titleize
    end
  end

  # Look up current supervisor from database (not Claude's potentially stale training data)
  def lookup_supervisor_info(district_number)
    return nil unless district_number.present?

    # Load supervisor data from CSV
    csv_path = Rails.root.join("db", "data", "sf_supervisor_districts.csv")
    return nil unless File.exist?(csv_path)

    CSV.foreach(csv_path, headers: true) do |row|
      if row["sup_dist_num"].to_i == district_number.to_i
        return {
          district: row["sup_dist_num"].to_i,
          supervisor: row["sup_name"],
          name: row["sup_dist_name"]
        }
      end
    end

    nil
  rescue => e
    Rails.logger.error("Failed to lookup supervisor info: #{e.message}")
    nil
  end

  # Check if user is in San Francisco (where we need district info)
  def user_in_sf?
    return false unless @user.city.present?
    @user.city.downcase.include?("san francisco") || @user.city.downcase == "sf"
  end

  # Build the greeting instruction based on user state
  # Extracted for testability
  def build_greeting_instruction
    if @user.supervisor_district.present? || (@user.primary_district_type.present? && @user.primary_district_code.present?)
      "[System: User just opened a new chat. They already have their address and district on file (see User Context). Welcome them back briefly with their district info, then ask ONE specific question to learn about them (what brought them here, what issues matter to them, etc.). End with a **bold question**.]"
    elsif @user.address_1.present? && user_in_sf?
      # User in SF with address but no district - we need their district for local races
      "[System: User just opened a new chat. They're in San Francisco but we couldn't determine their supervisor district from their address. Welcome them briefly and ask for their nearest cross streets or a more specific address so we can figure out their district. End with a **bold question**.]"
    elsif @user.address_1.present?
      # User outside SF with address - don't obsess over districts
      "[System: User just opened a new chat. They have an address on file (see User Context) but they're outside San Francisco. Welcome them briefly, acknowledge their location, and ask what brought them to Garry's List or what issues they care about. Don't ask about districts or addresses - just engage with them. End with a **bold question**.]"
    else
      "[System: User just opened the chat for the first time. Give a brief welcome (2-3 sentences about what you can help with), then ask for their address or nearest cross streets. ONE question only - don't also ask what brought them here yet. End with: **What's your address or nearest cross streets?**]"
    end
  end
end
