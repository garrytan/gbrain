# Processes URLs found in user_prompt for a post
#
# Called at the start of regeneration to add external content:
# - Tweet URLs → full recursive ingestion (thread, quotes, media) into primary bundle
# - Article URLs → Firecrawl + og:image download into primary bundle
# - Direct media URLs → download + OCR/transcribe into primary bundle
# - Garry's List post URLs → link as associated bundle (if bundle is complete)
#
# URLs are extracted from user_prompt text, processed, and remain in the text.
# Handles race conditions with RecordNotUnique rescue.
#
class PostContentAdderService
  def initialize(post, verbose: false)
    @post = post
    @bundle = post.content_bundle
    @verbose = verbose
  end

  # Extract URLs from user_prompt and process them
  # Called at start of regeneration
  def process_pending!
    urls = @post.extract_urls_from_instructions
    return if urls.empty?

    log "Processing #{urls.count} URLs from revision instructions..."

    urls.each do |url|
      begin
        process_url(url)
      rescue => e
        log "Error processing URL #{url.truncate(60)}: #{e.message}"
        Rails.logger.error "[PostContentAdderService] #{e.message}\n#{e.backtrace.first(3).join("\n")}"
      end
    end

    log "URL processing complete"
  end

  private

  def process_url(url)
    if @post.is_internal_url?(url)
      link_internal_post(url)
    elsif tweet_url?(url)
      ingest_tweet(url)
    elsif social_media_url?(url)
      crawl_social_media(url)
    elsif media_url?(url)
      download_media(url)
    else
      crawl_article(url)
    end
  end

  def link_internal_post(url)
    # Extract slug from URL: /posts/slug or /posts/slug?params
    slug = url.split("/posts/").last&.split("?")&.first&.split("#")&.first
    return unless slug.present?

    log "Linking internal post: #{slug}"

    linked_post = Post.find_by_slug(slug)
    unless linked_post&.content_bundle
      log "  Internal post not found or has no bundle: #{slug}"
      return
    end

    # Don't link to ourselves
    if linked_post.id == @post.id
      log "  Skipping self-link"
      return
    end

    # Don't link if it's the same bundle as our primary bundle
    if linked_post.content_bundle_id == @bundle&.id
      log "  Skipping - same as primary bundle"
      return
    end

    # Create association (skip if exists)
    @post.post_bundle_associations.find_or_create_by!(
      content_bundle: linked_post.content_bundle
    )
    log "  Linked bundle ##{linked_post.content_bundle.id} from post: #{linked_post.title.truncate(40)}"
  rescue ActiveRecord::RecordNotUnique
    # Race condition - association already exists
    log "  Bundle already linked (concurrent request)"
  end

  def ingest_tweet(url)
    # Extract tweet_id from URL
    tweet_id = url.match(/status\/(\d+)/)[1] rescue nil
    return unless tweet_id

    log "Processing tweet: #{tweet_id}"

    # Check if tweet already exists
    tweet_url_normalized = normalize_tweet_url(url, tweet_id)
    existing_source = ContentSource.find_by_url(tweet_url_normalized)

    if existing_source
      # Tweet already ingested - check if it has a bundle we can link
      existing_bundle = find_bundle_for_source(existing_source)

      if existing_bundle && existing_bundle.id != @bundle&.id
        # Link the bundle regardless of completeness status
        # Even incomplete bundles have valuable content that will become available as they process
        link_bundle_to_post(existing_bundle)
        if existing_bundle.completeness_bundle_complete?
          log "  Linked existing complete bundle ##{existing_bundle.id}"
        else
          log "  Linked existing bundle ##{existing_bundle.id} (status: #{existing_bundle.completeness_status})"
        end
        # Transcribe any videos that haven't been transcribed
        transcribe_videos(existing_source)
        return
      end

      # No bundle found for this source (shouldn't happen often) - add source to primary bundle
      add_source_to_bundle(existing_source)
      log "  Added existing source ##{existing_source.id} to bundle (no bundle found)"

      # Transcribe any videos that haven't been transcribed
      transcribe_videos(existing_source)
      return
    end

    # Tweet doesn't exist - full ingestion
    x_account = XAccount.find_by(username: "garrytan") || XAccount.first
    unless x_account
      log "  No X account available for ingestion"
      return
    end

    service = ThreadIngestionService.new(x_account, verbose: @verbose)

    # Fetch tweet data
    tweet_data = XApiService.new.fetch_tweet(tweet_id)
    unless tweet_data
      log "  Failed to fetch tweet #{tweet_id}"
      return
    end

    # Ingest the tweet (creates ContentSource with media, URLs, quotes)
    source = service.ingest_tweet_with_context(tweet_data)
    unless source
      log "  Failed to ingest tweet #{tweet_id}"
      return
    end

    log "  Ingested tweet as source ##{source.id}"

    # Check if ingestion created a new bundle
    ingested_bundle = service.created_bundle
    if ingested_bundle && ingested_bundle.id != @bundle&.id
      # Link the new bundle as associated bundle
      link_bundle_to_post(ingested_bundle)
      log "  Linked new bundle ##{ingested_bundle.id}"
    else
      # Add source to existing bundle
      add_source_to_bundle(source)
    end

    # Transcribe any videos
    transcribe_videos(source)
  end

  def crawl_social_media(url)
    log "Crawling social media: #{url.truncate(60)}"

    # Check if already exists
    existing = ContentSource.find_by_url(url)
    if existing
      add_source_to_bundle(existing)
      log "  Added existing social media source ##{existing.id}"
      return
    end

    # Crawl via UrlContentFetcher (handles oEmbed, transcripts, thumbnails)
    source = UrlContentFetcher.fetch(url, verbose: @verbose)
    if source
      add_source_to_bundle(source)
      log "  Created social media source ##{source.id}: #{source.title&.truncate(40)}"
    end
  rescue ActiveRecord::RecordNotUnique
    # Race condition or short URL resolved to existing canonical URL
    canonical = resolve_social_media_canonical(url)
    existing = canonical ? ContentSource.find_by_url(canonical) : nil
    existing ||= ContentSource.find_by_url(url)
    add_source_to_bundle(existing) if existing
    log "  Social media source already exists (concurrent ingestion), linked source ##{existing&.id}"
  rescue => e
    log "  Social media crawl error: #{e.message}"
  end

  def crawl_article(url)
    log "Crawling article: #{url.truncate(60)}"

    # Check if already exists
    existing = ContentSource.find_by_url(url)
    if existing
      add_source_to_bundle(existing)
      log "  Added existing article source ##{existing.id}"
      return
    end

    # Crawl via Firecrawl
    result = FirecrawlService.scrape(url)

    # Create ContentSource
    source = ContentSource.create!(
      source_url: url,
      source_type: :article,
      title: result[:title],
      raw_content: result[:content],
      metadata: result[:metadata] || {},
      crawl_status: :crawl_complete,
      last_fetched_at: Time.current
    )

    log "  Created source ##{source.id}: #{source.title&.truncate(40)}"

    # Process og:image and body images
    ContentMediaProcessor.process(source, verbose: @verbose)

    # Add to bundle
    add_source_to_bundle(source)
  rescue ActiveRecord::RecordNotUnique
    # Race condition - source was created by another process
    existing = ContentSource.find_by_url(url)
    add_source_to_bundle(existing) if existing
    log "  Article already exists (concurrent ingestion), linked source ##{existing&.id}"
  rescue FirecrawlService::Error => e
    log "  Firecrawl error: #{e.message}"
  end

  def download_media(url)
    log "Downloading media: #{url.truncate(60)}"

    # Direct media download (image/video URL)
    # Attach to root source of primary bundle
    root_source = @bundle&.root_content_source
    unless root_source
      log "  No root source to attach media to"
      return
    end

    ContentMediaProcessor.download_and_attach(
      root_source,
      url,
      media_type: detect_media_type(url)
    )
    log "  Attached media to source ##{root_source.id}"
  rescue => e
    log "  Failed to download media: #{e.message}"
  end

  # ─────────────────────────────────────────────────────────
  # Helpers
  # ─────────────────────────────────────────────────────────

  def tweet_url?(url)
    url.match?(/(?:twitter\.com|x\.com)\/\w+\/status\/\d+/)
  end

  def social_media_url?(url)
    InstagramUrlDetector.instagram_url?(url) ||
      TiktokUrlDetector.tiktok_url?(url) ||
      ThreadsUrlDetector.threads_url?(url)
  end

  # Resolve short/redirect URLs to canonical form for dedup lookups
  def resolve_social_media_canonical(url)
    if TiktokUrlDetector.short_url?(url)
      TiktokUrlDetector.resolve_short_url(url)
    elsif TiktokUrlDetector.tiktok_url?(url)
      TiktokUrlDetector.normalize_url(url)
    elsif InstagramUrlDetector.instagram_url?(url)
      InstagramUrlDetector.normalize_url(url)
    elsif ThreadsUrlDetector.threads_url?(url)
      ThreadsUrlDetector.normalize_url(url)
    end
  rescue => e
    Rails.logger.warn "[PostContentAdderService] resolve_social_media_canonical failed: #{e.message}"
    nil
  end

  def media_url?(url)
    url.match?(/\.(jpg|jpeg|png|gif|webp|mp4|mov|webm)(\?|$)/i)
  end

  def detect_media_type(url)
    url.match?(/\.(mp4|mov|webm)/i) ? :video : :photo
  end

  def normalize_tweet_url(url, tweet_id)
    # Extract username from URL
    match = url.match(/(?:twitter\.com|x\.com)\/(\w+)\/status/)
    username = match[1] if match
    "https://x.com/#{username}/status/#{tweet_id}"
  end

  def find_bundle_for_source(source)
    ContentBundle.joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: source.id, role: :root })
      .first
  end

  def add_source_to_bundle(source)
    return unless source && @bundle

    # Check if already in bundle
    return if @bundle.content_bundle_items.exists?(content_source: source)

    position = @bundle.content_bundle_items.maximum(:position).to_i + 1
    ContentBundleItem.create!(
      content_bundle: @bundle,
      content_source: source,
      role: :linked_article,
      position: position
    )
  rescue ActiveRecord::RecordNotUnique
    # Race condition - item already exists
  end

  def link_bundle_to_post(bundle)
    return unless bundle

    # Don't link if it's the same as our primary bundle
    return if bundle.id == @bundle&.id

    @post.post_bundle_associations.find_or_create_by!(
      content_bundle: bundle
    )
  rescue ActiveRecord::RecordNotUnique
    # Race condition - association already exists
  end

  def transcribe_videos(source)
    return unless source

    source.content_media.videos.each do |video|
      next if video.extracted_text.present?

      begin
        VideoTranscriber.new(video).transcribe!
        log "  Transcribed video ##{video.id}"
      rescue => e
        log "  Failed to transcribe video ##{video.id}: #{e.message}"
      end
    end
  end

  def log(message)
    Rails.logger.info "[PostContentAdderService] #{message}"
    puts "[PostContentAdderService] #{message}" if @verbose
  end
end
