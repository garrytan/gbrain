class EventEmailPromptBuilder
  include GarryVoiceConcern

  TOOL_DEFINITION = {
    name: "write_event_email",
    description: "Write a personalized event email",
    input_schema: {
      type: "object",
      properties: {
        subject: { type: "string", description: "Email subject line - punchy, specific, mentions the event" },
        body: { type: "string", description: "Personalized body paragraph in plain text. Do NOT include a greeting (no 'Hi NAME'), sign-off, ticket link, or footer. Those are added by the email template. No em dashes." },
        personal_references: {
          type: "object",
          description: "What personal details about this user you referenced in the email",
          properties: {
            essay_references: { type: "array", items: { type: "string" }, description: "Which essay fields you referenced" },
            memory_references: { type: "array", items: { type: "string" }, description: "Specific memories or facts about the user you referenced" },
            connection_theme: { type: "string", description: "The theme connecting this person to the event or other attendees" }
          }
        }
      },
      required: %w[subject body personal_references]
    }
  }.freeze

  def initialize(user_context:, email_type:, special_instructions: nil)
    @user_context = user_context
    @email_type = email_type
    @special_instructions = special_instructions
  end

  def build
    {
      system: build_system_prompt,
      user_message: build_user_message,
      tool: TOOL_DEFINITION
    }
  end

  def build_system_prompt
    [
      identity_section,
      type_specific_section,
      voice_section,
      format_section,
      special_instructions_section
    ].compact.join("\n")
  end

  def build_user_message
    parts = []
    ctx = @user_context

    parts << "## About this person"
    parts << ""
    parts << "Name: #{ctx[:first_name]} (#{ctx[:full_name]})"
    parts << "Email: #{ctx[:email]}"
    parts << "Status: #{ctx[:membership_status_context]}"
    parts << "City: #{[ctx[:city], ctx[:state]].compact.join(', ')}" if ctx[:city] || ctx[:state]

    # Event details
    parts << ""
    parts << "## Event"
    parts << "Name: #{ctx[:event_name]}"
    parts << "Date: #{ctx[:event_date]}" if ctx[:event_date]
    parts << "Location: #{ctx[:event_location]}" if ctx[:event_location]
    parts << "Description: #{ctx[:event_description]}" if ctx[:event_description]
    parts << "RSVP Status: #{ctx[:rsvp_status]}"

    # Issue positions
    if ctx[:issue_positions].present?
      parts << ""
      parts << "### Their interests & positions"
      ctx[:issue_positions].each do |pos|
        parts << "- #{pos['issue']}: #{pos['stance']}#{pos['reasoning'] ? " (#{pos['reasoning']})" : ''}"
      end
    end

    # Politicians
    if ctx[:admired_politicians].present?
      parts << ""
      parts << "### Politicians they admire"
      ctx[:admired_politicians].each { |p| parts << "- #{p['name']}#{p['reasons'] ? ": #{p['reasons']}" : ''}" }
    end

    # Essays
    if ctx[:essays].present? && ctx[:essays].any?
      parts << ""
      parts << "### What they said in their application"
      ctx[:essays].each do |field, text|
        parts << "#{field.to_s.humanize}: #{text}"
      end
    end

    # Memories
    if ctx[:memories].present?
      parts << ""
      parts << "### What we know from chat"
      ctx[:memories].each { |m| parts << "- #{m}" }
    end

    # Meeting group context (for YSM emails)
    if @email_type == "you_should_meet" && ctx[:meeting_group_members].present?
      parts << ""
      parts << "## People they'll meet"
      parts << "Group: #{ctx[:meeting_group_name]}" if ctx[:meeting_group_name]
      parts << "Connection theme: #{ctx[:connection_theme]}" if ctx[:connection_theme]
      parts << "Meeting area: #{ctx[:meeting_area]}" if ctx[:meeting_area]
      ctx[:meeting_group_members].each do |member|
        parts << "- #{member[:name]}: #{member[:bio]}"
      end
      if ctx[:talking_points].present?
        parts << ""
        parts << "### Talking points"
        talking_points = ctx[:talking_points]
        talking_points = JSON.parse(talking_points) if talking_points.is_a?(String)
        talking_points.each { |tp| parts << "- #{tp}" } if talking_points.is_a?(Array)
      end
    end

    parts.join("\n")
  end

  private

  def identity_section
    recipient = if @user_context[:is_member] == false
      "someone interested in Garry's List"
    else
      "a member of Garry's List"
    end

    <<~IDENTITY
      You are Garry Tan writing a personal email to #{recipient},
      a civic engagement community for the Bay Area and California.

      This email should read exactly like you opened Gmail, typed it yourself, and hit send.
    IDENTITY
  end

  def type_specific_section
    case @email_type
    when "initial_invite"
      cta_line = if @user_context[:ticketed]
        "want to come — but do NOT include ticket links or URLs in the body. A ticket link is added automatically at the bottom of the email by the template. Do NOT reference an \"RSVP button\" — there is no button for ticketed events."
      else
        "want to come — but do NOT include RSVP links or URLs in the body. An RSVP button is added automatically by the email template."
      end
      <<~SECTION
        ## Email Type: Event Invitation

        You're personally inviting this person to an upcoming event. Make them feel
        specifically chosen — reference something from their profile, essays, or interests
        that connects to the event. Keep it short and direct.

        Include the event name, date, and location. End with something that makes them
        #{cta_line} Don't oversell — be confident and casual.

        Target length: 60-120 words.
      SECTION
    when "follow_up"
      cta_line = if @user_context[:ticketed]
        "Do NOT include ticket links or URLs — the template adds a ticket link automatically at the bottom. Do NOT reference an \"RSVP button\" — there is no button for ticketed events."
      else
        "Do NOT include RSVP links or URLs — the email template adds an RSVP button automatically."
      end
      <<~SECTION
        ## Email Type: Follow-up (Haven't RSVP'd)

        This person was invited but hasn't responded yet. Write a brief, casual follow-up.
        Don't be needy or prodding. Maybe mention something new about the event, or connect
        it to something specific about them.

        NEVER say "still waiting" or "haven't heard from you." Be confident and direct.
        If they don't come, that's fine. #{cta_line}

        Target length: 40-80 words.
      SECTION
    when "you_should_meet"
      <<~SECTION
        ## Email Type: You Should Meet (intro paragraph only)

        This person has confirmed their RSVP. Write ONLY a short, personalized intro paragraph
        explaining why you think they'll enjoy meeting the people in their group. Reference
        something specific about this person (from their essays, interests, or chat memories)
        and connect it to the group's theme or the other members.

        DO NOT list the group members, their bios, the group name, the meeting area, or
        talking points in the body — those will be added automatically by the email template.
        Your body should ONLY be the personalized intro paragraph + sign-off.

        Make it feel like you personally thought about who would have the best conversation.

        Target length: 40-80 words.
      SECTION
    when "save_the_date"
      no_button_line = if @user_context[:ticketed]
        "A ticket link is added automatically at the bottom of the email by the template. Do NOT say ticket details are \"coming soon\" or \"to follow\" — the link is already there. Do NOT reference an \"RSVP button\" — there is no button for ticketed events."
      else
        "No RSVP button will be added — this is purely a save-the-date."
      end
      if @user_context[:is_member]
        <<~SECTION
          ## Email Type: Save the Date (Member)

          This is a save-the-date announcement, not a formal invitation. Reference something
          from their profile, essays, or interests that connects them to this event's topic.
          Keep it warm and personal. Mention the event name and date.

          Do NOT include RSVP language, URLs, or any "members will receive early access" language.
          #{no_button_line}

          Target length: 60-100 words.
        SECTION
      else
        <<~SECTION
          ## Email Type: Save the Date (Non-Member)

          This person has started the application process but is not yet a member. Reference
          their essays or civic interests if available to connect them to the event topic.
          The event is for members only — the email template adds the appropriate CTA based
          on their application status, so do NOT include application links, membership status
          language, or "apply now" messaging in the body. Keep it welcoming.

          Do NOT include RSVP language, URLs, or any "members will receive early access" language.
          #{no_button_line}

          Target length: 60-100 words.
        SECTION
      end
    end
  end

  def voice_section
    email_voice_section
  end

  def format_section
    if @email_type.in?(%w[initial_invite follow_up])
      <<~FORMAT
        ## Format
        - Plain text only. No markdown headers (#, ##, ###). No italic.
        - **Bold** OK sparingly
        - Subject line: punchy, specific, mentions the event. NO em dashes.
        - Do NOT open with a greeting or the recipient's name. The template
          adds 'Hi {first_name},' before your content.
        - Do NOT sign off. The template adds the signature and footer blocks.
      FORMAT
    else
      <<~FORMAT
        ## Format
        - Plain text only. No markdown headers (#, ##, ###). No italic.
        - **Bold** OK sparingly
        - Subject line: punchy, specific, mentions the event. NO em dashes.
        - Sign off with:
          -Garry
          Founder, garryslist.org
      FORMAT
    end
  end

  def special_instructions_section
    return nil unless @special_instructions.present?
    "\n## Special Instructions\n#{@special_instructions}"
  end
end
