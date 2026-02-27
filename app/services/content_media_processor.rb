# Unified media processor for all content sources
# Handles tweet media (from X API or archive), article og:images, and OCR
#
# Usage:
#   ContentMediaProcessor.process(source, context: { x_api_media: media_data, tweet_data: tweet })
#   ContentMediaProcessor.process(article_source)  # Downloads og:image automatically
#
require "ostruct"

class ContentMediaProcessor
  include ArticleContentCleaner

  attr_reader :source, :context, :verbose

  # Shared log file for detailed debugging (set by ReingestService)
  class_attribute :shared_log_file, default: nil

  def initialize(content_source, context: {}, verbose: false)
    @source = content_source
    @context = context
    @verbose = verbose
  end

  def self.process(content_source, context: {}, verbose: false)
    new(content_source, context: context, verbose: verbose).process
  end

  def self.with_log_file(file)
    old_file = shared_log_file
    self.shared_log_file = file
    yield
  ensure
    self.shared_log_file = old_file
  end

  def process
    if source.source_type == "tweet"
      process_tweet_media
    elsif source.article?
      process_article_media
    elsif source.youtube_video?
      process_youtube_thumbnail
    end

    # Run OCR on any new images
    run_ocr_on_new_images

    # Transcribe any new videos
    run_transcription_on_new_videos

    # Summarize long video transcripts
    summarize_long_transcripts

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
    # Include article media (inline images + cover image)
    if (article_media = tweet_data.dig("article", "media_entities"))
      media_keys = media_keys + article_media
    end
    if (cover_key = tweet_data.dig("article", "cover_media"))
      media_keys = media_keys + [cover_key]
    end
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
    log "=" * 50
    log "Processing article: #{source.source_url}"
    log "Title: #{source.title}"
    log "Raw content length: #{source.raw_content&.length || 0} chars"
    position = 0

    # 1. Process og:image (featured image) - only if not already present
    # NOTE: Use @> contains operator for JSONB, not exact match
    unless source.content_media.where("metadata @> ?", { "og_image" => true }.to_json).exists?
      image_url = extract_og_image_url
      log "OG image URL: #{image_url || 'none found'}"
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
      log "OG image already exists, skipping"
      position = source.content_media.maximum(:position).to_i + 1
    end

    # 2. Extract and process images from article body
    process_body_images(position)
    log "=" * 50
  end

  def process_body_images(starting_position)
    log "--- Body Image Processing ---"
    unless source.raw_content.present?
      log "No raw_content, skipping body images"
      return
    end

    # Extract image URLs from markdown: ![alt](url) or <img src="url">
    image_urls = extract_body_image_urls(source.raw_content)
    log "Extracted #{image_urls.count} image URLs from content"

    # Log all found URLs
    image_urls.each_with_index do |img, i|
      log "  [#{i + 1}] #{img[:url].truncate(80)}"
    end

    # Filter out obvious UI/icon images first
    skipped = image_urls.select { |img| skip_image_url?(img[:url]) }
    candidates = image_urls.reject { |img| skip_image_url?(img[:url]) }

    if skipped.any?
      log "Filtered out #{skipped.count} URLs:"
      skipped.each { |img| log "  SKIP: #{img[:url].split('/').last.truncate(60)}" }
    end

    if candidates.empty?
      log "No candidate body images after filtering, extracting clean text only"
      extract_clean_content_only
      return
    end

    log "#{candidates.count} candidates after filtering:"
    candidates.each_with_index do |img, i|
      log "  [#{i + 1}] #{img[:url].split('/').last.truncate(60)}"
    end

    # Use LLM to select images AND extract clean text in one call
    log "Calling LLM to select images (this may take a while)..."
    llm_start = Time.current
    selected = select_images_with_llm(candidates)
    llm_duration = (Time.current - llm_start).round(1)
    log "LLM call completed in #{llm_duration}s"

    if selected.empty?
      log "LLM selected 0 images to process"
      return
    end

    log "LLM selected #{selected.count} images:"
    selected.each do |img|
      log "  SELECTED: #{img[:url].split('/').last.truncate(50)} - #{img[:reason]}"
    end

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

  # Content cleaning pipeline:
  #   raw_content (Firecrawl markdown)
  #     │
  #     ├─→ clean_markdown_content(raw)          [regex, no token limits]
  #     │     Strip: images, ads, nav, sharing, bios, CTAs
  #     │     Keep: article paragraphs, quotes, lists
  #     │     → clean_content
  #     │
  #     └─→ extract_article_metadata             [Haiku, max_tokens: 500]
  #           Input: first 3000 chars only (bylines at top)
  #           → author, author_expertise, publication_type
  def extract_clean_content_only(force: false)
    return if !force && source.clean_content.present?
    return unless source.raw_content.present?

    # Step 1: Regex cleaning (no LLM, no token limits)
    clean_text = clean_markdown_content(source.raw_content)
    if clean_text.present?
      source.update!(clean_content: clean_text)
      log "  Saved clean_content (#{clean_text.length} chars from #{source.raw_content.length} raw)"
    end

    # Step 2: Metadata extraction (small LLM call, only if needed)
    extract_article_metadata unless source.author.present? && source.publication_type.present?
  rescue => e
    log "  Clean content extraction error: #{e.message}"
  end

  # Small LLM call to extract author/expertise/publication_type from article header.
  # Uses only first 3000 chars (bylines are always at the top).
  def extract_article_metadata
    content_header = source.raw_content.to_s.truncate(3000)
    return if content_header.blank?

    tools = [
      {
        name: "extract_metadata",
        description: "Extract article metadata (author, expertise, publication type)",
        input_schema: {
          type: "object",
          properties: {
            author_byline: {
              type: ["string", "null"],
              description: "The article author's name (e.g., 'Paul Graham'), or null if not found"
            },
            author_expertise: {
              type: ["string", "null"],
              description: "Author's role/expertise (e.g., 'investigative journalist', 'economics professor', 'policy researcher', 'Chronicle columnist'). Extract from byline, bio, or article context. Null if not determinable."
            },
            publication_type: {
              type: "string",
              enum: ["major_news", "local_news", "think_tank", "academic", "government", "trade_pub", "blog", "unknown"],
              description: "Type of publication: major_news (NYT, WSJ, national papers), local_news (regional papers like SF Chronicle), think_tank (SPUR, Brookings), academic (university research), government (official docs), trade_pub (industry publications), blog (personal/company blogs), unknown"
            }
          },
          required: ["publication_type"]
        }
      }
    ]

    prompt = <<~PROMPT
      Extract the author and publication metadata from this article header.

      ARTICLE TITLE: #{source.title || "Unknown"}
      SOURCE URL: #{source.source_url}

      ARTICLE HEADER (first 3000 chars):
      #{content_header}
    PROMPT

    adapter = AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU)
    response = adapter.chat(
      messages: [{ role: "user", content: prompt }],
      tools: tools,
      tool_choice: { type: "tool", name: "extract_metadata" },
      max_tokens: 500
    )

    tool_use = response[:content]&.find { |c| c[:type].to_s == "tool_use" || c["type"].to_s == "tool_use" }
    return unless tool_use

    input = tool_use[:input] || tool_use["input"]
    return unless input.is_a?(Hash)
    input = input.transform_keys(&:to_s) if input.keys.first.is_a?(Symbol)

    if input["author_byline"].present?
      source.update!(author: input["author_byline"])
      log "  Saved author: #{input['author_byline']}"
    end

    if input["author_expertise"].present?
      source.update!(author_expertise: input["author_expertise"])
      log "  Saved author_expertise: #{input['author_expertise']}"
    end

    if input["publication_type"].present?
      source.update!(publication_type: input["publication_type"])
      log "  Saved publication_type: #{input['publication_type']}"
    end
  rescue => e
    log "  Metadata extraction error: #{e.message}"
  end

  def select_images_with_llm(candidates)
    # Build URL lookup for matching responses
    url_lookup = candidates.index_by { |c| c[:url] } if candidates.any?

    # Use 40k chars - covers ~90% of articles at only ~10k tokens (well within Sonnet's 200k limit)
    content = source.raw_content.to_s.truncate(40000)

    # Build candidate list so LLM sees ALL images even if they appear late in the article
    candidate_list = candidates.map { |c| "- #{c[:url]}" }.join("\n")

    prompt = <<~PROMPT
      You are processing an article for a political activism blog. Three tasks:

      1. **EXTRACT CLEAN ARTICLE TEXT** - Extract ONLY the actual article content, removing:
         - Navigation, headers, footers, sidebars
         - "Share this", "Subscribe", ads, related articles
         - Author bios, bylines (but keep author NAME if relevant)
         - Image captions (extract separately if useful)
         - Any HTML/markdown artifacts

         Keep: The main article body text, key quotes, statistics, facts, names, dates.
         Format: Clean paragraphs. Preserve paragraph breaks. Remove all markdown/HTML.

      2. **EXTRACT AUTHOR NAME** - Find the article author's name from:
         - Bylines like "By Paul Graham" or "Written by Sarah Chen"
         - Author credit lines like "Author: John Smith"
         - Return ONLY the name (e.g., "Paul Graham"), not titles, credentials, or "Staff Writer"
         - Return null if no author found

      3. **SELECT IMAGES FROM THIS LIST** - Review these candidate image URLs and pick which ones are worth downloading:
         #{candidate_list}

         SELECT images that are:
         - Photos clearly related to the article's subject (politicians, locations, events)
         - Infographics, charts, data visualizations (GIFs can be charts!)
         - Large feature images with meaningful content

         SKIP images that are:
         - Author headshots, stock photos, thumbnails, decorative, icons, ads, logos

         **For each selected image, provide:**
         - `subject`: Who or what is shown (e.g., "Mayor London Breed", "chart of billionaire wealth growth")
         - `caption`: A caption suitable for a blog (e.g., "Mayor Breed announces the new housing initiative")
         - `context`: The paragraph or sentence near this image in the article (helps identify relevance)
         - `photo_credit`: Photographer name if mentioned - null if not found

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

    # Use tool_use for reliable structured output
    tools = [
      {
        name: "process_article",
        description: "Process the article content and select images",
        input_schema: {
          type: "object",
          properties: {
            clean_text: {
              type: "string",
              description: "The extracted clean article text, removing navigation, ads, etc."
            },
            author_byline: {
              type: ["string", "null"],
              description: "The article author's name (e.g., 'Paul Graham'), or null if not found"
            },
            author_expertise: {
              type: ["string", "null"],
              description: "Author's role/expertise (e.g., 'investigative journalist', 'economics professor', 'policy researcher', 'Chronicle columnist'). Extract from byline, bio, or article context. Null if not determinable."
            },
            publication_type: {
              type: "string",
              enum: ["major_news", "local_news", "think_tank", "academic", "government", "trade_pub", "blog", "unknown"],
              description: "Type of publication: major_news (NYT, WSJ, national papers), local_news (regional papers like SF Chronicle), think_tank (SPUR, Brookings), academic (university research), government (official docs), trade_pub (industry publications), blog (personal/company blogs), unknown"
            },
            selected_images: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  url: { type: "string", description: "The image URL from the candidate list" },
                  subject: { type: "string", description: "Who or what is shown" },
                  caption: { type: "string", description: "A caption suitable for a blog" },
                  context: { type: "string", description: "The paragraph near this image" },
                  photo_credit: { type: ["string", "null"], description: "Photographer credit if found" }
                },
                required: ["url", "subject", "caption"]
              }
            }
          },
          required: ["clean_text", "selected_images", "publication_type"]
        }
      }
    ]

    client = Anthropic::Client.new(api_key: Rails.application.credentials.anthropic[:api_key])
    response = client.messages.create(
      model: AnthropicAdapter::MODEL_SONNET,
      max_tokens: 8000,
      tools: tools,
      tool_choice: { type: "tool", name: "process_article" },
      messages: [{ role: "user", content: prompt }]
    )

    # Extract tool use result
    log "  Response stop_reason: #{response.stop_reason}"
    log "  Response content: #{response.content.inspect.truncate(500)}"

    # SDK uses method access - find tool_use content block
    tool_use = response.content.find { |c| c.type.to_s == "tool_use" }
    unless tool_use
      log "  No tool_use found"
      return []
    end

    # tool_use.input can be a hash with string or symbol keys depending on SDK version
    input = tool_use.input
    input = input.transform_keys(&:to_s) if input.is_a?(Hash) && input.keys.first.is_a?(Symbol)

    log "  Input keys: #{input.keys.inspect}" if input.is_a?(Hash)
    log "  Selected images: #{input['selected_images']&.inspect&.truncate(200)}"

    # Save clean text to content source
    if input["clean_text"].present?
      clean_text = input["clean_text"].to_s.strip
      source.update!(clean_content: clean_text)
      log "  Saved clean_content (#{clean_text.length} chars)"
    end

    # Save author to content source (overwrites if LLM finds one)
    if input["author_byline"].present?
      source.update!(author: input["author_byline"])
      log "  Saved author: #{input['author_byline']}"
    end

    # Save author expertise and publication type
    if input["author_expertise"].present?
      source.update!(author_expertise: input["author_expertise"])
      log "  Saved author_expertise: #{input['author_expertise']}"
    end

    if input["publication_type"].present?
      source.update!(publication_type: input["publication_type"])
      log "  Saved publication_type: #{input['publication_type']}"
    end

    # Process selected images
    selected_images = input["selected_images"] || []
    log "  Tool returned #{selected_images.size} image selections"
    return [] if selected_images.empty? || url_lookup.nil?

    selected_images.filter_map do |item|
      item = item.transform_keys(&:to_s) if item.is_a?(Hash) && item.keys.first.is_a?(Symbol)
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

    # Skip data URIs and placeholder text (Firecrawl replaces base64 images with placeholders)
    return true if url.start_with?("data:")
    return true if url.include?("Base64") || url.include?("base64")
    return true unless url.start_with?("http://") || url.start_with?("https://") || url.start_with?("/")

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
      # NOTE: Don't filter out .gif - many charts and infographics use GIF format
      # The LLM will filter out animations/spinners based on content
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

      # Auto-takedown: if this content hash has been previously taken down, mark immediately
      if TakedownHash.exists?(content_hash: content_hash)
        log "  [ContentMedia:#{content_media.id}] AUTO-TAKEDOWN (hash #{content_hash[0..7]}... matches TakedownHash)"
        content_media.update!(
          content_hash: content_hash,
          taken_down_at: Time.current,
          processing_status: :complete
        )
        return content_media
      end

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

  # ─────────────────────────────────────────────────────────
  # YouTube Thumbnail
  # ─────────────────────────────────────────────────────────

  def process_youtube_thumbnail
    log "=" * 50
    log "Processing YouTube thumbnail: #{source.source_url}"
    log "Title: #{source.title}"

    # Skip if thumbnail already exists
    if source.content_media.where("metadata @> ?", { "youtube_thumbnail" => true }.to_json).exists?
      log "YouTube thumbnail already exists, skipping"
      return
    end

    # Get thumbnail URL from metadata
    video_id = source.metadata&.dig("video_id")
    thumbnail_url = source.metadata&.dig("thumbnail_url")

    # Generate thumbnail URL if not stored
    if thumbnail_url.blank? && video_id.present?
      thumbnail_url = YoutubeUrlDetector.thumbnail_url(video_id, quality: :maxresdefault)
    end

    if thumbnail_url.blank?
      log "No thumbnail URL available"
      return
    end

    log "Thumbnail URL: #{thumbnail_url}"

    download_and_attach_media(
      url: thumbnail_url,
      position: 0,
      media_type: "photo",
      metadata: {
        "youtube_thumbnail" => true,
        "video_id" => video_id,
        "source" => "youtube"
      }
    )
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

  def summarize_long_transcripts
    source.content_media.includes(:content_source)
          .where(media_type: "video")
          .where.not(extracted_text: nil)
          .where(generated_summary: nil)
          .each do |media|
      log "[ContentMedia:#{media.id}] Checking transcript for summarization..."
      begin
        media.mark_processing_summary!
        media.summarize_transcript_if_needed!(verbose: verbose)
        media.mark_complete!
      rescue => e
        log "  Summarization ERROR: #{e.message}"
        media.mark_error!(e.message, metadata: { error_type: "summarization_error" })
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
  rescue StandardError
    "image/jpeg"
  end

  def filename_from_url(url)
    File.basename(URI.parse(url).path).presence || "media"
  rescue StandardError
    "media"
  end

  def log(message)
    timestamp = Time.current.strftime("%H:%M:%S")
    formatted = "[#{timestamp}] [MediaProcessor] #{message}"

    # Write to shared log file if set (from ReingestService)
    if self.class.shared_log_file
      self.class.shared_log_file.puts(formatted)
      self.class.shared_log_file.flush
    end

    if verbose
      puts "    [MediaProcessor] #{message}"
      $stdout.flush
    end
    Rails.logger.info "[MediaProcessor] #{message}"
  end
end
