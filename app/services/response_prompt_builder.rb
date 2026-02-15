# Builds the system + user prompt for response email generation.
# Standalone builder. Uses GarryVoiceConcern for voice rules.
class ResponsePromptBuilder
  include GarryVoiceConcern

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
      voice_dna,
      email_voice_section
    ].join("\n\n")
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

  def build_user_message
    parts = []

    parts << "## Member"
    parts << "Name: #{@user.name || 'Unknown'}"
    if @screening&.admin_summary.present?
      parts << "About them: #{@screening.admin_summary}"
    end

    parts << "\n## Conversation Thread"
    @conversation_thread.each do |message|
      if message.is_a?(UserEmail)
        parts << "\n[Garry → #{@user.name || @user.email_address}] (#{message.created_at.strftime('%b %d')})"
        parts << message.body.to_s
      elsif message.is_a?(UserReply)
        parts << "\n[#{@user.name || @user.email_address} → Garry] (#{message.created_at.strftime('%b %d')})"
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
