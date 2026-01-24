# Unified media processor for all content sources
# Handles tweet media (from X API or archive), article og:images, and OCR
#
# Usage:
#   ContentMediaProcessor.process(source, context: { x_api_media: media_data, tweet_data: tweet })
#   ContentMediaProcessor.process(article_source)  # Downloads og:image automatically
#
class ContentMediaProcessor
  attr_reader :source, :context, :verbose

  def initialize(content_source, context: {}, verbose: false)
    @source = content_source
    @context = context
    @verbose = verbose
  end

  def self.process(content_source, context: {}, verbose: false)
    new(content_source, context: context, verbose: verbose).process
  end

  def process
    case source.source_type.to_sym
    when :tweet
      process_tweet_media
    when :news, :substack, :blog_post
      process_article_media
    end

    # Run OCR on any new images
    run_ocr_on_new_images

    source.content_media.count
  end

  private

  # ─────────────────────────────────────────────────────────
  # Tweet Media (from X API includes)
  # ─────────────────────────────────────────────────────────

  def process_tweet_media
    media_includes = context[:x_api_media] || []
    tweet_data = context[:tweet_data]
    return if media_includes.empty? || tweet_data.nil?

    media_keys = tweet_data.dig("attachments", "media_keys") || []
    return if media_keys.empty?

    media_keys.each_with_index do |media_key, position|
      media_data = media_includes.find { |m| m["media_key"] == media_key }
      next unless media_data

      url = extract_media_url(media_data)
      next unless url
      next if source.content_media.exists?(original_url: url)

      download_and_attach_media(
        url: url,
        position: position,
        media_type: media_data["type"],
        metadata: {
          "media_key" => media_data["media_key"],
          "width" => media_data["width"],
          "height" => media_data["height"],
          "alt_text" => media_data["alt_text"],
          "source" => "x_api_sync"
        }
      )
    end
  end

  def extract_media_url(media_data)
    case media_data["type"]
    when "photo"
      media_data["url"]
    when "video", "animated_gif"
      variants = media_data.dig("variants") || []
      best = variants
        .select { |v| v["content_type"]&.start_with?("video/") }
        .max_by { |v| v["bit_rate"].to_i }
      best&.dig("url")
    end
  end

  # ─────────────────────────────────────────────────────────
  # Article Media (og:image)
  # ─────────────────────────────────────────────────────────

  def process_article_media
    return if source.content_media.any? # Already has media

    image_url = extract_og_image_url
    return unless image_url

    download_and_attach_media(
      url: image_url,
      position: 0,
      media_type: "photo",
      metadata: {
        "og_image" => true,
        "source" => source.metadata&.dig("crawled_via") || "firecrawl"
      }
    )
  end

  def extract_og_image_url
    meta = source.metadata || {}
    url = meta["ogImage"] || meta["og:image"] || meta["image"] ||
          meta["twitter:image"] || meta.dig("sailthru.image.full")

    return nil unless url.present?
    url = url.first if url.is_a?(Array)
    return nil unless url.is_a?(String)

    # Handle relative URLs
    if url.start_with?("/")
      begin
        base_uri = URI.parse(source.source_url)
        url = "#{base_uri.scheme}://#{base_uri.host}#{url}"
      rescue URI::InvalidURIError
        return nil
      end
    end

    url
  end

  # ─────────────────────────────────────────────────────────
  # Shared Helpers
  # ─────────────────────────────────────────────────────────

  def download_and_attach_media(url:, position:, media_type:, metadata:)
    log "Downloading #{media_type} from #{url.truncate(60)}"

    response = fetch_url(url)
    return unless response

    content_media = ContentMedia.create!(
      content_source: source,
      media_type: media_type,
      position: position,
      original_url: url,
      metadata: metadata
    )

    s3_key = content_media.generate_s3_key
    content_media.file.attach(
      io: StringIO.new(response[:body]),
      filename: filename_from_url(url),
      content_type: response[:content_type] || guess_content_type(url),
      key: s3_key
    )
    content_media.update!(s3_key: s3_key)

    log "  Saved as #{s3_key}"
    content_media
  rescue => e
    log "  ERROR: #{e.message}"
    Rails.logger.error "[MediaProcessor] Failed to create media for #{source.id}: #{e.message}"
    nil
  end

  def fetch_url(url, max_redirects: 3)
    return nil if max_redirects <= 0

    uri = URI.parse(url)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = (uri.scheme == "https")
    http.open_timeout = 10
    http.read_timeout = 60

    request = Net::HTTP::Get.new(uri.request_uri)
    request["User-Agent"] = "GarrysListBot/1.0"

    response = http.request(request)

    case response
    when Net::HTTPSuccess
      { body: response.body, content_type: response.content_type }
    when Net::HTTPRedirection
      fetch_url(response["location"], max_redirects: max_redirects - 1)
    else
      log "  HTTP #{response.code} for #{url.truncate(50)}"
      nil
    end
  rescue => e
    log "  Fetch error: #{e.message}"
    nil
  end

  def run_ocr_on_new_images
    source.content_media.where(extracted_text: nil).each do |media|
      next unless media.photo?
      next unless media.file.attached?

      log "Running OCR on media #{media.id}"
      MediaTextExtractor.new(verbose: verbose).extract_text(media)
    end
  end

  def guess_content_type(url)
    ext = File.extname(URI.parse(url).path).downcase
    case ext
    when ".jpg", ".jpeg" then "image/jpeg"
    when ".png" then "image/png"
    when ".gif" then "image/gif"
    when ".webp" then "image/webp"
    when ".mp4" then "video/mp4"
    else "image/jpeg"
    end
  rescue
    "image/jpeg"
  end

  def filename_from_url(url)
    File.basename(URI.parse(url).path).presence || "media"
  rescue
    "media"
  end

  def log(message)
    if verbose
      puts "    [MediaProcessor] #{message}"
      $stdout.flush
    end
    Rails.logger.info "[MediaProcessor] #{message}"
  end
end
