class TweetUrlCrawler
  # newsroom: required. Every ContentSource and TweetLink this crawler
  # creates lives in the calling pipeline's newsroom — no silent GL fallback.
  def initialize(x_account:, newsroom:, verbose: false)
    raise ArgumentError, "TweetUrlCrawler requires newsroom:" if newsroom.nil?
    @x_account = x_account
    @verbose = verbose
    @newsroom = newsroom
  end

  # Crawl all accumulated URLs and create TweetLinks
  def crawl_all(urls_to_crawl, primary_source)
    urls_to_crawl.uniq { |item| item[:url] }.each do |item|
      crawl_linked_url(item[:url], item[:tweet_source])
    end
  end

  # Crawl a single URL and create ContentSource + TweetLink
  def crawl_linked_url(url, tweet_source)
    # Check if we already have this URL in this newsroom
    existing_source = ContentSource.find_by_url(url, newsroom: @newsroom)

    if existing_source
      log "      [URL] CACHED: #{url.truncate(60)}"
      TweetLinkCreator.new(x_account: @x_account).create(tweet_source, existing_source)

      # Process body images if never done (backfill for old articles)
      if existing_source.body_images_processed_at.nil? && existing_source.raw_content.present?
        log "      Processing article body images: #{existing_source.source_url.truncate(50)}"
        ContentMediaProcessor.process(existing_source, verbose: @verbose)
        existing_source.update!(body_images_processed_at: Time.current)
      end

      return existing_source
    end

    source_type = determine_source_type(url)
    log "      [URL] CRAWLING (#{source_type}): #{url.truncate(60)}"
    Rails.logger.info "[TweetUrlCrawler] Crawling linked URL: #{url} (type: #{source_type})"

    # Create placeholder source to track status (use enum key, not DB value)
    linked_source = ContentSource.create!(
      newsroom: @newsroom,
      source_url: url,
      source_type: source_type,
      crawl_status: "crawling",
      last_attempted_at: Time.current,
      metadata: {
        linked_from_tweet: tweet_source.id,
        crawled_via: "x_thread_link"
      }
    )

    begin
      # Route to appropriate fetcher based on source type
      # UrlContentFetcher handles PDFs, YouTube, and articles with proper routing
      fetched_source = UrlContentFetcher.fetch(url, source: linked_source, verbose: @verbose, newsroom: @newsroom)

      unless fetched_source&.raw_content.present? ||
             fetched_source&.source_type == "pdf_document" ||
             fetched_source&.source_type.in?(ContentSource::SOCIAL_MEDIA_TYPES)
        log "      [URL] NO CONTENT: #{url.truncate(60)}"
        linked_source.mark_crawl_error!("No content returned")
        return nil
      end

      # Set organization for articles
      if linked_source.source_type == "article"
        org = OrganizationMatcher.find_for_url(url)
        linked_source.update!(organization: org) if org
      end

      log "      [URL] CREATED: #{linked_source.title&.truncate(40) || 'untitled'} (#{linked_source.raw_content&.length || 0} chars)"

      # Ingest for RAG (PDFs may not have raw_content but have extracted_text in media)
      if linked_source.raw_content.present?
        linked_source.mark_crawl_processing!
        ContentIngestionService.new(linked_source).ingest
      end

      # Download og:image and body images, run OCR (skip for PDFs - already handled)
      unless linked_source.source_type == "pdf_document" || linked_source.source_type.in?(ContentSource::SOCIAL_MEDIA_TYPES)
        ContentMediaProcessor.process(linked_source, verbose: @verbose)
      end
      linked_source.update!(body_images_processed_at: Time.current)

      TweetLinkCreator.new(x_account: @x_account).create(tweet_source, linked_source)
      AffinityScoreAgent.new(linked_source).score!

      linked_source.mark_crawl_complete!
      linked_source
    rescue ActiveRecord::RecordNotUnique
      # Short URL resolved to a canonical URL that already exists (e.g. vm.tiktok.com → tiktok.com)
      # find_by_url won't match short URLs, so try resolving to canonical first
      canonical = resolve_to_canonical(url)
      existing = canonical ? ContentSource.find_by_url(canonical, newsroom: @newsroom) : nil
      existing ||= ContentSource.find_by_url(url, newsroom: @newsroom)
      if existing && existing.id != linked_source.id
        log "      [URL] DEDUP: resolved to existing source ##{existing.id}"
        TweetLinkCreator.new(x_account: @x_account).create(tweet_source, existing)
        linked_source.destroy rescue nil
        existing
      else
        linked_source.mark_crawl_error!("Duplicate canonical URL")
        nil
      end
    rescue FirecrawlService::Error => e
      log "      [URL] FIRECRAWL ERROR: #{e.message}"
      Rails.logger.error "[TweetUrlCrawler] Failed to crawl #{url}: #{e.message}\n#{e.backtrace.join("\n")}"
      linked_source.mark_crawl_error!(e.message)
      nil
    rescue => e
      log "      [URL] ERROR: #{e.message}"
      Rails.logger.error "[TweetUrlCrawler] Unexpected error crawling #{url}: #{e.message}\n#{e.backtrace.join("\n")}"
      linked_source.mark_crawl_error!(e.message)
      nil
    end
  end

  # Determine content source type from URL
  # Routes to the correct source_type so UrlContentFetcher.detect_and_route handles it properly.
  # :blog_post is reserved for our own garryslist.org posts synced via BlogPostRagService
  def determine_source_type(url)
    return :pdf_document if PdfUrlDetector.pdf_url?(url)
    return :youtube if YoutubeUrlDetector.youtube_url?(url)
    return :instagram_post if InstagramUrlDetector.instagram_url?(url)
    return :tiktok_video if TiktokUrlDetector.tiktok_url?(url)
    return :threads_post if ThreadsUrlDetector.threads_url?(url)
    :article
  end

  private

  # Resolve short/redirect URLs to their canonical form for dedup lookups
  def resolve_to_canonical(url)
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
    Rails.logger.warn "[TweetUrlCrawler] resolve_to_canonical failed for #{url}: #{e.message}"
    nil
  end

  def log(message)
    if @verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info "[TweetUrlCrawler] #{message}"
  end
end
