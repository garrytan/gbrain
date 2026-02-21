# Extracts follow-up prompts from completed chat conversations or email replies.
#
# Processing Pipeline:
#
#   source (ChatConversation | UserReply)
#       │
#       ├─ ChatConversation: extract messages → build conversation text
#       └─ UserReply: use extracted_body or raw_body
#       │
#       ▼
#   Idempotency check (skip if follow-ups exist for source)
#       │
#       ▼
#   Haiku LLM → JSON array of follow-ups
#       │
#       ▼
#   Create FollowUp records (1-3, 30-day expiry)
#
class FollowUpExtractionService
  include VerboseLogging
  include LlmResponseParser

  SYSTEM_PROMPT = <<~SYSTEM.freeze
    You are analyzing a conversation to generate follow-up questions for re-engagement.
    These questions will be shown to the user in their next chat session or digest email
    to continue the conversation naturally.

    Return a JSON array of follow-up objects (1-3 max), each with:
    - "prompt": A natural question to ask the user next time (one sentence)
    - "context": Brief note about what prompted this follow-up (one sentence)
    - "topic_category": one of issue, politician, commitment, relationship, personal, civic, product
    - "priority": 0 (low), 1 (medium), 2 (high — use for commitments/action items)

    Guidelines:
    - Focus on things the user said they would DO (commitments, action items) — these are highest priority
    - Ask about outcomes: "Did you end up contacting...?", "How did the meeting go?"
    - Ask about evolving opinions: "Have your thoughts changed on...?"
    - Don't ask about things that are purely informational/factual
    - Don't generate follow-ups for greetings, small talk, or system interactions
    - If the conversation is too short or has no follow-up-worthy content, return an empty array []
    - Make questions feel natural, not like a survey
  SYSTEM

  def initialize(source:)
    @source = source
    validate_source!
  end

  def extract!
    return [] unless eligible?
    return [] if already_extracted?

    log "[FollowUpExtractionService:#{source_id}].extract! - starting for #{@source.class.name}"

    extracted = call_llm
    log "[FollowUpExtractionService:#{source_id}].extract! - LLM returned #{extracted.size} follow-ups"

    follow_ups = create_follow_ups(extracted)
    log "[FollowUpExtractionService:#{source_id}].extract! - created #{follow_ups.size} follow-ups"
    follow_ups
  end

  private

  def validate_source!
    unless @source.is_a?(ChatConversation) || @source.is_a?(UserReply)
      raise ArgumentError, "source must be a ChatConversation or UserReply, got #{@source.class.name}"
    end
  end

  def eligible?
    case @source
    when ChatConversation
      @source.message_count.to_i >= 3
    when UserReply
      true
    end
  end

  def already_extracted?
    case @source
    when ChatConversation
      FollowUp.where(chat_conversation: @source).exists?
    when UserReply
      FollowUp.where(user_reply: @source).exists?
    end
  end

  def user
    case @source
    when ChatConversation
      @source.user
    when UserReply
      @source.user
    end
  end

  def source_id
    "#{@source.class.name}:#{@source.id}"
  end

  def call_llm
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: build_conversation_text }]
    )

    text = strip_markdown_code_block(response[:content] || "")
    match = text.match(/\[.*\]/m)
    unless match
      log "[FollowUpExtractionService:#{source_id}].call_llm - no JSON array found"
      return []
    end

    JSON.parse(match[0])
  rescue JSON::ParserError => e
    log "[FollowUpExtractionService:#{source_id}].call_llm - JSON parse error: #{e.message}"
    []
  end

  def build_conversation_text
    case @source
    when ChatConversation
      messages = @source.chat_messages.order(created_at: :asc).limit(30)
      lines = messages.map { |m| "#{m.role}: #{m.content}" }
      "Chat conversation:\n\n#{lines.join("\n\n")}"
    when UserReply
      body = @source.extracted_body.presence || @source.raw_body
      "Email reply from user:\n\nSubject: #{@source.subject}\n\n#{body}"
    end
  end

  def create_follow_ups(extracted)
    return [] if user.nil?

    extracted.first(3).filter_map do |data|
      prompt = data["prompt"]
      next if prompt.blank?

      topic = data["topic_category"]
      topic = "personal" unless topic.nil? || FollowUp::TOPIC_CATEGORIES.include?(topic)

      priority = (data["priority"] || 0).to_i.clamp(0, 2)

      attrs = {
        user: user,
        prompt: prompt,
        context: data["context"],
        topic_category: topic,
        priority: priority,
        expires_at: 30.days.from_now
      }

      case @source
      when ChatConversation
        attrs[:chat_conversation] = @source
      when UserReply
        attrs[:user_reply] = @source
      end

      FollowUp.create!(attrs)
    rescue ActiveRecord::RecordInvalid => e
      log "[FollowUpExtractionService:#{source_id}].create - invalid: #{e.message}"
      nil
    end
  end
end
