# Recursive ingestion service for tweets with full context
#
# Architecture:
#   process_post() - Entry point, handles bundle creation + thread detection
#   ingest_tasks() - Content processing only (media, URLs, quotes)
#
# Key behaviors:
#   - Reposts: Reposted tweet becomes bundle root (even if mid-thread reply)
#   - Quotes: Full recursive process_post() (can trigger threads)
#   - Thread items: Only ingest_tasks (no bundle creation, no thread check)
#   - Replies: No bundle unless reposted by @garrytan
#
# State tracking prevents duplicates:
#   @processed_tweets     - tweet_id → ContentSource
#   @processed_urls       - url → ContentSource
#   @processed_conversations - Set of conversation_ids
#
class ThreadIngestionService
  # Use constants from AppConstants (config/constants.yml)
  def self.max_thread_tweets
    AppConstants.max_thread_tweets
  end

  def self.max_quote_depth
    AppConstants.max_quote_depth
  end

  def self.max_api_retries
    AppConstants.max_retry_count
  end

  def self.api_delay
    AppConstants.thread_ingestion[:api_delay]
  end

  attr_reader :x_api_service, :verbose, :created_bundle, :processed_tweets, :processing_run

  # Use ID to avoid class reloading issues in long-running processes
  def x_account
    @x_account_id ? XAccount.find(@x_account_id) : nil
  end

  def initialize(x_account, verbose: false, logger: nil, processing_run: nil)
    @x_account_id = x_account.is_a?(XAccount) ? x_account.id : x_account
    @logger = logger
    @x_api_service = XApiService.new(logger: logger)
    @verbose = verbose
    @processing_run = processing_run

    # State tracking (reset per ingestion)
    reset_state!
  end

  # Main entry point: ingest a tweet with full recursive context
  # Returns the ContentSource for the input tweet
  # After calling, check `created_bundle` to get the bundle (especially for reposts)
  def ingest_tweet_with_context(tweet)
    reset_state!
    result = process_post(tweet, bundle: nil, depth: 0)

    # Check bundle completeness after all processing
    if @created_bundle
      @created_bundle.check_completeness!
    end

    result
  end

  # Check if an existing ContentSource needs re-ingestion (incomplete data)
  # Returns hash with :needed, :missing_urls, :missing_media, :reasons
  def self.needs_reingest?(source, tweet_data)
    return { needed: false } unless source && tweet_data

    result = { needed: false, missing_urls: 0, missing_media: 0, reasons: [] }

    # Check URLs
    expected_urls = extract_urls_from_tweet(tweet_data)
    if expected_urls.any?
      crawled_urls = source.outgoing_tweet_links.joins(:linked_content).pluck("content_sources.source_url")
      crawled_canonical = crawled_urls.map { |u| ContentSource.canonicalize_url(u) }
      missing = expected_urls - crawled_canonical
      if missing.any?
        result[:missing_urls] = missing.count
        result[:reasons] << "#{missing.count} URLs not crawled"
        result[:needed] = true
      end
    end

    # Check media
    expected_media_keys = tweet_data.dig("attachments", "media_keys") || []
    if expected_media_keys.any?
      actual_media_count = source.content_media.count
      if actual_media_count < expected_media_keys.count
        result[:missing_media] = expected_media_keys.count - actual_media_count
        result[:reasons] << "#{result[:missing_media]} media items missing"
        result[:needed] = true
      end
    end

    result
  end

  # Extract URLs from tweet data (class method for reuse)
  def self.extract_urls_from_tweet(tweet_data)
    # For articles, URLs use {text: url} format; normalize to standard format
    if (article_urls = tweet_data.dig("article", "entities", "urls"))&.any?
      urls = article_urls.map { |u| { "expanded_url" => u["text"], "url" => u["text"] } }
    else
      urls = tweet_data.dig("note_tweet", "entities", "urls") ||
             tweet_data.dig("entities", "urls") ||
             []
    end

    urls.filter_map do |url_entity|
      expanded = url_entity["expanded_url"]

      # If no expanded_url, try to resolve the t.co URL ourselves
      if expanded.blank? && url_entity["url"]&.include?("t.co/")
        expanded = resolve_tco_url_sync(url_entity["url"])
      end

      expanded ||= url_entity["url"]
      next if expanded.blank?

      # Skip Twitter URLs (including t.co) but allow X article URLs
      begin
        uri = URI.parse(expanded)
        host = uri.host.to_s.downcase
        unless x_article_url?(expanded)
          next if host.include?("twitter.com") || host.include?("x.com") || host.include?("t.co")
        end
      rescue URI::InvalidURIError
        next
      end
      ContentSource.canonicalize_url(expanded)
    end.uniq
  end

  # Check if a URL is an X article URL (should not be filtered out)
  def self.x_article_url?(url)
    uri = URI.parse(url)
    path = uri.path.to_s.downcase
    path.include?("/article/") || path.include?("/i/article/")
  rescue URI::InvalidURIError
    false
  end

  # Resolve a t.co URL by following the redirect (class method)
  def self.resolve_tco_url_sync(tco_url)
    uri = URI.parse(tco_url)
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 5, read_timeout: 5) do |http|
      http.head(uri.request_uri)
    end

    response["location"] if response.is_a?(Net::HTTPRedirection)
  rescue => e
    Rails.logger.warn "[ThreadIngestionService] Failed to resolve #{tco_url}: #{e.message}"
    nil
  end

  private

  def reset_state!
    @processed_tweets = {}        # tweet_id → ContentSource
    @processed_urls = {}          # url → ContentSource
    @processed_conversations = Set.new
    @created_bundle = nil         # The bundle created during ingestion
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # LEVEL 1: Full post processing (bundle creation + thread detection)
  # ═══════════════════════════════════════════════════════════════════════════

  def process_post(tweet_data, bundle:, depth:)
    tweet_id = tweet_data["id"]

    # Already processed? Return cached source
    if @processed_tweets[tweet_id]
      source = @processed_tweets[tweet_id]
      add_to_bundle(bundle, source, role_for(tweet_data, depth)) if bundle && depth > 0
      return source
    end

    log "Processing tweet #{tweet_id}..."

    # Determine tweet characteristics
    is_reply = reply_to_other?(tweet_data)
    is_repost = is_repost?(tweet_data)
    is_by_garry = by_garrytan?(tweet_data)

    # Create ContentSource for this tweet
    source = create_content_source(tweet_data, role: role_for(tweet_data, depth), parent: nil)
    return nil unless source
    @processed_tweets[tweet_id] = source

    # ─────────────────────────────────────────────────────────────────────────
    # Bundle creation logic (only at top level, when bundle is nil)
    # ─────────────────────────────────────────────────────────────────────────

    if bundle.nil? && is_by_garry
      if is_repost
        # REPOST: Create bundle with REPOSTED tweet as root (not Garry's repost)
        reposted_tweet = get_reposted_tweet(tweet_data)
        if reposted_tweet
          log "  Garry reposted: creating bundle with reposted content as root"

          # Create ContentSource for reposted tweet
          reposted_source = create_content_source(reposted_tweet, role: :root, parent: nil)
          if reposted_source
            @processed_tweets[reposted_tweet["id"]] = reposted_source

            # Create bundle with reposted tweet as root
            bundle = create_bundle(reposted_source, bundle_type: determine_bundle_type(reposted_tweet))
            add_to_bundle(bundle, reposted_source, :root)

            # Run ingest tasks on reposted tweet (media, URLs, quotes)
            ingest_tasks(reposted_tweet, reposted_source, bundle, depth)

            # Fetch WHOLE thread for context (reposted tweet may be mid-thread)
            if reposted_tweet["conversation_id"]
              process_thread_for_context(reposted_tweet, reposted_source, bundle)
            end
          end

          # Garry's repost ContentSource exists but is NOT added to bundle
          # (the bundle is about the content Garry is amplifying)
          return source
        end
      elsif !is_reply
        # Check if tweet is just sharing an existing garryslist.org post
        if shares_own_post?(tweet_data)
          log "  Garry's tweet shares existing garryslist.org post: skipping bundle creation"
          # Still process URLs to create TweetLink, but no bundle
          ingest_tasks(tweet_data, source, nil, depth)
          return source
        end

        # Garry's own non-reply tweet → create bundle with this as root
        log "  Garry's original tweet: creating bundle"
        bundle = create_bundle(source, bundle_type: determine_bundle_type(tweet_data))
        add_to_bundle(bundle, source, :root)
      else
        # Garry's own reply to someone else → NO bundle created
        log "  Garry's reply: no bundle created"
      end
    end

    # ─────────────────────────────────────────────────────────────────────────
    # Run ingest tasks (media, URLs, quotes)
    # ─────────────────────────────────────────────────────────────────────────

    ingest_tasks(tweet_data, source, bundle, depth)

    # ─────────────────────────────────────────────────────────────────────────
    # Thread handling (only at top level for non-reply tweets)
    # ─────────────────────────────────────────────────────────────────────────

    if bundle && !is_reply && thread_root?(tweet_data) && !@processed_conversations.include?(tweet_data["conversation_id"])
      process_thread(tweet_data, source, bundle)
    end

    # Add to bundle if we're processing a nested tweet (quote/repost at depth > 0)
    if bundle && depth > 0
      add_to_bundle(bundle, source, role_for(tweet_data, depth))
    end

    source
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # LEVEL 2: Content processing only (no bundle creation, no thread check)
  # ═══════════════════════════════════════════════════════════════════════════

  def ingest_tasks(tweet_data, source, bundle, depth)
    # 1. Images → download, rehost, OCR
    process_media(tweet_data, source)

    # 2. URLs → Firecrawl, download images, OCR (INLINE, not batched)
    process_urls(tweet_data, source, bundle)

    # 3. Quote tweets → RECURSIVE process_post()
    if depth < self.class.max_quote_depth
      process_quote_tweet(tweet_data, bundle, depth)
    end

    # 4. Tweet links in text that X API missed (t.co → x.com/twitter.com tweets)
    # X's API sometimes fails to recognize tweet links as quote tweets
    if depth < self.class.max_quote_depth
      process_text_tweet_links(tweet_data, bundle, depth)
    end

    # Note: Reposts handled at process_post() level, not here
    # (Garry's reposts trigger bundle creation with reposted tweet as root)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Thread handling
  # ═══════════════════════════════════════════════════════════════════════════

  # Process thread when the entry tweet IS the thread root
  def process_thread(tweet_data, root_source, bundle)
    conv_id = tweet_data["conversation_id"]
    return 0 if conv_id.blank?

    @processed_conversations.add(conv_id)
    author_id = tweet_data["author_id"]

    log "  Fetching thread #{conv_id}..."
    thread_tweets = fetch_thread(conv_id, author_id)
    return 0 if thread_tweets.empty?

    log "    Found #{thread_tweets.count} tweets in thread"

    count = 0
    thread_tweets.each_with_index do |thread_tweet, index|
      next if thread_tweet["id"] == tweet_data["id"]  # Skip root
      next if @processed_tweets[thread_tweet["id"]]   # Already processed

      # Create ContentSource for thread item
      thread_source = create_content_source(thread_tweet, role: :thread_item, parent: nil)
      next unless thread_source
      @processed_tweets[thread_tweet["id"]] = thread_source

      # Update thread position
      thread_source.update!(thread_position: index + 1)

      # Run ONLY ingest_tasks (NOT full process_post)
      # This means: no bundle creation, no thread-of-thread check
      ingest_tasks(thread_tweet, thread_source, bundle, 0)

      # Add to bundle
      add_to_bundle(bundle, thread_source, :thread_item)
      count += 1
    end

    # Update root's thread position
    root_source.update!(thread_position: 1) if root_source

    count
  end

  # Fetch WHOLE thread for context (used when reposted tweet may be mid-thread)
  # Entry tweet stays as bundle root, but we get all other thread items for context
  def process_thread_for_context(tweet_data, root_source, bundle)
    conv_id = tweet_data["conversation_id"]
    return 0 if conv_id.blank?
    return 0 if @processed_conversations.include?(conv_id)

    @processed_conversations.add(conv_id)
    author_id = tweet_data["author_id"]

    log "  Fetching thread context for #{conv_id}..."
    thread_tweets = fetch_thread(conv_id, author_id)
    return 0 if thread_tweets.empty?

    log "    Found #{thread_tweets.count} tweets in thread"

    # Determine root tweet's position in the thread
    root_position = thread_tweets.index { |t| t["id"] == tweet_data["id"] }
    root_source.update!(thread_position: root_position + 1) if root_position && root_source

    count = 0
    thread_tweets.each_with_index do |thread_tweet, index|
      next if thread_tweet["id"] == tweet_data["id"]  # Skip entry tweet (already root)
      next if @processed_tweets[thread_tweet["id"]]   # Already processed

      thread_source = create_content_source(thread_tweet, role: :thread_context, parent: nil)
      next unless thread_source
      @processed_tweets[thread_tweet["id"]] = thread_source

      # Update thread position
      thread_source.update!(thread_position: index + 1)

      # Run ingest tasks on all thread items
      ingest_tasks(thread_tweet, thread_source, bundle, 0)

      # Add to bundle as context (not root, even if chronologically earlier)
      add_to_bundle(bundle, thread_source, :thread_context)
      count += 1
    end

    count
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Quote tweet handling
  # ═══════════════════════════════════════════════════════════════════════════

  def process_quote_tweet(tweet_data, bundle, depth)
    quoted_refs = tweet_data["referenced_tweets"]&.select { |r| r["type"] == "quoted" }
    return 0 if quoted_refs.blank?

    count = 0
    quoted_refs.each do |ref|
      expansion_data = ref["tweet"]

      # Get or create XPost - always use its raw_api_response for complete data
      # (expansion data may not include _media_includes needed for media processing)
      if expansion_data.present?
        xpost = XPost.retrieve_from_data(expansion_data)
      elsif ref["id"].present?
        log "    Fetching quoted tweet #{ref['id']} (expansion missing)"
        xpost = XPost.retrieve(ref["id"])
      else
        next
      end

      next unless xpost

      # Use XPost's full data which includes _media_includes for media processing
      quoted_tweet = xpost.raw_api_response
      next unless quoted_tweet
      next if @processed_tweets[quoted_tweet["id"]]

      log "    Processing quoted tweet #{quoted_tweet['id']}"

      # RECURSIVE: full process_post (can trigger its own thread)
      quoted_source = process_post(quoted_tweet, bundle: bundle, depth: depth + 1)
      count += 1 if quoted_source
    end

    count
  end

  # Process tweet URLs in text that X's API missed
  # X sometimes fails to recognize tweet links as quote tweets, returning no
  # referenced_tweets entry and no entities.urls expansion. This method scans
  # the raw text for t.co URLs, resolves them, and processes any that point
  # to tweets as if they were quote tweets.
  def process_text_tweet_links(tweet_data, bundle, depth)
    text = tweet_data["text"] || ""

    # Extract t.co URLs from text
    tco_urls = text.scan(%r{https://t\.co/\w+})
    return 0 if tco_urls.empty?

    # Get URLs that X API already knows about (to avoid duplicates)
    known_urls = Set.new
    tweet_data.dig("entities", "urls")&.each do |url_entity|
      known_urls << url_entity["url"]
      known_urls << url_entity["expanded_url"] if url_entity["expanded_url"]
    end

    # Get tweet IDs already processed via referenced_tweets
    known_tweet_ids = Set.new
    tweet_data["referenced_tweets"]&.each do |ref|
      known_tweet_ids << ref["id"]
    end

    count = 0
    tco_urls.each do |tco_url|
      # Skip if X API already expanded this URL
      next if known_urls.include?(tco_url)

      # Resolve t.co URL to see where it points
      expanded_url = resolve_tco_url(tco_url)
      next unless expanded_url

      # Check if it's a tweet URL
      tweet_id = extract_tweet_id_from_url(expanded_url)
      next unless tweet_id

      # Skip if already processed via referenced_tweets
      next if known_tweet_ids.include?(tweet_id)
      next if @processed_tweets[tweet_id]

      log "    Found unrecognized tweet link: #{expanded_url}"

      # Fetch and process like a quote tweet
      xpost = XPost.retrieve(tweet_id)
      next unless xpost

      linked_tweet = xpost.raw_api_response
      next unless linked_tweet

      log "    Processing linked tweet #{tweet_id} (X API missed this)"

      # RECURSIVE: full process_post (can trigger its own thread)
      linked_source = process_post(linked_tweet, bundle: bundle, depth: depth + 1)
      count += 1 if linked_source
    end

    count
  end

  # Resolve a t.co URL by following redirects
  def resolve_tco_url(tco_url)
    uri = URI.parse(tco_url)
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true, open_timeout: 5, read_timeout: 5) do |http|
      http.head(uri.request_uri)
    end

    # Follow redirect
    if response.is_a?(Net::HTTPRedirection)
      return response["location"]
    end

    nil
  rescue => e
    log "    Failed to resolve #{tco_url}: #{e.message}"
    nil
  end

  # Extract tweet ID from x.com or twitter.com URL
  def extract_tweet_id_from_url(url)
    return nil unless url

    # Match x.com/username/status/ID or twitter.com/username/status/ID
    if url =~ %r{(?:x\.com|twitter\.com)/\w+/status/(\d+)}
      return $1
    end

    nil
  end

  # Check if a tweet is primarily sharing an existing garryslist.org post
  # Returns true if the tweet contains a garryslist.org URL that resolves to an existing post
  def shares_own_post?(tweet_data)
    urls = x_api_service.extract_urls(tweet_data)
    return false if urls.empty?

    urls.any? { |url| garryslist_post_url?(url) }
  end

  # Check if a URL is a garryslist.org post URL that resolves to an existing post
  def garryslist_post_url?(url)
    return false unless url

    uri = URI.parse(url)
    host = uri.host&.downcase
    return false unless host&.include?("garryslist.org")

    # Must be a /posts/ path
    path = uri.path
    return false unless path =~ %r{^/posts/([^/]+)/?$}
    slug = $1

    # Must resolve to an existing post
    Post.find_by_slug(slug).present?
  rescue URI::InvalidURIError
    false
  end

  # Resolve a garryslist.org post URL to its ContentSource
  # Handles both primary and non-primary permaslugs
  def resolve_garryslist_url(url)
    return nil unless url

    # Parse the URL and check if it's a garryslist.org post
    uri = URI.parse(url)
    host = uri.host&.downcase
    return nil unless host&.include?("garryslist.org")

    # Extract slug from path: /posts/some-slug or /posts/some-slug/
    path = uri.path
    return nil unless path =~ %r{^/posts/([^/]+)/?$}
    slug = $1

    # Look up the post by any permaslug (including non-primary ones)
    post = Post.find_by_slug(slug)
    return nil unless post

    # Find the existing ContentSource for this post
    # BlogPostRagService creates ContentSources with the PRIMARY slug URL
    primary_slug = post.slug
    primary_url = "https://garryslist.org/posts/#{primary_slug}"
    existing_source = ContentSource.find_by_url(primary_url)

    if existing_source
      log "      [GARRYSLIST] Found existing ContentSource ##{existing_source.id} for Post ##{post.id}"
      if slug != primary_slug
        log "      [GARRYSLIST] Resolved non-primary slug '#{slug}' -> '#{primary_slug}'"
      end
      return existing_source
    end

    # No existing ContentSource - this shouldn't happen for published posts
    # since BlogPostRagService should have created one, but handle gracefully
    log "      [GARRYSLIST] Post ##{post.id} found but no ContentSource exists"
    nil
  rescue URI::InvalidURIError
    nil
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # URL handling (INLINE during recursion)
  # ═══════════════════════════════════════════════════════════════════════════

  def process_urls(tweet_data, source, bundle)
    urls = x_api_service.extract_urls(tweet_data)
    return if urls.empty?

    log "    Processing #{urls.length} URLs..."

    urls.each do |url|
      # Already processed?
      if @processed_urls[url]
        existing = @processed_urls[url]
        create_tweet_link(source, existing)
        add_to_bundle(bundle, existing, :linked_article) if bundle
        next
      end

      # Check for YouTube URLs first (deduplicate by video_id, not URL)
      if YoutubeUrlDetector.youtube_url?(url)
        youtube_source = UrlContentFetcher.fetch(url, verbose: @verbose)
        if youtube_source
          @processed_urls[url] = youtube_source
          create_tweet_link(source, youtube_source)
          add_to_bundle(bundle, youtube_source, :linked_article) if bundle
          # Note: Chunking handled automatically by Chunkable concern after_commit

          log "      [URL] YouTube: #{youtube_source.youtube_video_id} (CS##{youtube_source.id})"
        end
        next
      end

      # Check for PDF URLs
      if PdfUrlDetector.pdf_url?(url)
        article = process_pdf_url(url, source)
        if article
          @processed_urls[url] = article
          add_to_bundle(bundle, article, :linked_article) if bundle
        end
        next
      end

      # Crawl the URL (articles)
      article = crawl_url(url, source)
      next unless article

      @processed_urls[url] = article
      add_to_bundle(bundle, article, :linked_article) if bundle
    end
  end

  # Process PDF URL - creates ContentSource with pdf_document type
  def process_pdf_url(url, tweet_source)
    log "      [URL] PDF DETECTED: #{url.truncate(60)}"

    # Check cache first
    existing = ContentSource.find_by_url(url)
    if existing && !existing.crawl_crawl_error?
      log "      [URL] PDF CACHED: #{url.truncate(60)}"
      create_tweet_link(tweet_source, existing)
      return existing
    end

    # Create ContentSource with source_type: pdf_document
    org = OrganizationMatcher.find_for_url(url)
    begin
      pdf_source = existing || ContentSource.create!(
        source_url: url,
        source_type: :pdf_document,
        organization: org,
        crawl_status: :crawl_pending,
        metadata: {
          linked_from_tweet: tweet_source.id,
          crawled_via: "recursive_ingestion"
        }
      )
    rescue ActiveRecord::RecordNotUnique
      pdf_source = ContentSource.find_by_url(url)
      return pdf_source if pdf_source && !pdf_source.crawl_crawl_error?
      return nil unless pdf_source
    end

    # Extract text + charts via Mistral OCR
    with_outcome("pdf_extraction", service_name: "mistral_ocr", target_url: url, content_source: pdf_source) do
      PdfExtractionService.new(pdf_source, verbose: @verbose).extract!
    end

    # Host PDF in S3 for permanence
    PdfHostingService.new(pdf_source, verbose: @verbose).host!
    # Note: Chunking handled automatically by Chunkable concern after_commit

    create_tweet_link(tweet_source, pdf_source)

    log "      [URL] PDF CREATED [ContentSource:#{pdf_source.id}]: #{pdf_source.title&.truncate(40) || 'untitled'}"

    pdf_source
  rescue => e
    log "      [URL] PDF ERROR: #{e.message}"
    pdf_source&.mark_crawl_error!(e.message)
    nil
  end

  def crawl_url(url, tweet_source)
    # Special handling for garryslist.org blog post URLs
    # These may use non-primary slugs, so we need to resolve to the actual Post
    if (garryslist_source = resolve_garryslist_url(url))
      log "      [URL] GARRYSLIST POST: #{url.truncate(60)}"
      create_tweet_link(tweet_source, garryslist_source)
      return garryslist_source
    end

    # Check if we already have this URL
    existing_source = ContentSource.find_by_url(url)

    if existing_source
      # If it errored before, check if retriable
      if existing_source.crawl_crawl_error?
        if existing_source.crawl_retriable?
          log "      [URL] RETRYING: #{url.truncate(60)}"
          # Fall through to try again
        else
          log "      [URL] FAILED PERMANENTLY: #{url.truncate(60)}"
          return nil
        end
      else
        log "      [URL] CACHED: #{url.truncate(60)}"
        create_tweet_link(tweet_source, existing_source)

        # Process body images if never done (backfill for old articles)
        # Atomic claim: only one concurrent job processes body images
        if existing_source.raw_content.present?
          rows = ContentSource.where(id: existing_source.id, body_images_processed_at: nil)
            .update_all(body_images_processed_at: Time.current)
          if rows > 0
            begin
              ContentMediaProcessor.process(existing_source, verbose: @verbose)
            rescue ActiveRecord::RecordNotUnique
              log "      [URL] Media already processed by another job"
            end
          end
        end

        return existing_source
      end
    end

    log "      [URL] CRAWLING: #{url.truncate(60)}"

    # Create or find placeholder ContentSource to track crawl status
    org = OrganizationMatcher.find_for_url(url)
    begin
      linked_source = existing_source || ContentSource.create!(
        source_url: url,
        source_type: determine_source_type(url),
        organization: org,
        crawl_status: :crawling,
        metadata: {
          linked_from_tweet: tweet_source.id,
          crawled_via: "recursive_ingestion"
        }
      )
    rescue ActiveRecord::RecordNotUnique
      # Race condition: another job created this ContentSource.
      linked_source = ContentSource.find_by_url(url)
      return linked_source if linked_source && !linked_source.crawl_crawl_error?
      return nil unless linked_source
    end
    linked_source.mark_crawling!

    begin
      # Delegate to UrlContentFetcher for actual fetching (handles redirects to YouTube/PDF)
      fetched_source = with_outcome("url_fetch", service_name: "firecrawl", target_url: url, content_source: linked_source) do
        fetcher = UrlContentFetcher.new(url, source: linked_source, verbose: @verbose)
        fetcher.fetch
      end

      unless fetched_source&.raw_content.present?
        log "      [URL] NO CONTENT: #{url.truncate(60)}"
        linked_source.mark_crawl_error!("No content returned") unless linked_source.crawl_crawl_error?
        return nil
      end

      # If UrlContentFetcher created a different source (e.g., redirect to YouTube),
      # use that instead and clean up our placeholder
      if fetched_source.id != linked_source.id
        log "      [URL] REDIRECTED TO: #{fetched_source.source_type} [ContentSource:#{fetched_source.id}]"
        linked_source.destroy! if linked_source.persisted? && linked_source.raw_content.blank?
        linked_source = fetched_source
      end

      log "      [URL] CREATED [ContentSource:#{linked_source.id}]: #{linked_source.title&.truncate(40) || 'untitled'} (#{linked_source.raw_content.length} chars)"

      # Tweet-specific post-processing (not in UrlContentFetcher)
      # YouTube sources already have thumbnail processing done
      unless linked_source.youtube_video?
        ContentIngestionService.new(linked_source).ingest

        # Download og:image and body images, run OCR
        with_outcome("media_processing", service_name: "content_media_processor", target_url: url, content_source: linked_source) do
          ContentMediaProcessor.process(linked_source, verbose: @verbose)
        end
        linked_source.update!(body_images_processed_at: Time.current)
      end

      create_tweet_link(tweet_source, linked_source)
      AffinityScoreAgent.new(linked_source).score! unless linked_source.youtube_video?

      linked_source
    rescue FirecrawlService::Error => e
      log "      [URL] FIRECRAWL ERROR: #{e.message}"
      # Transient external service error - don't report to Sentry (tracked in content_source.last_error)
      linked_source.mark_crawl_error!(e.message, metadata: HttpErrorMetadata.from_firecrawl(
        firecrawl_response: { "success" => false, "error" => e.message },
        request_url: url
      ))
      nil
    rescue => e
      log "      [URL] ERROR: #{e.message}"
      Sentry.capture_exception(e, level: :warning, extra: { url: url })
      Rails.logger.error "[ThreadIngestion] Unexpected error crawling #{url}: #{e.message}"
      linked_source.mark_crawl_error!(e.message, metadata: HttpErrorMetadata.build(
        exception: e,
        request_url: url
      ))
      nil
    end
  end

  # Determine source type for external URLs
  # All external crawled content should be :article (not :blog_post)
  # :blog_post is reserved for our own garryslist.org posts synced via BlogPostRagService
  def determine_source_type(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    if host.include?("substack.com")
      :article
    elsif host.include?("sfstandard.com") || host.include?("sfexaminer.com") ||
          host.include?("sfchronicle.com") || host.include?("missionlocal.org")
      :article
    else
      :article  # External URLs default to article, not blog_post
    end
  rescue URI::InvalidURIError
    :article  # Default to article on parse error
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Media handling
  # ═══════════════════════════════════════════════════════════════════════════

  def process_media(tweet_data, source)
    return unless tweet_data["_media_includes"]

    # Skip if already processed
    return if source.content_media.any?

    with_outcome("tweet_media_processing", service_name: "content_media_processor", target_url: source.source_url, content_source: source) do
      ContentMediaProcessor.process(source, context: {
        x_api_media: tweet_data["_media_includes"],
        tweet_data: tweet_data
      }, verbose: @verbose)
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ContentSource creation
  # ═══════════════════════════════════════════════════════════════════════════

  def create_content_source(tweet_data, role:, parent:)
    tweet_id = tweet_data["id"]
    author_username = tweet_data.dig("author", "username") || "unknown"
    tweet_url = "https://x.com/#{author_username}/status/#{tweet_id}"

    # Check if already exists
    existing = ContentSource.find_by_url(tweet_url)
    if existing
      update_thread_info(existing, tweet_data, role, parent)
      return existing
    end

    # Determine tweet type
    tweet_type = determine_tweet_type(tweet_data)

    # Build content from tweet
    content = build_tweet_content(tweet_data, tweet_type)

    # Determine organization
    org = if author_username == x_account.username
      x_account.organization
    else
      nil
    end

    # Create ContentSource
    tweet_source = ContentSource.create!(
      source_url: tweet_url,
      source_type: :tweet,
      title: tweet_data.dig("article", "title").presence || "Tweet by @#{author_username}",
      author: tweet_data.dig("author", "name") || author_username,
      raw_content: content,
      published_at: tweet_data["created_at"] ? Time.parse(tweet_data["created_at"]) : nil,
      organization: org,
      conversation_id: tweet_data["conversation_id"],
      in_reply_to_tweet_id: extract_reply_to_id(tweet_data),
      thread_position: nil,
      parent_content_source: parent,
      relationship_type: role.to_s,
      metadata: {
        tweet_id: tweet_id,
        author_id: tweet_data["author_id"],
        author_username: author_username,
        author_name: tweet_data.dig("author", "name"),
        author_bio: tweet_data.dig("author", "description"),
        author_followers: tweet_data.dig("author", "public_metrics", "followers_count"),
        author_verified: tweet_data.dig("author", "verified"),
        tweet_type: tweet_type,
        public_metrics: tweet_data["public_metrics"],
        in_reply_to_user_id: tweet_data["in_reply_to_user_id"],
        referenced_tweets: tweet_data["referenced_tweets"]&.map { |r| { type: r["type"], id: r["id"] } }
      }
    )

    log "    [ContentSource:#{tweet_source.id}] Created tweet @#{author_username}"

    # Cache to XPost
    XPost.retrieve_from_data(tweet_data)

    # Ingest content chunks
    ContentIngestionService.new(tweet_source).ingest

    # Score if it's Garry's original content
    if tweet_type == :original && author_username == "garrytan"
      AffinityScoreAgent.new(tweet_source).score!
    end

    tweet_source
  rescue ActiveRecord::RecordNotUnique => e
    # Expected race condition: another job created the same ContentSource.
    # Find and return the existing record.
    existing = ContentSource.find_by_url(tweet_url)
    if existing
      log "    [ContentSource] Race: found existing #{existing.id} for tweet #{tweet_id}"
      @processed_tweets[tweet_id] = existing
      existing
    else
      # RecordNotUnique but can't find the record - this IS a bug, report it
      Sentry.capture_exception(e, extra: { tweet_id: tweet_id, tweet_url: tweet_url })
      nil
    end
  rescue => e
    Sentry.capture_exception(e, level: :warning, extra: { tweet_id: tweet_id })
    Rails.logger.error "[ThreadIngestion] Failed to create source for tweet #{tweet_id}: #{e.message}"
    Rails.logger.error e.backtrace.join("\n")
    nil
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Bundle management
  # ═══════════════════════════════════════════════════════════════════════════

  def create_bundle(root_source, bundle_type:)
    # Check if bundle already exists
    existing = ContentBundle.joins(:content_bundle_items)
      .where(content_bundle_items: { content_source_id: root_source.id, role: :root })
      .first

    if existing
      log "  [ContentBundle:#{existing.id}] Found existing"
      @created_bundle = existing
      return existing
    end

    @created_bundle = ContentBundle.create!(
      root_content_source: root_source,
      bundle_type: bundle_type,
      feed_eligible: true,
      display_headline: root_source.title,
      primary_author: root_source.metadata&.dig("author_username"),
      published_at: root_source.published_at
    )

    log "  [ContentBundle:#{@created_bundle.id}] Created (#{bundle_type})"
    @created_bundle
  end

  def add_to_bundle(bundle, source, role)
    return unless bundle && source

    # Don't add duplicates
    return if bundle.content_bundle_items.exists?(content_source_id: source.id)

    position = bundle.content_bundle_items.maximum(:position).to_i + 1
    ContentBundleItem.create!(
      content_bundle: bundle,
      content_source: source,
      position: position,
      role: role
    )
  rescue ActiveRecord::RecordNotUnique
    # Race condition: another job already added this source to the bundle.
    # Safe to ignore - the record already exists.
    log "    [BundleItem] Race: source #{source.id} already in bundle #{bundle.id}"
  end

  def determine_bundle_type(tweet_data)
    has_thread = tweet_data["conversation_id"].present?
    has_quoted = tweet_data["referenced_tweets"]&.any? { |r| r["type"] == "quoted" }
    has_reposted = tweet_data["referenced_tweets"]&.any? { |r| r["type"] == "retweeted" }

    if has_quoted && has_thread
      :quote_thread
    elsif has_reposted && has_thread
      :repost_thread
    elsif has_thread
      :thread
    elsif has_quoted
      :quote_thread
    elsif has_reposted
      :repost
    else
      :single
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Helper methods
  # ═══════════════════════════════════════════════════════════════════════════

  def by_garrytan?(tweet_data)
    author = tweet_data.dig("author", "username")
    author == "garrytan" || author == x_account.username
  end

  def is_repost?(tweet_data)
    tweet_data["referenced_tweets"]&.any? { |r| r["type"] == "retweeted" }
  end

  def get_reposted_tweet(tweet_data)
    repost_ref = tweet_data["referenced_tweets"]&.find { |r| r["type"] == "retweeted" }
    return nil unless repost_ref

    expansion_data = repost_ref["tweet"]

    # Get or create XPost - always use its raw_api_response for complete data
    # (expansion data may not include _media_includes needed for media processing)
    if expansion_data.present?
      xpost = XPost.retrieve_from_data(expansion_data)
    elsif repost_ref["id"].present?
      log "    Fetching reposted tweet #{repost_ref['id']} (expansion missing)"
      xpost = XPost.retrieve(repost_ref["id"])
    else
      return nil
    end

    xpost&.raw_api_response
  end

  def reply_to_other?(tweet_data)
    in_reply_to_user = tweet_data["in_reply_to_user_id"]
    author_id = tweet_data["author_id"]

    # Reply to someone other than themselves
    in_reply_to_user.present? && in_reply_to_user != author_id
  end

  def thread_root?(tweet_data)
    # A tweet might be a thread root if:
    # - It has a conversation_id
    # - It's either not a reply, or it's a self-reply (continuing their own thread)
    return false unless tweet_data["conversation_id"].present?

    in_reply_to_user = tweet_data["in_reply_to_user_id"]
    author_id = tweet_data["author_id"]

    # Not a reply, or replying to self
    in_reply_to_user.nil? || in_reply_to_user == author_id
  end

  def role_for(tweet_data, depth)
    return :root if depth == 0

    # Check for quoted reference
    if tweet_data["referenced_tweets"]&.any? { |r| r["type"] == "quoted" }
      :quoted
    elsif tweet_data["referenced_tweets"]&.any? { |r| r["type"] == "retweeted" }
      :reposted
    else
      :quoted  # Default for nested tweets
    end
  end

  def extract_reply_to_id(tweet_data)
    replied_to = tweet_data["referenced_tweets"]&.find { |r| r["type"] == "replied_to" }
    replied_to&.dig("id")
  end

  def determine_tweet_type(tweet_data)
    referenced = tweet_data["referenced_tweets"]
    return :original if referenced.blank?

    ref_types = referenced.map { |r| r["type"] }

    if ref_types.include?("retweeted")
      :retweet
    elsif ref_types.include?("quoted")
      :quote
    elsif ref_types.include?("replied_to")
      :reply
    else
      :original
    end
  end

  def build_tweet_content(tweet_data, tweet_type)
    parts = []
    parts << x_api_service.full_text(tweet_data)

    if tweet_type == :quote && tweet_data["referenced_tweets"]
      quoted = tweet_data["referenced_tweets"].find { |r| r["type"] == "quoted" }
      if quoted && quoted["tweet"]
        quoted_author = quoted.dig("tweet", "author", "username") || "unknown"
        quoted_text = x_api_service.full_text(quoted["tweet"])
        parts << "\n\n[Quoting @#{quoted_author}]:\n#{quoted_text}"
      end
    elsif tweet_type == :retweet && tweet_data["referenced_tweets"]
      retweeted = tweet_data["referenced_tweets"].find { |r| r["type"] == "retweeted" }
      if retweeted && retweeted["tweet"]
        rt_author = retweeted.dig("tweet", "author", "username") || "unknown"
        rt_text = x_api_service.full_text(retweeted["tweet"])
        parts << "\n\n[Reposted from @#{rt_author}]:\n#{rt_text}"
      end
    end

    parts.join
  end

  def update_thread_info(source, tweet_data, role, parent)
    updates = {}
    updates[:conversation_id] = tweet_data["conversation_id"] if tweet_data["conversation_id"] && source.conversation_id.blank?
    updates[:parent_content_source_id] = parent.id if parent && source.parent_content_source_id.blank?
    updates[:relationship_type] = role.to_s if source.relationship_type.blank?

    source.update!(updates) if updates.any?
  end

  def fetch_thread(conversation_id, author_id, retries: 0)
    thread_tweets = with_outcome("x_api_fetch_thread", service_name: "x_api", target_url: "conversation:#{conversation_id}") do
      x_api_service.fetch_thread(
        conversation_id,
        author_id: author_id,
        max_results: self.class.max_thread_tweets
      )
    end
    sleep(self.class.api_delay)  # Rate limit: don't hammer the API

    # Cache all thread tweets to XPost
    thread_tweets.each do |tweet_data|
      XPost.retrieve_from_data(tweet_data)
    end

    # Sort chronologically (oldest first for thread order)
    thread_tweets.sort_by { |t| Time.parse(t["created_at"]) rescue Time.at(0) }
  rescue XApiService::ApiError => e
    if e.message.include?("Rate limited") && retries < self.class.max_api_retries
      wait_time = parse_rate_limit_reset(e)
      log "    Rate limited. Waiting #{wait_time}s for reset..."
      sleep(wait_time)
      fetch_thread(conversation_id, author_id, retries: retries + 1)
    else
      # X API error (non-rate-limit) - transient, don't report to Sentry
      log "    ERROR fetching thread: #{e.message}"
      []
    end
  end

  def create_tweet_link(tweet_source, linked_source)
    TweetLinkCreator.new(x_account: x_account).create(tweet_source, linked_source)
  end

  def parse_rate_limit_reset(error)
    if error.message =~ /Reset at: (\d+)/
      reset_timestamp = $1.to_i
      wait_seconds = reset_timestamp - Time.now.to_i
      return [wait_seconds + 2, 5].max
    end

    if error.respond_to?(:response) && error.response
      reset_header = error.response["x-rate-limit-reset"]
      if reset_header
        reset_timestamp = reset_header.to_i
        wait_seconds = reset_timestamp - Time.now.to_i
        return [wait_seconds + 2, 5].max
      end
    end

    60  # Fallback
  end

  def log(message)
    if @verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info "[ThreadIngestion] #{message}"
  end

  # Record a timed operation to ProcessingOutcome (for admin visibility)
  # Returns the result of the block
  def with_outcome(operation_type, service_name:, target_url: nil, content_source: nil)
    return yield unless @processing_run

    start_time = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    begin
      result = yield
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

      @processing_run.outcomes.create!(
        operation_type: operation_type,
        service_name: service_name,
        target_url: target_url&.truncate(200),
        content_source: content_source,
        status: "success",
        outcome: "success",
        duration_ms: duration_ms,
        started_at: Time.current - (duration_ms / 1000.0).seconds,
        completed_at: Time.current
      )
      result
    rescue => e
      duration_ms = ((Process.clock_gettime(Process::CLOCK_MONOTONIC) - start_time) * 1000).round(1)

      @processing_run.outcomes.create!(
        operation_type: operation_type,
        service_name: service_name,
        target_url: target_url&.truncate(200),
        content_source: content_source,
        status: "failed",
        outcome: "api_error",
        duration_ms: duration_ms,
        error_class: e.class.name,
        error_message: e.message.truncate(500),
        started_at: Time.current - (duration_ms / 1000.0).seconds,
        completed_at: Time.current
      )
      raise
    end
  end
end
