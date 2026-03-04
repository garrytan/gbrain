# Generates an image via GPT Image 1 and attaches it to an existing ContentMedia record.
#
# The ContentMedia record is created by the controller before this service is called,
# so the client can poll media_status for progress. This service handles the API call,
# image download/decode, and file attachment.
#
# Flow:
#   ContentMedia (status: downloading)
#     → GPT Image 1 API call (1536x1024, high quality)
#     → Download image from URL (or decode base64)
#     → Attach to ContentMedia via ActiveStorage
#     → Mark complete
#
# Content policy errors:
#   Image models may reject prompts touching politics, real people, etc.
#   These raise ContentPolicyError so the job can mark them distinctly,
#   letting the UI offer "try another concept" rather than a generic error.
#
class ImageGenerationService
  include OpenaiClientHelper
  include VerboseLogging

  class ContentPolicyError < StandardError; end

  STYLE_PROMPT = <<~STYLE.freeze
    This visual style can be described as Atmospheric Surrealism with a strong influence of Digital Impressionism.
    Here is a breakdown of the specific stylistic elements and the feelings they evoke:
    1. Technique and Texture
    Simulated Traditional Media: Although likely digital, the image mimics the texture of dry media like pastels, chalk, or gouache on rough paper. There is a visible "grain" to the image, avoiding the sleek smoothness of typical digital art.
    Painterly Strokes: The ocean waves are not photorealistic; they are rendered with thick, visible, and rhythmic brushstrokes that suggest movement and churn without defining every droplet.
    Sketch-like Elements: The city in the clouds is drawn with fine, luminous lines, resembling an architectural blueprint or a ghostly sketch. This contrasts sharply with the heavier, more opaque painting style of the sea and sky.
    2. Color and Lighting
    Complementary Palette: The image relies on a classic, high-contrast scheme of deep indigos and slate blues (cool tones) against glowing golds, creams, and ambers (warm tones). This creates a vibration between the "cold" reality of the sea and the "warm" vision in the clouds.
    Luminosity: The style focuses heavily on internal light. The gold section doesn't just look yellow; it looks like it is emitting light (bioluminescence or magic), acting as the sole light source in a dim, twilight environment.
    Chiaroscuro: There is a dramatic use of light and shadow. The boat and the figure are silhouetted against the light, emphasizing their smallness.
    3. Atmosphere and Emotion
    Ethereal and Dreamlike: The way the "smoke" transitions into solid architectural lines creates a sense of a lucid dream or a fleeting vision. It blurs the line between what is physical (the water) and what is imaginary (the city).
    Isolation and Awe: The vastness of the dark ocean compared to the small boat evokes feelings of solitude. However, the glowing vision adds a layer of wonder or longing rather than just fear.
    Melancholic Hope: The cool blues feel somber, while the rising gold feels hopeful, creating a complex emotional mix of sadness and aspiration.
  STYLE

  def initialize(media:, concept:)
    @media = media
    @concept = concept
  end

  # Generates an image and attaches it to @media.
  # Raises ContentPolicyError for content policy violations.
  # Raises StandardError for other failures.
  def generate!
    log "[ImageGenerationService].generate! - media #{@media.id}"

    image_data = call_image_api
    attach_image(image_data)

    @media.update!(processing_status: :complete)
    log "[ImageGenerationService].generate! - complete"
  end

  private

  def call_image_api
    @prompt = build_prompt
    @api_parameters = {
      model: "gpt-image-1.5",
      prompt: @prompt,
      size: "1536x1024",
      quality: "high",
      moderation: "low",
      n: 1
    }
    log "[ImageGenerationService].call_image_api - calling gpt-image-1.5"

    response = with_openai_retry("gpt_image_1") do
      openai_client.images.generate(parameters: @api_parameters)
    end

    # Store prompt + response metadata on the content source
    store_api_call(response)

    # Check for content policy error in response
    if response.dig("error", "code") == "content_policy_violation"
      raise ContentPolicyError, response.dig("error", "message") || "Content policy violation"
    end

    # gpt-image-1.5 may return base64 or URL depending on response
    b64 = response.dig("data", 0, "b64_json")
    if b64.present?
      log "[ImageGenerationService].call_image_api - got base64 response"
      return Base64.decode64(b64)
    end

    url = response.dig("data", 0, "url")
    if url.present?
      log "[ImageGenerationService].call_image_api - got URL, downloading"
      return download_from_url(url)
    end

    raise "gpt-image-1.5 returned no image data (no b64_json or url)"
  rescue Faraday::BadRequestError => e
    body = begin
      JSON.parse(e.response&.dig(:body).to_s)
    rescue JSON::ParserError
      {}
    end
    store_api_call(body) if body.present?
    if body.dig("error", "code") == "content_policy_violation"
      raise ContentPolicyError, body.dig("error", "message") || "Content policy violation"
    end
    raise
  end

  def build_prompt
    <<~PROMPT
      GENERATE A 16:9 IMAGE, AVOID TEXT UNLESS CONCEPT <concept>...</concept> BELOW DESCRIBES IT

      #{STYLE_PROMPT}

      GENERATE A NEW IMAGE (16:9 ASPECT RATIO) THAT HAS THE CONTENT AS FOLLOWS THAT CONFORMS TO THE STYLE ABOVE:
      <concept>#{@concept}</concept>
    PROMPT
  end

  # Store prompt and API response metadata on the ContentSource for debugging/auditing.
  # Strips image data (b64_json) to keep metadata manageable.
  def store_api_call(response)
    source = @media.content_source
    return unless source

    # Strip b64 image data from response — keep only metadata
    response_meta = deep_dup_without_b64(response)

    source.update_columns(
      metadata: source.metadata.to_h.merge(
        "prompt" => @prompt,
        "api_parameters" => @api_parameters.except(:prompt).stringify_keys,
        "api_response" => response_meta,
        "generated_at" => Time.current.iso8601
      )
    )
  rescue => e
    log "[ImageGenerationService].store_api_call - failed (non-fatal): #{e.message}"
  end

  def deep_dup_without_b64(obj)
    case obj
    when Hash
      obj.each_with_object({}) do |(k, v), h|
        next if k == "b64_json"
        h[k] = deep_dup_without_b64(v)
      end
    when Array
      obj.map { |v| deep_dup_without_b64(v) }
    else
      obj
    end
  end

  def download_from_url(image_url)
    response = Faraday.get(image_url)
    raise "Image download failed: HTTP #{response.status}" unless response.success?

    image_data = response.body
    raise "Image download returned empty data" if image_data.blank? || image_data.bytesize == 0

    image_data
  end

  def attach_image(image_data)
    log "[ImageGenerationService].attach_image - #{image_data.bytesize} bytes"

    content_hash = Digest::SHA256.hexdigest(image_data)

    @media.file.attach(
      io: StringIO.new(image_data),
      filename: "ai-generated-#{@media.id}-#{SecureRandom.hex(4)}.png",
      content_type: "image/png"
    )

    @media.update!(
      content_hash: content_hash,
      processing_status: :downloaded,
      metadata: @media.metadata.to_h.merge(
        "width" => 1536,
        "height" => 1024
      )
    )

    log "[ImageGenerationService].attach_image - attached"
  end
end
