# Builds the system + user prompt for response email generation.
# Standalone builder. Uses GarryVoiceConcern for voice rules.
#
# The articles parameter is kept for backward compatibility with the
# LlmEmailWriter fallback path, but is empty by default since the
# tool-calling loop finds articles via SearchKnowledgeTool.
class ResponsePromptBuilder
  include GarryVoiceConcern
  include Rails.application.routes.url_helpers

  def initialize(reply:, conversation_thread:, user:, screening:, articles: [])
    @reply = reply
    @conversation_thread = conversation_thread
    @user = user
    @screening = screening
    @articles = articles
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
    [
      identity_section,
      guidelines_section,
      tool_instructions_section,
      rewrite_examples_section,
      voice_dna,
      email_voice_section
    ].compact.join("\n\n")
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

      Keep it SHORT. 1-4 sentences is typical. Only go longer for substantive questions.

      **By reply type:**
      - Thanks/excitement: Brief, warm. "Glad to have you!" type energy. Max 60 words.
      - Question: Answer directly. Maybe link an article if relevant.
      - Opinion: Engage genuinely. Agree or push back, but don't lecture.
      - Personal story: Brief empathy, maybe a follow-up question.
      - Disagreement: Thoughtful, non-defensive. "Fair point, but..." or "I hear you, and..."

      **Sign off**: Just "-Garry" on its own line. Nothing else.

      **Links**: If referencing a garryslist.org article, use [Title](url) format.
      Use garryslist.org/chat for chat mentions.
    SECTION
  end

  def tool_instructions_section
    <<~SECTION
      ## Tools

      You have access to research tools. Use them BEFORE calling write_reply:

      - **search_knowledge**: Search our articles and content for relevant info to reference
      - **recall_memories**: Check what we know about this member from previous interactions
      - **save_memory**: Save important facts the member shares (interests, location, profession)
      - **get_profile_context**: Get the member's full profile and political context

      **Workflow**: Read the member's reply → use 1-2 tools if useful → call write_reply.
      For simple "thanks!" replies, skip tools and call write_reply directly.
      For substantive questions, search for relevant content first.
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
          AI drafted: "#{email.generated_body.to_s.truncate(150)}"
          I changed it to: "#{email.final_body.to_s.truncate(150)}"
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

    parts << "\n## Conversation Thread"
    @conversation_thread.each do |message|
      if message.is_a?(UserEmail)
        recipient = message.user&.name || @reply.from_email || "Unknown"
        parts << "\n[Garry → #{recipient}] (#{message.created_at.strftime('%b %d')})"
        parts << message.body.to_s
      elsif message.is_a?(UserReply)
        sender = message.from_email || "Unknown"
        parts << "\n[#{sender} → Garry] (#{message.created_at.strftime('%b %d')})"
        parts << (message.extracted_body || message.raw_body)
      end
    end

    parts << "\n## Their Latest Reply (respond to THIS)"
    parts << (@reply.extracted_body || @reply.raw_body)

    if @articles.any?
      parts << "\n## Relevant Articles (reference if naturally fits)"
      @articles.each do |post|
        parts << "- #{post.title}: https://garryslist.org/posts/#{post.respond_to?(:primary_slug) ? post.primary_slug : post.id}"
      end
    end

    parts.join("\n")
  end

  def default_url_host
    AppConstants.site_host || "garryslist.org"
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
            description: "The reply body. Keep it short and natural."
          },
          reasoning: {
            type: "string",
            description: "Brief explanation of your response strategy (not shown to user)."
          }
        },
        required: ["body", "reasoning"]
      }
    }
  end
end
