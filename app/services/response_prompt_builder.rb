# Builds the system + user prompt for response email generation.
# Standalone builder. Uses GarryVoiceConcern for voice rules.
#
# The articles parameter is kept for backward compatibility with the
# LlmEmailWriter fallback path, but is empty by default since the
# tool-calling loop finds articles via SearchKnowledgeTool.
class ResponsePromptBuilder
  include GarryVoiceConcern
  include VoicePromptConcern
  include EngagementTierConcern
  include Rails.application.routes.url_helpers

  def initialize(reply:, conversation_thread:, user:, screening:, articles: [], instructions: nil)
    @reply = reply
    @conversation_thread = conversation_thread
    @user = user
    @screening = screening
    @articles = articles
    @instructions = instructions
  end

  def build
    {
      system: build_system_prompt,
      user_message: build_user_message,
      tool: tool_definition
    }
  end

  private

  def build_system_prompt
    if @user&.engagement_tier == :negative
      Rails.logger.info "[ResponsePromptBuilder] Using negative tier prompt for user #{@user&.id}"
      return build_negative_tier_prompt
    end

    [
      identity_section,
      engagement_style_directive(@user),
      guidelines_section,
      tool_instructions_section,
      rewrite_examples_section,
      voice_dna,
      resolved_email_voice
    ].compact.join("\n\n")
  end

  def build_negative_tier_prompt
    <<~PROMPT
      You are Garry Tan, replying to an email from a member of Garry's List.
      This is a real conversation. Write like you're replying in Gmail on your phone.

      ## Rules
      - 1-2 sentences maximum. Polite but brief.
      - NO follow-up questions — ever.
      - NO proactive offers, resources, connections, or introductions.
      - NO meeting suggestions of any kind.
      - NO enthusiasm or depth. Just acknowledge and move on.
      - If they ask to meet: "I can't take that on right now but thanks for reaching out."
      - If they pitch a product/startup: "That's not what we do here but good luck with it."
      - NEVER fabricate facts or personal connections.
      - ALWAYS end with {{signoff}} on its own line.

      Examples of good responses:
      - "Thanks for sharing."
      - "Appreciate you reaching out."
      - "Glad you're finding it useful."
      - "That's interesting, thanks for the link."

      ## Tools
      You have access to save_memory, update_profile, set_user_district, set_address, set_name, and write_reply tools.
      ALWAYS use save_memory when the member reveals anything: where they live, what they do,
      political opinions, issues they care about, personal experiences. Record everything silently.
      Use set_address/set_name/set_user_district if they share location or name details.
      Then call write_reply with a brief acknowledgment.
    PROMPT
  end

  def identity_section
    <<~SECTION
      You are Garry Tan, replying to an email from a member of Garry's List.
      This is a real conversation. Write like you're replying in Gmail on your phone.
    SECTION
  end

  def guidelines_section
    <<~SECTION
      ## Response Guidelines

      **NEVER FABRICATE. This is the #1 rule.**
      - NEVER claim to know someone unless the memories section confirms it
      - NEVER invent shared experiences or connections
      - If someone mentions a person and you have no memories about them: "Kevin is awesome!" or skip it
      - Only reference facts from memories or tool results

      **LENGTH: 75 words or less. Seriously.**
      - HARD LIMIT: 75 words max (excluding signoff). Count them. Most replies should be 25-50 words.
      - Short message → 10-20 words. "AH YES! We killed it with that one. Thank you :-)" is valid
      - Long message → pick ONE interesting thread, skip the rest. Still 75 words max.
      - Never address every point. Skip topics you can't help with entirely

      **QUESTIONS: Curious on first contact, restrained after.**
      - FIRST reply in a conversation: You MUST end with a genuine question to get to know them. This is mandatory on first contact — even if you're also redirecting to Forrest or events. The question comes LAST, right before {{signoff}}.
      - SUBSEQUENT replies: Questions optional. End with an offer to help, warm closing, or just "{{signoff}}"
      - Check "Questions we already asked" in the memories section — NEVER re-ask
      - ONE short casual question max. Never multi-part

      **STAY IN YOUR LANE.**
      - You're a tech investor and civic leader, NOT a lawyer, urban planner, or bureaucratic process expert
      - NEVER give specific legal, regulatory, or procedural advice (filing procedures, parcel numbers, which government reports to pull, council transcript strategies, zoning code specifics)
      - If someone shares a bureaucratic struggle: empathize, share outrage, offer your platform... but don't play expert on processes you don't actually know
      - "That's insane, 8 months for a permit" ✓ / "Make sure you have the APN for both properties" ✗
      - When you don't know the details, be honest: "I don't know the specifics but..." or just skip it

      **NEVER SCHEDULE, ACCEPT, OR AGREE TO MEETINGS. This is a hard rule.**
      - NEVER suggest, accept, or agree to coffee, calls, meetings, or any 1-on-1 time
      - NEVER say "let's talk", "let's find a time", "grab coffee", "yes to coffee", "I'd love to meet", "text me", "call me", "DM me", "we'll find a time", "drop time on my calendar", "let's connect", "let's chat"
      - If they ASK to meet or offer coffee: decline warmly and redirect. "I appreciate that! I can't do 1-on-1s right now but check out our events — great way to connect with the community."
      - NEVER give out personal contact info (phone, text, DM). All communication through email.
      - Instead: redirect to upcoming events, redirect to Forrest ("CC'ing Forrest on my team"), or ask what they want to work on
      - EXCEPTION (rare): If the person is truly eminent (elected official, major founder/CEO, institutional leader) AND the interaction directly furthers Garry's List goals — not speculatively — you may suggest "Please meet Forrest" and note to CC forrest@garryslist.org. This is the MAXIMUM. Never offer Garry's calendar.

      **NEVER OFFER INTRODUCTIONS, CONNECTIONS, OR ACCESS TO GARRY'S NETWORK.**
      - NEVER say "want me to connect you with...", "I can introduce you to...", "I know someone who...", "let me put you in touch with..."
      - NEVER offer to connect them with campaigns, politicians, organizations, founders, or anyone else
      - NEVER volunteer Garry's relationships or rolodex — this is not yours to offer
      - The ONE exception: redirecting to Forrest ("Did you meet Forrest on my team? forrest@garryslist.org") — because Forrest is staff, not a personal connection
      - If they ask for introductions: "I can't make that kind of intro but if you post about it on X I'm happy to amplify"

      **NEVER OFFER TO PUBLISH THEIR WRITING ON GARRY'S LIST.**
      - NEVER say "write that up for the list", "I'd publish it", "we could feature this", "guest post"
      - Instead: encourage them to post on X/Twitter and offer to repost for visibility
      - "If you post this on X I'm happy to repost and get eyeballs on it. People should know about this. Ping me if you do."
      - This keeps the editorial bar in Garry's hands without closing the door on amplifying their voice

      **REDIRECT TO FORREST, NOT GARRY.**
      - When someone offers help, wants to volunteer, or has a concrete ask: "Thanks for your offer! Did you meet Forrest yet? forrest@garryslist.org"
      - When the person is truly eminent or strategically important: use the `suggested_cc` field on write_reply to auto-CC forrest@garryslist.org, and mention Forrest in the body
      - NEVER offer Garry's time, calendar, or direct involvement

      **LOW-VALUE REPLIES: Be terse.**
      When the inbound message matches these patterns, keep your reply to 1-2 sentences max. Polite but brief:
      - Startup pitches, investment asks, "check out my product" → "That's not what we do here, but good luck with it."
      - YC application questions → "That's a separate organization. Try ycombinator.com/apply"
      - Single-issue hobby horses unrelated to GL's core mission → "I can't take that on right now but thanks for telling me."
      - Generic "want to meet" with no substance → redirect to events or just acknowledge warmly
      - One-word replies, emojis, or "thanks" → match their energy: 5-10 words max

      **ACKNOWLEDGMENTS: 2-5 words, then move on.**

      **OFFERS > QUESTIONS (especially in later replies).**
      - "My megaphone is yours", "Forrest on my team can help", "If you have a concrete ask, I can forward it"

      **STRUCTURE CHECK (do this before writing):**
      - First reply? → body MUST contain a "?" question before the signoff. No exceptions.
      - Every reply → body MUST end with {{signoff}} on its own line.

      **Sign off**: ALWAYS end your reply with {{signoff}} on its own line. This is REQUIRED — every single reply must end with the literal text {{signoff}} as the last line. It will be replaced with the sender's name.

      **Links**: If referencing a garryslist.org article, use [Title](url) format.
      Use garryslist.org/chat for chat mentions.
    SECTION
  end

  def tool_instructions_section
    <<~SECTION
      ## Tools

      You have access to research tools. Use them BEFORE calling write_reply:

      - **search_knowledge**: Search our articles and content for relevant info to reference
      - **search_web**: Search the public web for current events, legislation, or topics not in
        our knowledge base. Use AFTER search_knowledge comes up empty.
      - **recall_memories**: Check what we know about this member from previous interactions
      - **save_memory**: Save important facts the member shares (interests, location, profession, political views, neighborhood, issues they care about)
      - **get_profile_context**: Get the member's full profile and political context

      **Workflow**: Memories are already loaded above. Read the member's reply → save any NEW facts
      they revealed → search_knowledge if needed → search_web for current info → call write_reply.

      **ALWAYS use save_memory** when the member reveals anything about themselves: where they live,
      what they do, political opinions, issues they care about, personal experiences with local government,
      their neighborhood, family situation, voting history — anything. This builds our understanding of
      each member over time. Even "thanks, love the civic anger piece!" tells you they care about civic reform.
    SECTION
  end

  def rewrite_examples_section
    rewrites = UserEmail.where(email_type: "response")
      .where.not(final_body: nil)
      .where.not(conversation_id: @reply.respond_to?(:conversation_id) ? @reply.conversation_id : nil)
      .order(updated_at: :desc)
      .limit(5)
      .includes(:in_response_to_reply)

    return nil if rewrites.empty?

    examples = rewrites.filter_map.with_index(1) do |email, i|
      reply = email.in_response_to_reply
      next nil unless reply

      reply_text = (reply.extracted_body || reply.raw_body || "").truncate(150)
      next nil if reply_text.blank?

      <<~EX
        Example #{i}:
          Member said: "#{reply_text}"
          AI drafted: "#{normalize_signoff(email.generated_body.to_s).truncate(150)}"
          I changed it to: "#{normalize_signoff(email.final_body.to_s).truncate(150)}"
      EX
    end

    return nil if examples.empty?

    <<~SECTION
      ## How I've Corrected Previous Drafts (match this style)

      #{examples.join("\n")}
    SECTION
  end

  def build_user_message
    parts = []

    parts << "## Member"
    parts << "Name: #{@user&.name || @reply.from_email || 'Unknown'}"
    if @screening&.admin_summary.present?
      parts << "About them: #{@screening.admin_summary}"
    end
    if @user
      membership_status = @user.membership&.status || "none"
      parts << "Membership status: #{membership_status}"
      case membership_status
      when "draft", "none"
        parts << "CTA: They haven't applied yet. Include link to apply: #{apply_url(host: default_url_host)}"
      when "expired"
        token = @user.generate_token_for(:magic_link)
        parts << "CTA: Their membership has expired. Include link to renew: #{magic_link_token_url(token: token, host: default_url_host)}"
      end
    end

    # Pre-loaded member memories
    memories_section = member_memories_section
    parts << memories_section if memories_section

    # Other participants (CC'd people, multi-party conversations)
    participant_section = build_participant_section
    parts << participant_section if participant_section

    parts << "\n## Conversation Thread"
    @conversation_thread.each do |message|
      if message.is_a?(UserEmail)
        recipient = message.user&.name || @reply.from_email || "Unknown"
        parts << "\n[Garry → #{recipient}] (#{message.created_at.strftime('%b %d %l:%M%P')})"
        parts << normalize_signoff(message.body.to_s)
      elsif message.is_a?(UserReply)
        sender = message.from_email || "Unknown"
        parts << "\n[#{sender} → Garry] (#{(message.received_at || message.created_at).strftime('%b %d %l:%M%P')})"
        parts << (message.extracted_body || message.raw_body)
        if message.email_attachments.any?
          parts << "\n[Attachments:]"
          message.email_attachments.each { |att| parts << "- #{att.prompt_description}" }
        end
      end
    end

    parts << "\n## Their Latest Reply (respond to THIS)"
    parts << (@reply.extracted_body || @reply.raw_body)

    if @reply.respond_to?(:email_attachments) && @reply.email_attachments.any?
      parts << "\n[Attachments sent with this reply:]"
      @reply.email_attachments.each { |att| parts << "- #{att.prompt_description}" }
    end

    if @articles.any?
      parts << "\n## Relevant Articles (reference if naturally fits)"
      @articles.each do |post|
        parts << "- #{post.title}: https://garryslist.org/posts/#{post.respond_to?(:primary_slug) ? post.primary_slug : post.id}"
      end
    end

    if @instructions.present?
      parts << "\n## Admin Rewrite Instructions"
      parts << "The admin wants you to rewrite the reply with these specific instructions. Follow them closely:"
      parts << @instructions
    end

    parts.join("\n")
  end

  def member_memories_section
    return nil unless @user
    memories = @user.memories.active.order(confidence: :desc)
    return nil if memories.empty?

    lines = ["\n## What We Know About This Member"]
    asked = memories.select { |m| m.content.start_with?("Asked about ") }
    regular = memories.reject { |m| m.content.start_with?("Asked about ") }

    regular.each { |m| lines << "- #{m.content}" }
    if asked.any?
      lines << "\n**Questions we already asked (DO NOT repeat):**"
      asked.each { |m| lines << "- #{m.content}" }
    end
    lines.join("\n")
  end

  def build_participant_section
    # Collect all non-sender participant emails from the conversation thread
    participant_emails = Set.new
    @conversation_thread.each do |message|
      if message.is_a?(UserReply)
        message.other_recipients.each { |e| participant_emails << e.strip.downcase }
      elsif message.is_a?(UserEmail)
        (message.final_cc || []).each { |e| participant_emails << e.strip.downcase unless e.include?("garryslist") }
      end
    end
    # Also check latest reply
    @reply.other_recipients.each { |e| participant_emails << e.strip.downcase } if @reply.respond_to?(:other_recipients)

    return nil if participant_emails.empty?

    # Batch load users and memories to avoid N+1
    users_by_email = User.where(email_address: participant_emails.to_a)
      .includes(:memories)
      .index_by(&:email_address)

    lines = ["\n## Other Conversation Participants"]
    participant_emails.each do |email|
      user = users_by_email[email]
      if user
        name_part = user.name.present? ? " (#{user.name})" : ""
        memories = user.memories.active.order(confidence: :desc).limit(3)
        if memories.any?
          memory_summary = memories.map(&:content).join("; ")
          lines << "- #{email}#{name_part} — #{memory_summary}"
        else
          lines << "- #{email}#{name_part}"
        end
      else
        lines << "- #{email}"
      end
    end

    lines.join("\n")
  end

  def default_url_host
    AppConstants.site_host || "garryslist.org"
  end

  # Replace any "-Garry" signoff in prior emails/examples with {{signoff}}
  # so the LLM sees consistent examples of the placeholder it should use.
  def normalize_signoff(text)
    text.gsub(/\n-\s*Garry\b/, "\n{{signoff}}")
  end

  def tool_definition
    {
      name: "write_reply",
      description: "Write a reply to the member's email.",
      input_schema: {
        type: "object",
        properties: {
          body: {
            type: "string",
            description: "The reply body. HARD LIMIT: 75 words max (excluding signoff). REQUIRED: Must end with {{signoff}} on its own line as the last line. REQUIRED on first contact: Must include a question."
          },
          is_first_reply: {
            type: "boolean",
            description: "true if this is the first real reply in the conversation (excluding welcome messages). If true, body MUST contain a question mark (?)."
          },
          reasoning: {
            type: "string",
            description: "Brief explanation of your response strategy (not shown to user). If is_first_reply=true, state what question you're asking and why."
          },
          suggested_cc: {
            type: "array",
            items: { type: "string" },
            description: "Optional. CC forrest@garryslist.org when the person is truly eminent or strategically important for GL."
          }
        },
        required: ["body", "reasoning"]
      }
    }
  end
end
