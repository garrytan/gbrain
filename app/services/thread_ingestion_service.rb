# Recursive ingestion service for tweets with full context
#
# Architecture (Concurrency v4):
#   STEP 1 (this service): Fast, DB-only ingestion
#     process_post() - Entry point, handles bundle creation + thread detection
#     ingest_tasks() - Content processing only (media flags, URL placeholders, quotes)
#     process_urls() - Creates ContentSource placeholders (crawl_pending), no HTTP
#     process_media() - Sets tweet_media_pending flag in metadata, no HTTP
#
#   STEP 2 (ParallelContentProcessor): Parallel I/O in ProcessJob
#     :crawl       - Articles, PDFs, YouTube via UrlContentFetcher
#     :tweet_media  - Downloads + processes tweet images/videos
#     :video_transcribe, :image_ocr - Downstream media processing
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

  attr_reader :x_api_service, :verbose, :created_bundle, :processed_tweets, :processing_run, :newsroom

  # Use ID to avoid class reloading issues in long-running processes
  def x_account
    @x_account_id ? XAccount.find(@x_account_id) : nil
  end

  # Run a block once per (x_account, active subscribed newsroom). Each
  # invocation gets its own ThreadIngestionService instance scoped to that
  # newsroom — every ContentSource/ContentBundle the inner block creates
  # lands in that newsroom's row space, so GL and RA pipelines stay
  # independent.
  #
  # No silent GL fallback. If the x_account has zero active subscriptions
  # we yield nothing and emit a Sentry warning — silently routing tweets
  # to GL would violate the "totally independent newsrooms" contract and
  # cross-contaminate when a newsroom intentionally deactivates a feed.
  def self.for_each_subscriber(x_account, verbose: false, logger: nil, processing_run: nil)
    newsrooms = x_account.active_newsrooms.to_a
    if newsrooms.empty?
      Sentry.capture_message(
        "ThreadIngestionService: x_account has no active newsroom subscriptions",
        level: :warning,
        extra: { x_account_id: x_account.id, username: x_account.username }
      )
      return
    end
    newsrooms.each do |newsroom|
      service = new(
        x_account,
        verbose: verbose,
        logger: logger,
        processing_run: processing_run,
        newsroom: newsroom
      )
      yield service, newsroom
    end
  end

  # newsroom: required. Every ContentSource and ContentBundle this run
  # creates is scoped to this newsroom. Per-newsroom independent ingestion
  # means callers must explicitly thread the target newsroom — there is no
  # silent fallback to GL.
  def initialize(x_account, verbose: false, logger: nil, processing_run: nil, newsroom:)
    raise ArgumentError, "ThreadIngestionService requires newsroom:" if newsroom.nil?
    @x_account_id = x_account.is_a?(XAccount) ? x_account.id : x_account
    @logger = logger
    @x_api_service = XApiService.new(logger: logger)
    @verbose = verbose
    @processing_run = processing_run
    @newsroom = newsroom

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
    # NOTE: We intentionally skip article.entities.urls — those are inline links
    # within X Article body text, which is already captured by full_text().
    # Crawling dozens of inline article links causes timeouts.
    urls = tweet_data.dig("note_tweet", "entities", "urls") ||
           tweet_data.dig("entities", "urls") ||
           []

    urls.filter_map do |url_entity|
      expanded = url_entity["expanded_url"]

      # If no expanded_url, try to resolve the t.co URL ourselves
      if expanded.blank? && url_entity["url"]&.include?("t.co/")
        expanded = resolve_tco_url_sync(url_entity["url"])
      end

      expanded ||= url_entity["url"]
      next if expanded.blank?

      # Skip all Twitter/X URLs (including x.com/i/article/ — content already in API response)
      begin
        uri = URI.parse(expanded)
        host = uri.host.to_s.downcase
        next if host.include?("twitter.com") || host.include?("x.com") || host.include?("t.co")
      rescue URI::InvalidURIError
        next
      end
      ContentSource.canonicalize_url(expanded)
    end.uniq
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
    is_by_garry = can_create_bundle?(tweet_data)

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
          log "  Repost by @#{x_account.username}: creating bundle with reposted content as root"

          # Create ContentSource for reposted tweet
          reposted_source = create_content_source(reposted_tweet, role: :root, parent: nil)
          if reposted_source
            @processed_tweets[reposted_tweet["id"]] = reposted_source

            # Create bundle with reposted tweet as root
            bundle = create_bundle(reposted_source, bundle_type: determine_bundle_type(reposted_tweet))
            unless bundle
              # Source already bundled elsewhere (cross-account dedup) — skip
              log "  Source already bundled elsewhere, skipping repost processing"
              return source
            end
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
          log "  @#{x_account.username}'s tweet shares existing garryslist.org post: skipping bundle creation"
          # Still process URLs to create TweetLink, but no bundle
          ingest_tasks(tweet_data, source, nil, depth)
          return source
        end

        # Original non-reply tweet from root-eligible account → create bundle
        log "  @#{x_account.username}'s original tweet: creating bundle"
        bundle = create_bundle(source, bundle_type: determine_bundle_type(tweet_data))
        unless bundle
          # Source already bundled elsewhere (cross-account dedup) — skip
          log "  Source already bundled elsewhere, skipping"
          return source
        end
        add_to_bundle(bundle, source, :root)
      else
        # Reply to someone else → NO bundle created
        log "  @#{x_account.username}'s reply: no bundle created"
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

    # Find the existing ContentSource for this post (in the post's newsroom).
    # BlogPostRagService creates ContentSources with the PRIMARY slug URL.
    primary_slug = post.slug
    primary_url = "https://garryslist.org/posts/#{primary_slug}"
    existing_source = ContentSource.find_by_url(primary_url, newsroom: post.newsroom)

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
  # URL handling (PLACEHOLDER mode — creates crawl_pending ContentSources)
  # Actual crawling deferred to ParallelContentProcessor (Step 2)
  # ═══════════════════════════════════════════════════════════════════════════

  def process_urls(tweet_data, source, bundle)
    urls = x_api_service.extract_urls(tweet_data)
    return if urls.empty?

    log "    Creating placeholders for #{urls.length} URLs..."

    urls.each do |url|
      # Dedup within this run
      if @processed_urls[url]
        existing = @processed_urls[url]
        create_tweet_link(source, existing)
        add_to_bundle(bundle, existing, :linked_article) if bundle
        next
      end

      # Special handling for garryslist.org blog post URLs (DB lookup only, no HTTP)
      if (garryslist_source = resolve_garryslist_url(url))
        log "      [URL] GARRYSLIST POST: #{url.truncate(60)}"
        @processed_urls[url] = garryslist_source
        create_tweet_link(source, garryslist_source)
        add_to_bundle(bundle, garryslist_source, :linked_article) if bundle
        next
      end

      # Check DB cache (newsroom-scoped)
      existing = ContentSource.find_by_url(url, newsroom: @newsroom)
      if existing
        log "      [URL] CACHED: #{url.truncate(60)} (CS##{existing.id})"
        @processed_urls[url] = existing
        create_tweet_link(source, existing)
        add_to_bundle(bundle, existing, :linked_article) if bundle
        next
      end

      # Detect type via string matching (no HTTP calls)
      source_type, extra_metadata = detect_url_type(url)

      # YouTube dedup by video_id (different URL forms for same video) — newsroom-scoped.
      if source_type == :youtube_video && extra_metadata["video_id"]
        existing = ContentSource
          .where(source_type: :youtube_video, newsroom_id: @newsroom.id)
          .where("metadata->>'video_id' = ?", extra_metadata["video_id"])
          .first
        if existing
          log "      [URL] YOUTUBE DEDUP: #{url.truncate(60)} -> CS##{existing.id}"
          @processed_urls[url] = existing
          create_tweet_link(source, existing)
          add_to_bundle(bundle, existing, :linked_article) if bundle
          next
        end
      end

      # Create placeholder ContentSource (crawl_pending — Step 2 will crawl it)
      placeholder = create_url_placeholder(url, source_type, extra_metadata, source)
      next unless placeholder

      log "      [URL] PLACEHOLDER: #{source_type} #{url.truncate(60)} (CS##{placeholder.id})"
      @processed_urls[url] = placeholder
      create_tweet_link(source, placeholder)
      add_to_bundle(bundle, placeholder, :linked_article) if bundle
    end
  end

  # Detect URL type via string matching (no HTTP calls)
  def detect_url_type(url)
    if YoutubeUrlDetector.youtube_url?(url)
      video_id = YoutubeUrlDetector.extract_video_id(url)
      [:youtube_video, { "video_id" => video_id }]
    elsif PdfUrlDetector.pdf_url?(url)
      [:pdf_document, {}]
    else
      [:article, {}]
    end
  end

  # Create ContentSource placeholder for deferred processing by ParallelContentProcessor
  def create_url_placeholder(url, source_type, extra_metadata, tweet_source)
    org = OrganizationMatcher.find_for_url(url)
    ContentSource.create!(
      newsroom: @newsroom,
      source_url: url,
      source_type: source_type,
      organization: org,
      crawl_status: :crawl_pending,
      metadata: {
        "linked_from_tweet" => tweet_source.id,
        "crawled_via" => "placeholder_ingestion"
      }.merge(extra_metadata)
    )
  rescue ActiveRecord::RecordNotUnique
    ContentSource.find_by_url(url, newsroom: @newsroom)
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Media handling (DEFERRED — sets flag for ParallelContentProcessor)
  # ═══════════════════════════════════════════════════════════════════════════

  def process_media(tweet_data, source)
    return unless tweet_data["_media_includes"]

    # Skip if already processed (idempotent)
    return if source.content_media.any?

    # Set flag — ParallelContentProcessor will pick this up via tweet_media_safely
    # Media data lives in XPost.raw_api_response (decision 3A — no duplication)
    source.update!(
      metadata: (source.metadata || {}).merge("tweet_media_pending" => true)
    )
    log "    Flagged tweet media for deferred processing (#{tweet_data['_media_includes'].size} items)"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # ContentSource creation
  # ═══════════════════════════════════════════════════════════════════════════

  def create_content_source(tweet_data, role:, parent:)
    tweet_id = tweet_data["id"]
    author_username = tweet_data.dig("author", "username") || "unknown"
    tweet_url = "https://x.com/#{author_username}/status/#{tweet_id}"

    # Check if already exists
    existing = ContentSource.find_by_url(tweet_url, newsroom: @newsroom)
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
      newsroom: @newsroom,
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
        author_profile_image_url: tweet_data.dig("author", "profile_image_url"),
        tweet_type: tweet_type,
        public_metrics: tweet_data["public_metrics"],
        in_reply_to_user_id: tweet_data["in_reply_to_user_id"],
        referenced_tweets: tweet_data["referenced_tweets"]&.map { |r| { type: r["type"], id: r["id"] } },
        entities_urls: tweet_data.dig("note_tweet", "entities", "urls") || tweet_data.dig("entities", "urls"),
        entities_mentions: tweet_data.dig("note_tweet", "entities", "mentions") || tweet_data.dig("entities", "mentions")
      }
    )

    log "    [ContentSource:#{tweet_source.id}] Created tweet @#{author_username}"

    # Download and re-host author avatar on S3
    if tweet_data.dig("author", "profile_image_url").present?
      TweetAuthorAvatarService.download_and_store(
        username: author_username,
        url: tweet_data.dig("author", "profile_image_url"),
        content_source: tweet_source
      )
    end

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
    existing = ContentSource.find_by_url(tweet_url, newsroom: @newsroom)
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
    # Check if this content source is already in ANY bundle (as root, quoted, thread_item, etc.)
    # This prevents cross-account duplicates within the same newsroom: if Garry already
    # bundled Kane's tweet as a quoted item, Kane's pipeline shouldn't create a separate
    # bundle for the same tweet.
    #
    # Newsroom safety: this check is naturally newsroom-scoped because root_source.id
    # is a per-newsroom row. The same tweet ingested by GL and RA produces TWO
    # ContentSource rows with different ids, so each newsroom's pipeline sees only
    # its own bundles here.
    existing_item = ContentBundleItem.find_by(content_source_id: root_source.id)

    if existing_item
      # Source is already in a bundle — skip. Doesn't matter if it's root or quoted,
      # the content is already captured. Creating another bundle is just noise.
      log "  [ContentBundle:#{existing_item.content_bundle_id}] Source already bundled (#{existing_item.role}), skipping"
      @created_bundle = nil
      return nil
    end

    @created_bundle = ContentBundle.create!(
      newsroom: @newsroom,
      root_content_source: root_source,
      bundle_type: bundle_type,
      feed_eligible: true,
      display_headline: root_source.title,
      primary_author: root_source.metadata&.dig("author_username"),
      published_at: root_source.published_at,
      ingesting_x_account: x_account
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

  # Can tweets from this account's sync create content bundles (become root content sources)?
  def can_create_bundle?(tweet_data)
    author = tweet_data.dig("author", "username")
    author == x_account.username && x_account.can_become_root_content_source?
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
