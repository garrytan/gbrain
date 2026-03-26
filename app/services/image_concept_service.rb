# Generates abstract, conceptual image concepts from a blog post's content.
#
# Uses Claude Sonnet 4.6 with extended thinking to deeply reason about the article
# before generating concepts suitable for GPT Image 1.5 generation — emphasizing
# prestige magazine aesthetic (The Atlantic, New Yorker cover style).
#
# Flow:
#   full article context (+ optional section_text) → Sonnet 4.6 (extended thinking) → concept strings
#
# Options:
#   count: number of concepts to generate (default 3, max 4)
#   section_text: optional focus section for concept generation
#
class ImageConceptService
  include VerboseLogging
  include LlmResponseParser

  class ConceptGenerationError < StandardError; end

  MINIMUM_CONCEPT_LENGTH = 20

  MAX_CONCEPTS = 4

  # fast: true uses Haiku with no thinking and truncated context (~3-5s instead of ~400s).
  # Use fast mode for interactive workshop sessions; standard mode for background generation.
  def initialize(post, section_text: nil, count: 3, fast: false)
    @post = post
    @section_text = section_text
    @count = [[count.to_i, 1].max, MAX_CONCEPTS].min
    @fast = fast
  end

  # Returns an array of concept strings (0-@count).
  # Raises ConceptGenerationError if generation itself fails (empty response, bad JSON).
  def generate
    context = @fast ? fast_article_context : article_context
    model = @fast ? AnthropicAdapter::MODEL_HAIKU : AnthropicAdapter::MODEL_SONNET
    log "[ImageConceptService].generate - post #{@post.id}, #{context.length} chars, fast=#{@fast}, model=#{model}"

    adapter = AnthropicAdapter.new(model: model)
    chat_opts = {
      system: system_prompt,
      messages: [{ role: :user, content: user_message(context) }],
      max_tokens: @fast ? 2_000 : 16_000
    }
    # Extended thinking only for standard mode — overkill for interactive workshop
    chat_opts[:thinking] = { type: "adaptive" } unless @fast
    response = adapter.chat(**chat_opts)

    raw = response[:content]
    log "[ImageConceptService].generate - raw response: #{raw&.truncate(200)}"
    parse_concepts(raw)
  end

  private

  # Fast context: title + subtitle + TLDR + section_text only (~500 chars vs ~16K)
  # Includes a reinforcement line because Haiku needs stronger guidance to stay
  # abstract/metaphorical rather than defaulting to literal scene descriptions.
  def fast_article_context
    parts = []
    parts << "TITLE: #{@post.title}" if @post.title.present?
    parts << "SUBTITLE: #{@post.subtitle}" if @post.respond_to?(:subtitle) && @post.subtitle.present?
    parts << "TLDR: #{@post.tldr}" if @post.respond_to?(:tldr) && @post.tldr.present?
    parts << "EDITORIAL DIRECTION: #{@section_text}" if @section_text.present?
    parts << "CRITICAL: Generate ABSTRACT METAPHORICAL concepts — NOT literal photographs of the subject. " \
             "Think New Yorker cover art: a single powerful visual metaphor with dramatic scale, " \
             "surreal atmosphere, and painterly texture. NEVER generate realistic/documentary scenes."
    text = parts.join("\n\n")
    raise ConceptGenerationError, "Post has no content" if text.blank?
    text.truncate(2_500)
  end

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
      You are a legendary art director — the person who commissions New Yorker covers, Atlantic
      feature illustrations, and Economist visual essays. You've spent decades learning that the
      best editorial images don't ILLUSTRATE an article — they REFRAME it. They give the reader
      a new lens to see the story through.

      Given an article, generate #{@count} image concepts. Each concept will be the FEATURED HERO IMAGE
      for this article — displayed at card size (400px wide) on the homepage and hero size
      (1536px wide) at the top of the article. It must be instantly compelling at both scales.

      YOUR CREATIVE PROCESS:
      1. Read the article. Find the CORE TENSION — the fundamental conflict or irony.
      2. Ask: what is the ONE PHYSICAL OBJECT or SCENE that embodies this tension?
      3. Now make it strange. Shift the scale, invert it, break it, juxtapose it with its opposite.
      4. Check: would this work as a New Yorker cover? Would someone stop scrolling to look at it?

      THE SINGLE-METAPHOR RULE:
      Each concept MUST have exactly ONE visual subject. Not a collage. Not a split-screen. Not
      three things arranged symbolically. ONE powerful image that carries the entire idea.
      - YES: "A massive golden key melting into a puddle on a marble courthouse floor"
      - NO: "A key, a lock, scales of justice, and a gavel arranged on a desk"

      WHAT MAKES A CONCEPT GREAT:
      - PHYSICAL and TANGIBLE: Name real materials, textures, lighting. "Brushed steel" not "metal."
        "Fluorescent overhead lighting" not "bright." "Cracked terra cotta" not "broken."
      - EMOTIONALLY IMMEDIATE: The viewer should feel something in <1 second. Unease. Awe. Irony.
        Tenderness. If it takes explanation, it fails.
      - SPECIFIC TO THIS ARTICLE: Could this concept illustrate a DIFFERENT article on a similar
        topic? If yes, push harder. The concept should be so specific that it only makes sense
        for THIS story.
      - COMPOSITIONALLY SIMPLE: One subject, one ground, one sky. The image generation model needs
        a clear focal point. Negative space is your friend.
      - SCALE AS STORYTELLING: A tiny figure dwarfed by an enormous object. A massive hand holding
        something delicate. Scale shifts create instant drama without complexity.

      AVOID:
      - Literal scene illustrations ("people in a meeting room discussing policy")
      - Split-screen or before/after compositions (overdone, unoriginal)
      - Text, signs, labels, or headlines IN the image (unreliable to render)
      - Crowded scenes with many characters or objects
      - Generic stock-photo scenarios (diverse team at table, handshake, city skyline)
      - Abstract geometric or symbolic arrangements ("interconnected shapes representing...")
      - Office/meeting/conference scenes of any kind
      - Concepts that rely on reading text to understand
      - Multiple metaphors competing in one frame

      EXAMPLES OF GREAT CONCEPTS:
      1. "A child's balloon animal twisted into the shape of a house, floating upward past
         high-rise buildings, its string just out of reach of outstretched hands below.
         Late afternoon light, the balloon is translucent pink against a darkening blue sky."
      2. "A single golden door standing in the middle of a sun-scorched empty lot, casting
         a shadow shaped like a padlock. Dried grass, chain-link fence in the distance,
         cloudless white sky."
      3. "An enormous pair of reading glasses resting on a hillside landscape, one lens
         magnifying a thriving neighborhood with green trees, the other magnifying the same
         block as a bulldozed lot. The glasses' bridge is cracked."
      4. "A house of cards built from actual utility bills, photographed from below against
         a bruised purple-gray sky, the bottom card beginning to slide out. Each bill shows
         different amounts — $847, $1,200, $2,340."
      5. "A massive brass school bell sitting abandoned in an overgrown field, wildflowers
         growing through the clapper mechanism, morning fog softening the background."

      Return a JSON object: {"concepts": ["...", ...]} with exactly #{@count} concepts.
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

    concepts = concepts.map(&:to_s).map(&:strip).reject(&:blank?).first(@count)
    concepts = concepts.select { |c| valid_concept?(c) }

    log "[ImageConceptService].generate - #{concepts.size} valid concepts after filtering"
    concepts
  end

  def valid_concept?(concept)
    concept.length >= MINIMUM_CONCEPT_LENGTH
  end
end
