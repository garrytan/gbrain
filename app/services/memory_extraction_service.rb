# Extracts structured memory facts from text using Haiku LLM.
#
# Returns an array of memory hashes, each with:
#   - "content": the fact (one sentence)
#   - "category": one of issue, politician, group, personal, behavior, voting, civic, influence, product
#   - "confidence": 40-90
#
# Callers are responsible for creating UserMemory records from the returned hashes.
#
#   ┌──────────────┐     ┌──────────────────────┐     ┌──────────────┐
#   │ Caller        │────▶│ MemoryExtractionService│────▶│ Haiku LLM    │
#   │ (Job/Service) │     │ .extract(text:, ...)  │     │ JSON array   │
#   └──────┬───────┘     └──────────┬───────────┘     └──────────────┘
#          │                        │
#          │   array of hashes      │
#          │◀───────────────────────┘
#          │
#          ▼
#   Create UserMemory records (caller's responsibility)
#
class MemoryExtractionService
  include LlmResponseParser

  # @param text [String] the content to extract memories from
  # @param context [String] describes the source, e.g. "Comment on: Housing Crisis Article"
  # @param sender_name [String] name of the person who wrote the text
  # @return [Array<Hash>] extracted memory hashes
  def self.extract(text:, context:, sender_name: nil)
    new(text:, context:, sender_name:).extract
  end

  def initialize(text:, context:, sender_name: nil)
    @text = text
    @context = context
    @sender_name = sender_name
  end

  def extract
    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)

    response = adapter.chat(
      system: build_system_prompt,
      messages: [
        { role: "user", content: build_user_message }
      ]
    )

    parse_response(response)
  rescue JSON::ParserError, StandardError => e
    Rails.logger.warn("[MemoryExtractionService] Extraction failed: #{e.message}")
    []
  end

  private

  def build_system_prompt
    <<~SYSTEM
      Extract facts, preferences, opinions, or personal context from this #{@context}.
      Return a JSON array of memory objects, each with:
      - "content": the fact or preference (one sentence)
      - "category": one of issue, politician, group, personal, behavior, voting, civic, influence, product
      - "confidence": 40-90 (how confident you are this is a real preference)

      Only extract clear, specific facts. Skip generic pleasantries.
      However, DO extract hostile, abusive, dismissive, or threatening behavior using category "behavior".
      Examples: profanity directed at the sender, refusal to engage, threats, insults.
      These behavioral signals are important for applicant screening.
      If there's nothing substantial to extract, return an empty array [].
    SYSTEM
  end

  def build_user_message
    name = @sender_name.presence || "User"
    "#{@context} from #{name}:\n\n#{@text}"
  end

  def parse_response(response)
    text = strip_markdown_code_block(response[:content] || "")
    match = text.match(/\[.*\]/m)
    return [] unless match

    JSON.parse(match[0])
  end
end
