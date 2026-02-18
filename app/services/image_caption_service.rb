# Generates a contextual caption for a post image using Claude Sonnet.
#
# Connects the image to the article's argument with a 1-2 sentence caption.
#
# Flow:
#   post context + image metadata → Claude Sonnet → caption string
#
class ImageCaptionService
  include VerboseLogging

  class CaptionGenerationError < StandardError; end

  MAX_BODY_CHARS = 4000

  def initialize(post, media, section_text: nil)
    @post = post
    @media = media
    @section_text = section_text
  end

  # Returns a caption string (1-2 sentences).
  # Raises CaptionGenerationError on failure.
  def generate
    log "[ImageCaptionService].generate - post #{@post.id}, media #{@media.id}"

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET)
    response = adapter.chat(
      system: system_prompt,
      messages: [{ role: :user, content: user_message }]
    )

    caption = response[:content].to_s.strip
    raise CaptionGenerationError, "Empty caption from model" if caption.blank?

    # Strip any surrounding quotes the model may add
    caption = caption.gsub(/\A["']+|["']+\z/, "").strip

    log "[ImageCaptionService].generate - caption: #{caption.truncate(100)}"
    caption
  end

  private

  def system_prompt
    <<~SYS
      You write image captions for a civic journalism platform about Bay Area and California politics.

      Given an article and image context, write a 1-2 sentence caption that:
      - Connects the image to the article's ARGUMENT or key claim
      - Is specific and concrete — references the actual subject matter
      - Reads like a newspaper photo caption (informative, not decorative)
      - Does NOT start with "An image of..." or describe what is literally shown
      - Does NOT use generic phrases like "This powerful image illustrates..."

      Return ONLY the caption text, no quotes, no labels, no explanation.
    SYS
  end

  def user_message
    parts = []

    parts << "ARTICLE TITLE: #{@post.title}" if @post.title.present?
    parts << "SUBTITLE: #{@post.subtitle}" if @post.subtitle.present?
    parts << "TLDR: #{@post.tldr}" if @post.tldr.present?

    body = @post.body.presence || @post.content&.to_plain_text
    if body.present?
      parts << "ARTICLE BODY:\n#{body.truncate(MAX_BODY_CHARS)}"
    end

    if @section_text.present?
      parts << "SECTION BEING ILLUSTRATED:\n#{@section_text.truncate(2000)}"
    end

    concept = @media.metadata&.dig("concept")
    parts << "IMAGE CONCEPT: #{concept}" if concept.present?

    if @media.visual_description.present?
      parts << "IMAGE VISUAL DESCRIPTION: #{@media.visual_description.truncate(500)}"
    end

    if @media.extracted_text.present?
      parts << "TEXT IN IMAGE: #{@media.extracted_text.truncate(500)}"
    end

    parts.join("\n\n")
  end
end
