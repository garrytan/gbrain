# Generates 3 high-concept abstract art descriptions from a blog post's content.
#
# Uses gpt-5.2 (thinking model) with JSON mode to produce concepts suitable for
# prestige publication illustrations (The New Yorker, The Atlantic style).
#
# Flow:
#   post text → gpt-5.2 (JSON mode) → ["concept1", "concept2", "concept3"]
#
class ImageConceptService
  include OpenaiClientHelper
  include VerboseLogging

  class ConceptGenerationError < StandardError; end

  def initialize(post)
    @post = post
  end

  # Returns an array of 3 concept strings.
  # Raises ConceptGenerationError if generation fails or returns fewer than 2 concepts.
  def generate
    text = @post.body.presence || @post.content&.to_plain_text
    raise ConceptGenerationError, "Post has no content" if text.blank?

    truncated = text.truncate(12_000)
    log "[ImageConceptService].generate - post #{@post.id}, #{truncated.length} chars"

    response = with_openai_retry("generate_concepts") do
      openai_client.chat(parameters: {
        model: "gpt-5.2",
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: system_prompt },
          { role: "user", content: truncated }
        ]
      })
    end

    raw = response.dig("choices", 0, "message", "content")
    log "[ImageConceptService].generate - raw response: #{raw&.truncate(200)}"
    parse_concepts(raw)
  end

  private

  def system_prompt
    <<~SYS
      You are an art director at a prestige publication like The New Yorker or The Atlantic.

      Given an article, generate 3 high-concept visual ideas for an accompanying illustration.

      CRITICAL RULES:
      - Each concept must be SPECIFIC to this article's subject matter, people, places, or themes
      - Never produce generic metaphors (bridges over chasms, hands sculpting, concentric circles)
      - Think about what a brilliant illustrator would draw after reading THIS specific article
      - Include concrete visual elements tied to the article (specific locations, objects, scenarios)
      - The concepts should be surprising, vivid, and slightly surreal — not literal or obvious
      - Each concept should take a different visual angle on the article's themes

      Return exactly 3 concepts as a JSON object: {"concepts": ["...", "...", "..."]}
      Each concept should be 1-3 sentences describing only the visual idea, not the style.
    SYS
  end

  def parse_concepts(raw)
    raise ConceptGenerationError, "Empty response from model" if raw.blank?

    parsed = begin
      JSON.parse(raw)
    rescue JSON::ParserError => e
      raise ConceptGenerationError, "Invalid JSON from model: #{e.message}"
    end

    concepts = parsed["concepts"]
    unless concepts.is_a?(Array)
      raise ConceptGenerationError, "Expected 'concepts' array, got: #{parsed.keys.join(', ')}"
    end

    concepts = concepts.map(&:to_s).map(&:strip).reject(&:blank?).first(3)
    if concepts.size < 2
      raise ConceptGenerationError, "Expected at least 2 concepts, got #{concepts.size}"
    end

    log "[ImageConceptService].generate - #{concepts.size} concepts generated"
    concepts
  end
end
