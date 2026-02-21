# Generates 2-3 abstract, conceptual image concepts from a blog post's content.
#
# Uses Claude Sonnet 4.6 with extended thinking to deeply reason about the article
# before generating concepts suitable for GPT Image 1.5 generation — emphasizing
# prestige magazine aesthetic (The Atlantic, New Yorker cover style).
#
# Flow:
#   full article context (+ optional section_text) → Sonnet 4.6 (extended thinking) → ["concept1", "concept2", "concept3"]
#
class ImageConceptService
  include VerboseLogging
  include LlmResponseParser

  class ConceptGenerationError < StandardError; end

  MINIMUM_CONCEPT_LENGTH = 20

  def initialize(post, section_text: nil)
    @post = post
    @section_text = section_text
  end

  # Returns an array of concept strings (0-3).
  # Raises ConceptGenerationError if generation itself fails (empty response, bad JSON).
  def generate
    context = article_context
    log "[ImageConceptService].generate - post #{@post.id}, #{context.length} chars"

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: user_message(context) }],
      thinking: { type: "enabled", budget_tokens: 10_000 },
      max_tokens: 16_000
    )

    raw = response[:content]
    log "[ImageConceptService].generate - raw response: #{raw&.truncate(200)}"
    parse_concepts(raw)
  end

  private

  def article_context
    parts = []
    parts << "TITLE: #{@post.title}" if @post.title.present?
    parts << "SUBTITLE: #{@post.subtitle}" if @post.respond_to?(:subtitle) && @post.subtitle.present?
    parts << "TLDR: #{@post.tldr}" if @post.respond_to?(:tldr) && @post.tldr.present?
    parts << "BYLINE: #{@post.byline_text}" if @post.respond_to?(:byline_text) && @post.byline_text.present?
    body = @post.body.presence || @post.content&.to_plain_text
    parts << "ARTICLE:\n#{body}" if body.present?
    text = parts.join("\n\n")
    raise ConceptGenerationError, "Post has no content" if text.blank?
    text.truncate(16_000)
  end

  def system_prompt
    <<~SYS
      You are an art director for a prestige magazine — think The Atlantic, The New Yorker,
      The Economist. You create image concepts that are ABSTRACT, CONCEPTUAL, and CLEVER.

      Given an article, generate 3 image concepts. Each is a VISUAL CONCEPT BRIEF for an
      illustrator — describing a single powerful image that captures the article's core tension
      or insight.

      AESTHETIC PRINCIPLES:
      - CONCEPTUAL over literal: Don't illustrate the story. Illustrate the IDEA.
      - SINGLE strong metaphor per concept: One image, one idea. Not a Rube Goldberg machine
        of symbolism crammed into one frame.
      - ABSTRACT enough to intrigue, CONCRETE enough to render: "A giant key dissolving into
        sand" is good. "The concept of access eroding" is too abstract. "A man holding a key
        next to a sandcastle" is too literal.
      - CLEVER visual puns and juxtapositions: Scale shifts, impossible objects, visual
        double-meanings, things that make the viewer think then smile.
      - CLEAN compositions: One subject, one background, one mood. Negative space is powerful.
        Less is more.
      - EMOTIONAL RESONANCE through simplicity: A single cracked foundation says more than a
        whole ruined city.

      AVOID:
      - Rube Goldberg compositions (too many symbolic elements fighting for attention)
      - Literal scene illustrations ("people in a meeting room discussing policy")
      - Split-screen or before/after compositions (overdone, unoriginal)
      - Text-heavy concepts (signs, labels, headlines IN the image)
      - Crowded scenes with many characters or objects
      - Generic stock-photo scenarios

      EXAMPLES OF GOOD CONCEPTS:
      1. "An enormous pair of reading glasses resting on a landscape, one lens showing a thriving
         neighborhood, the other showing the same block as an empty lot — the glasses themselves
         are cracked down the bridge."
      2. "A single golden door standing alone in an open field, casting a shadow shaped like a
         padlock. Tall grass, overcast sky, no other structures."
      3. "A house of cards built from utility bills, photographed from below against a darkening
         sky, the bottom card just beginning to slide."
      4. "An hourglass where the top half contains a detailed miniature city and the bottom half
         is filling with plain sand."
      5. "A child's balloon animal twisted into the shape of a house, floating upward past
         high-rise buildings, its string just out of reach of outstretched hands below."

      Return a JSON object: {"concepts": ["...", "...", "..."]}
    SYS
  end

  def user_message(context)
    if @section_text.present?
      <<~MSG
        FULL ARTICLE (for context):
        #{context}

        SECTION TO ILLUSTRATE (generate concepts focused on this section):
        #{@section_text.truncate(3000)}
      MSG
    else
      context
    end
  end

  def parse_concepts(raw)
    raise ConceptGenerationError, "Empty response from model" if raw.blank?

    parsed = begin
      JSON.parse(strip_markdown_code_block(raw))
    rescue JSON::ParserError => e
      raise ConceptGenerationError, "Invalid JSON from model: #{e.message}"
    end

    concepts = parsed["concepts"]
    unless concepts.is_a?(Array)
      raise ConceptGenerationError, "Expected 'concepts' array, got: #{parsed.keys.join(', ')}"
    end

    concepts = concepts.map(&:to_s).map(&:strip).reject(&:blank?).first(3)
    concepts = concepts.select { |c| valid_concept?(c) }

    log "[ImageConceptService].generate - #{concepts.size} valid concepts after filtering"
    concepts
  end

  def valid_concept?(concept)
    concept.length >= MINIMUM_CONCEPT_LENGTH
  end
end
