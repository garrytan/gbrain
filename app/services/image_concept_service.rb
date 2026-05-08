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
  #
  # style: per-newsroom visual idiom that shapes the concept aesthetic (see
  # app/services/image_styles/). Defaults to GL's surrealism for callers that
  # haven't been updated yet.
  def initialize(post, section_text: nil, count: 3, fast: false, style: Outlets::GarrysList::ImageStyle)
    @post = post
    @section_text = section_text
    @count = [[count.to_i, 1].max, MAX_CONCEPTS].min
    @fast = fast
    @style = style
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
    parts << @style.fast_critical_line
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
    @style.concept_system_prompt(count: @count)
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
