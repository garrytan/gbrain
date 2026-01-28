# Unified media processor for all content sources
# Handles tweet media (from X API or archive), article og:images, and OCR
#
# Usage:
#   ContentMediaProcessor.process(source, context: { x_api_media: media_data, tweet_data: tweet })
#   ContentMediaProcessor.process(article_source)  # Downloads og:image automatically
#
require "ostruct"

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

    # Transcribe any new videos
    run_transcription_on_new_videos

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

      metadata = {
        "media_key" => media_data["media_key"],
        "width" => media_data["width"],
        "height" => media_data["height"],
        "alt_text" => media_data["alt_text"],
        "source" => "x_api_sync"
      }

      # For videos, preserve thumbnail URL and all variants
      if media_data["type"] == "video" || media_data["type"] == "animated_gif"
        metadata["preview_image_url"] = media_data["preview_image_url"]
        metadata["variants"] = media_data["variants"]
        metadata["duration_millis"] = media_data["duration_millis"]
      end

      video_media = download_and_attach_media(
        url: url,
        position: position,
        media_type: media_data["type"],
        metadata: metadata
      )

      # For videos, also download the thumbnail as a separate photo ContentMedia
      if video_media && media_data["type"].in?(%w[video animated_gif]) && media_data["preview_image_url"].present?
        thumbnail = download_and_attach_media(
          url: media_data["preview_image_url"],
          position: position,
          media_type: "photo",
          metadata: { "source" => "video_thumbnail", "video_media_id" => video_media.id }
        )
        video_media.update!(thumbnail: thumbnail) if thumbnail
      end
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
  # Article Media (og:image + body images)
  # ─────────────────────────────────────────────────────────

  def process_article_media
    position = 0

    # 1. Process og:image (featured image) - only if not already present
    unless source.content_media.exists?(metadata: { "og_image" => true })
      image_url = extract_og_image_url
      if image_url
        download_and_attach_media(
          url: image_url,
          position: position,
          media_type: "photo",
          metadata: {
            "og_image" => true,
            "source" => source.metadata&.dig("crawled_via") || "firecrawl"
          }
        )
        position += 1
      end
    else
      position = source.content_media.maximum(:position).to_i + 1
    end

    # 2. Extract and process images from article body
    process_body_images(position)
  end

  def process_body_images(starting_position)
    return unless source.raw_content.present?

    # Extract image URLs from markdown: ![alt](url) or <img src="url">
    image_urls = extract_body_image_urls(source.raw_content)

    # Filter out obvious UI/icon images first
    candidates = image_urls.reject { |img| skip_image_url?(img[:url]) }

    if candidates.empty?
      log "No candidate body images found, extracting clean text only"
      # Still extract clean text even without images
      extract_clean_content_only
      return
    end

    log "Found #{candidates.count} candidate body images"

    # Use LLM to select images AND extract clean text in one call
    selected = select_images_with_llm(candidates)

    if selected.empty?
      log "  LLM selected 0 images to process"
      return
    end

    log "  LLM selected #{selected.count} images to process"

    selected.each_with_index do |selection, idx|
      url = selection[:url]
      reason = selection[:reason]

      # Skip if already processed
      next if source.content_media.exists?(original_url: url)

      log "  → #{reason}: #{url.truncate(60)}"

      download_and_attach_media(
        url: url,
        position: starting_position + idx,
        media_type: "photo",
        metadata: {
          "body_image" => true,
          "alt_text" => selection[:alt],
          "source" => "article_body",
          "llm_reason" => reason,
          "subject" => selection[:subject],
          "caption" => selection[:caption],
          "context" => selection[:context],
          "photo_credit" => selection[:photo_credit]
        }.compact  # Remove nil values
      )
    end
  end

  # Extract clean article text when there are no body images to process
  def extract_clean_content_only
    return if source.clean_content.present?  # Already extracted
    return unless source.raw_content.present?

    content = source.raw_content.to_s.truncate(15000)

    prompt = <<~PROMPT
      Extract the clean article text from this web page content. Remove:
      - Navigation, headers, footers, sidebars
      - "Share this", "Subscribe", ads, related articles
      - Author bios (but keep author NAME if relevant)
      - Image captions
      - Any HTML/markdown artifacts

      Keep: The main article body text, key quotes, statistics, facts, names, dates.
      Format: Clean paragraphs. Preserve paragraph breaks. No markdown.

      ARTICLE TITLE: #{source.title || "Unknown"}
      SOURCE: #{source.source_url}

      RAW CONTENT:
      #{content}

      Return ONLY the clean article text, nothing else.
    PROMPT

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    response = llm.chat(messages: [{ role: :user, content: prompt }])

    clean_text = response[:content]&.strip
    if clean_text.present?
      source.update!(clean_content: clean_text)
      log "  Saved clean_content (#{clean_text.length} chars)"
    end
  rescue => e
    log "  Clean content extraction error: #{e.message}"
  end

  def select_images_with_llm(candidates)
    # Build URL lookup for matching responses
    url_lookup = candidates.index_by { |c| c[:url] } if candidates.any?

    # Use larger context for article extraction (keep ~15k chars)
    content = source.raw_content.to_s.truncate(15000)

    prompt = <<~PROMPT
      You are processing an article for a political activism blog. Two tasks:

      1. **EXTRACT CLEAN ARTICLE TEXT** - Extract ONLY the actual article content, removing:
         - Navigation, headers, footers, sidebars
         - "Share this", "Subscribe", ads, related articles
         - Author bios, bylines (but keep author NAME if relevant)
         - Image captions (extract separately if useful)
         - Any HTML/markdown artifacts

         Keep: The main article body text, key quotes, statistics, facts, names, dates.
         Format: Clean paragraphs. Preserve paragraph breaks. Remove all markdown/HTML.

      2. **SELECT IMAGES WITH CONTEXT** - Pick images worth downloading for the blog post:
         - Photos clearly related to the article's subject (politicians, locations, events)
         - Infographics, charts, data visualizations
         - Large feature images with meaningful content

         SKIP: Author headshots, stock photos, thumbnails, decorative, icons, ads, logos.

         **IMPORTANT: For each selected image, provide:**
         - `subject`: Who or what is shown (e.g., "Mayor London Breed", "SF City Hall", "chart of housing prices")
         - `caption`: A caption suitable for a blog (e.g., "Mayor Breed speaks at the January 15 press conference")
         - `context`: The paragraph or sentence near this image in the article (helps identify relevance)
         - `photo_credit`: Photographer name if mentioned (e.g., "Photo: Jane Smith / SF Chronicle") - null if not found

      ---

      ARTICLE TITLE: #{source.title || "Unknown"}
      SOURCE: #{source.source_url}

      RAW CONTENT:
      #{content}

      ---

      Return JSON with this EXACT structure:
      ```json
      {
        "clean_text": "The extracted article text goes here...",
        "selected_images": [
          {
            "url": "https://example.com/image.jpg",
            "subject": "Mayor London Breed",
            "caption": "Mayor Breed announces the new housing initiative at City Hall.",
            "context": "The mayor unveiled the plan at a Tuesday press conference...",
            "photo_credit": "Photo: Jane Smith / SF Chronicle"
          }
        ]
      }
      ```

      If no images worth selecting, use: "selected_images": []
      If no photo credit is visible, use: "photo_credit": null
    PROMPT

    llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_SONNET))
    response = llm.chat(
      messages: [{ role: :user, content: prompt }]
    )

    text = response[:content] || ""
    log "  LLM response: #{text.gsub(/\s+/, ' ').truncate(300)}"

    # Parse the JSON response
    json_match = text.match(/\{[\s\S]*\}/m)
    unless json_match
      log "  No JSON object found in response"
      return []
    end

    parsed = JSON.parse(json_match[0])

    # Save clean text to content source
    if parsed["clean_text"].present?
      clean_text = parsed["clean_text"].strip
      source.update!(clean_content: clean_text)
      log "  Saved clean_content (#{clean_text.length} chars)"
    end

    # Process selected images
    selected_images = parsed["selected_images"] || []
    return [] if selected_images.empty? || url_lookup.nil?

    log "  LLM returned #{selected_images.size} image selections"

    selected_images.filter_map do |item|
      url = item["url"]
      normalized_url = normalize_image_url(url)
      candidate = url_lookup[normalized_url]
      unless candidate
        log "  WARNING: LLM returned unknown URL: #{url.to_s.truncate(80)}"
        next
      end
      {
        url: normalized_url,
        alt: candidate[:alt],
        subject: item["subject"],
        caption: item["caption"],
        context: item["context"],
        photo_credit: item["photo_credit"],
        reason: item["reason"] || item["subject"] || "selected"
      }
    end
  rescue JSON::ParserError => e
    log "  JSON parse error: #{e.message}"
    []
  rescue => e
    log "  LLM selection error: #{e.message}"
    []
  end

  def extract_body_image_urls(content)
    images = []

    # Match markdown images: ![alt text](url)
    content.scan(/!\[([^\]]*)\]\(([^)]+)\)/) do |alt, url|
      images << { url: normalize_image_url(url), alt: alt }
    end

    # Match HTML img tags: <img src="url" alt="text">
    content.scan(/<img[^>]+src=["']([^"']+)["'][^>]*>/i) do |url_match|
      url = url_match.first
      alt = content.match(/<img[^>]+src=["']#{Regexp.escape(url)}["'][^>]+alt=["']([^"']+)["']/i)&.[](1)
      images << { url: normalize_image_url(url), alt: alt || "" }
    end

    # Dedupe by URL
    images.uniq { |i| i[:url] }
  end

  def normalize_image_url(url)
    return nil if url.blank?

    # Extract actual URL from Next.js image optimizer (/_next/image?url=...)
    if url.include?("/_next/image") && url.include?("url=")
      match = url.match(/[?&]url=([^&]+)/)
      if match
        url = URI.decode_www_form_component(match[1])
        log "  Extracted Next.js image URL: #{url.truncate(60)}"
      end
    end

    # Remove tracking parameters (after extracting Next.js URL)
    url = url.split("?").first if url.include?("?")

    # Handle protocol-relative URLs (must check before single slash)
    if url.start_with?("//")
      url = "https:#{url}"
    elsif url.start_with?("/")
      # Handle relative URLs
      begin
        base_uri = URI.parse(source.source_url)
        url = "#{base_uri.scheme}://#{base_uri.host}#{url}"
      rescue URI::InvalidURIError
        return nil
      end
    end

    url
  end

  def skip_image_url?(url)
    return true if url.blank?

    # Skip common icon/badge/tracking patterns
    skip_patterns = [
      /icon/i,
      /badge/i,
      /logo.*small/i,
      /favicon/i,
      /pixel/i,
      /tracking/i,
      /button/i,
      /avatar/i,
      /emoji/i,
      /\.svg$/i,
      /\.gif$/i,  # Usually animations/spinners
      /1x1/,
      /spacer/i,
      /gravatar\.com/i,
      /share.*button/i,
      /social.*icon/i
    ]

    skip_patterns.any? { |pattern| url.match?(pattern) }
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

    # Create record first with downloading status
    begin
      content_media = ContentMedia.create!(
        content_source: source,
        media_type: media_type,
        position: position,
        original_url: url,
        metadata: metadata,
        processing_status: :downloading,
        last_attempted_at: Time.current
      )
    rescue ActiveRecord::RecordNotUnique
      # Already exists (re-ingest or concurrent job) — return existing record
      existing = source.content_media.find_by(original_url: url)
      log "  Already exists: #{url.truncate(60)} → ContentMedia##{existing&.id}"
      return existing
    end

    begin
      result = fetch_url(url)
      unless result[:success]
        content_media.mark_error!(result[:error] || "Failed to fetch URL", metadata: result[:metadata])
        return nil
      end

      # Compute content hash for deduplication
      content_hash = Digest::SHA256.hexdigest(result[:body])

      # Extract image dimensions and merge into metadata
      if media_type.to_s == "photo"
        dimensions = extract_image_dimensions(result[:body])
        metadata = metadata.merge(dimensions) if dimensions
      end

      # Check if we already have this exact content
      existing = ContentMedia.where.not(id: content_media.id).find_by(content_hash: content_hash)
      if existing
        log "  [ContentMedia:#{content_media.id}] DUPLICATE of [ContentMedia:#{existing.id}] (hash match)"
        # Update to reference the original, copy OCR text
        content_media.update!(
          metadata: metadata.merge("deduplicated" => true),
          content_hash: content_hash,
          duplicate_of_id: existing.id,
          extracted_text: existing.extracted_text,
          visual_description: existing.visual_description,
          processing_status: :complete
        )
        return content_media
      end

      # New content - save with file attachment
      log "  NEW content (hash: #{content_hash[0..7]}...)"
      s3_key = content_media.generate_s3_key
      content_media.file.attach(
        io: StringIO.new(result[:body]),
        filename: filename_from_url(url),
        content_type: result[:content_type] || guess_content_type(url),
        key: s3_key
      )
      content_media.update!(
        s3_key: s3_key,
        content_hash: content_hash,
        metadata: metadata,
        processing_status: :downloaded
      )

      log "  [ContentMedia:#{content_media.id}] Saved as #{s3_key}"
      content_media
    rescue => e
      log "  [ContentMedia:#{content_media&.id}] ERROR: #{e.message}"
      Rails.logger.error "[MediaProcessor] Failed to download media for #{source.id}: #{e.message}"
      content_media.mark_error!(e.message, metadata: HttpErrorMetadata.build(exception: e, request_url: url))
      nil
    end
  end

  # Returns { success: true, body:, content_type: } or { success: false, error:, metadata: }
  def fetch_url(url, max_redirects: 3)
    if max_redirects <= 0
      return { success: false, error: "Too many redirects", metadata: { error_type: "redirect_loop", request_url: url } }
    end

    uri = URI.parse(url)
    http = Net::HTTP.new(uri.host, uri.port)
    http.use_ssl = (uri.scheme == "https")
    http.open_timeout = 10
    http.read_timeout = 60

    request = Net::HTTP::Get.new(uri.request_uri)
    user_agent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
    request["User-Agent"] = user_agent
    request["Accept"] = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
    request["Accept-Language"] = "en-US,en;q=0.9"
    request["Referer"] = source.source_url if source.source_url.present?

    response = http.request(request)

    case response
    when Net::HTTPSuccess
      { success: true, body: response.body, content_type: response.content_type }
    when Net::HTTPRedirection
      fetch_url(response["location"], max_redirects: max_redirects - 1)
    else
      log "  HTTP #{response.code} for #{url.truncate(50)}"
      {
        success: false,
        error: "HTTP #{response.code}",
        metadata: HttpErrorMetadata.build(
          response: OpenStruct.new(status: response.code.to_i, headers: response.to_hash, body: response.body),
          request_url: url,
          extra: { request_user_agent: user_agent }
        )
      }
    end
  rescue => e
    log "  Fetch error: #{e.message}"
    {
      success: false,
      error: e.message,
      metadata: HttpErrorMetadata.build(
        exception: e,
        request_url: url
      )
    }
  end

  def run_ocr_on_new_images
    source.content_media.where(extracted_text: nil).each do |media|
      next unless media.photo?
      next unless media.file.attached?
      next if media.duplicate_of_id.present?  # Skip duplicates - text copied from original

      log "[ContentMedia:#{media.id}] Running OCR..."
      begin
        media.mark_processing_ocr!
        MediaTextExtractor.new(verbose: verbose).extract_text(media)
        media.mark_complete!
      rescue => e
        log "  OCR ERROR: #{e.message}"
        media.mark_error!(e.message, metadata: { error_type: "ocr_error", exception_class: e.class.name })
      end
    end
  end

  def run_transcription_on_new_videos
    source.content_media.where(extracted_text: nil).each do |media|
      next unless media.video? && !media.youtube? && !media.animated_gif?
      next unless media.file.attached?
      next if media.duplicate_of_id.present?

      log "[ContentMedia:#{media.id}] Transcribing video..."
      begin
        media.mark_processing_transcription!
        transcriber = VideoTranscriber.new(verbose: verbose)
        result = transcriber.transcribe_single(media)
        media.mark_complete! if result == :success
      rescue => e
        log "  Transcription ERROR: #{e.message}"
        Sentry.capture_exception(e, extra: { media_id: media.id, source_id: source.id })
        media.mark_error!(e.message, metadata: { error_type: "transcription_error", exception_class: e.class.name })
      end
    end
  end

  def extract_image_dimensions(image_bytes)
    # Use MiniMagick to extract dimensions from image bytes
    tempfile = Tempfile.new(["image", ".tmp"], binmode: true)
    tempfile.write(image_bytes)
    tempfile.rewind

    image = MiniMagick::Image.new(tempfile.path)
    dimensions = {
      "width" => image.width,
      "height" => image.height,
      "format" => image.type&.downcase
    }
    log "  Dimensions: #{dimensions['width']}x#{dimensions['height']} (#{dimensions['format']})"
    dimensions
  rescue => e
    log "  Could not extract dimensions: #{e.message}"
    nil
  ensure
    tempfile&.close
    tempfile&.unlink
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
