class ThreadIngestionService
  MAX_THREAD_TWEETS = 20
  MAX_QUOTE_DEPTH = 3
  MAX_API_RETRIES = 3
  API_DELAY = 1.0  # seconds between API calls (3,500/hr = ~1/sec)

  attr_reader :x_account, :x_api_service, :processed_tweet_ids

  def initialize(x_account, verbose: false)
    @x_account = x_account
    @x_api_service = XApiService.new
    @processed_tweet_ids = Set.new
    @urls_to_crawl = []
    @verbose = verbose
  end

  # Main entry point: ingest a tweet with full context
  def ingest_tweet_with_context(tweet)
    tweet_id = tweet["id"]
    return nil if processed_tweet_ids.include?(tweet_id)

    # Reset URL list for each new tweet (prevents accumulation across calls)
    @urls_to_crawl = []

    log "    Processing tweet #{tweet_id}..."

    # 1. Process the primary tweet
    primary_source = process_single_tweet(tweet, role: :root, parent: nil)
    return nil unless primary_source

    # 2. Process quoted tweets (recursive)
    quoted_count = process_quoted_tweets(tweet, primary_source, depth: 0)
    log "      Quoted tweets: #{quoted_count}" if quoted_count > 0

    # 2b. Process reposts - create source for original tweet and link
    repost_count = process_reposts(tweet, primary_source)
    log "      Reposted tweets: #{repost_count}" if repost_count > 0

    # 3. If primary tweet is part of a thread, fetch the full thread
    if tweet["conversation_id"] && is_thread_starter_or_continuation?(tweet)
      thread_count = fetch_and_process_thread(tweet["conversation_id"], tweet["author_id"], primary_source)
      log "      Thread tweets: #{thread_count}" if thread_count.to_i > 0
    end

    # 4. Crawl all accumulated URLs
    if @urls_to_crawl.any?
      log "      Crawling #{@urls_to_crawl.length} URLs..."
      crawl_all_urls(primary_source)
    end

    # 5. Build the content bundle
    bundle = ContentBundleBuilder.new(primary_source).build
    log "      Bundle: #{bundle&.bundle_type || 'none'}"

    primary_source
  end

  private

  def process_single_tweet(tweet, role:, parent:)
    tweet_id = tweet["id"]
    return nil if processed_tweet_ids.include?(tweet_id)

    processed_tweet_ids.add(tweet_id)

    author_username = tweet.dig("author", "username") || "unknown"
    tweet_url = "https://x.com/#{author_username}/status/#{tweet_id}"

    # Check if we already have this tweet
    existing = ContentSource.find_by_url(tweet_url)
    if existing
      # Update with thread info if needed
      update_thread_info(existing, tweet, role, parent)
      collect_urls_from_tweet(tweet, existing)

      # Process media if missing (idempotent - skips if already has media)
      if existing.content_media.empty? && tweet["_media_includes"]
        ContentMediaProcessor.process(existing, context: {
          x_api_media: tweet["_media_includes"],
          tweet_data: tweet
        }, verbose: @verbose)
      end

      return existing
    end

    # Determine tweet type
    tweet_type = determine_tweet_type(tweet)

    # Build content from tweet
    content = build_tweet_content(tweet, tweet_type)

    # Determine organization
    org = if author_username == x_account.username
      x_account.organization
    else
      nil
    end

    # Create ContentSource for the tweet
    tweet_source = ContentSource.create!(
      source_url: tweet_url,
      source_type: :tweet,
      title: "Tweet by @#{author_username}",
      author: tweet.dig("author", "name") || author_username,
      raw_content: content,
      published_at: tweet["created_at"] ? Time.parse(tweet["created_at"]) : nil,
      organization: org,
      conversation_id: tweet["conversation_id"],
      in_reply_to_tweet_id: extract_reply_to_id(tweet),
      thread_position: nil, # Will be set when processing thread
      parent_content_source: parent,
      relationship_type: role.to_s,
      metadata: {
        tweet_id: tweet_id,
        author_id: tweet["author_id"],
        author_username: author_username,
        tweet_type: tweet_type,
        public_metrics: tweet["public_metrics"],
        in_reply_to_user_id: tweet["in_reply_to_user_id"],
        referenced_tweets: tweet["referenced_tweets"]&.map { |r| { type: r["type"], id: r["id"] } }
      }
    )

    # Ingest content
    ContentIngestionService.new(tweet_source).ingest

    # Process media (download attachments, run OCR)
    if tweet["_media_includes"]
      ContentMediaProcessor.process(tweet_source, context: {
        x_api_media: tweet["_media_includes"],
        tweet_data: tweet
      }, verbose: @verbose)
    end

    # Score if it's Garry's original content
    if tweet_type == :original && author_username == "garrytan"
      AffinityScoreAgent.new(tweet_source).score!
    end

    # Collect URLs for later crawling
    collect_urls_from_tweet(tweet, tweet_source)

    tweet_source
  rescue => e
    Rails.logger.error "[ThreadIngestion] Failed to process tweet #{tweet_id}: #{e.message}"
    Rails.logger.error e.backtrace.first(5).join("\n")
    nil
  end

  def process_reposts(tweet, reposting_source)
    repost_refs = tweet["referenced_tweets"]&.select { |r| r["type"] == "retweeted" }
    return 0 if repost_refs.blank?

    count = 0
    repost_refs.each do |ref|
      reposted_tweet = ref["tweet"]

      if reposted_tweet.present?
        # Cache the expanded tweet data
        XPost.retrieve_from_data(reposted_tweet)
      elsif ref["id"].present?
        # Fetch missing expansion via XPost cache
        log "      Fetching reposted tweet #{ref['id']} (expansion missing)"
        xpost = XPost.retrieve(ref["id"])
        reposted_tweet = xpost&.raw_api_response
      end

      next unless reposted_tweet

      # Create ContentSource for the original tweet
      reposted_source = process_single_tweet(reposted_tweet, role: :reposted, parent: reposting_source)
      next unless reposted_source
      count += 1

      # Process the original tweet's thread if it has one
      if reposted_tweet["conversation_id"]
        author_id = reposted_tweet["author_id"]
        fetch_and_process_thread(reposted_tweet["conversation_id"], author_id, reposted_source)
      end

      # Process any quotes within the reposted tweet
      process_quoted_tweets(reposted_tweet, reposted_source, depth: 0)

      # Score the original - a repost from Garry is an endorsement
      reposted_author = reposted_tweet.dig("author", "username")
      if reposted_author != "garrytan" && reposted_source.affinity_score.nil?
        AffinityScoreAgent.new(reposted_source).score!
      end
    end
    count
  end

  def process_quoted_tweets(tweet, parent_source, depth:)
    return 0 if depth >= MAX_QUOTE_DEPTH

    quoted_refs = tweet["referenced_tweets"]&.select { |r| r["type"] == "quoted" }
    return 0 if quoted_refs.blank?

    count = 0
    quoted_refs.each do |ref|
      quoted_tweet = ref["tweet"]

      if quoted_tweet.present?
        # Cache the expanded tweet data
        XPost.retrieve_from_data(quoted_tweet)
      elsif ref["id"].present?
        # Fetch missing expansion via XPost cache
        log "      Fetching quoted tweet #{ref['id']} (expansion missing)"
        xpost = XPost.retrieve(ref["id"])
        quoted_tweet = xpost&.raw_api_response
      end

      next unless quoted_tweet

      # Process the quoted tweet
      quoted_source = process_single_tweet(quoted_tweet, role: :quoted, parent: parent_source)
      next unless quoted_source
      count += 1

      # Check if the quoted tweet is part of a thread
      if quoted_tweet["conversation_id"]
        author_id = quoted_tweet["author_id"]
        fetch_and_process_thread(quoted_tweet["conversation_id"], author_id, quoted_source)
      end

      # Recurse for nested quotes
      count += process_quoted_tweets(quoted_tweet, quoted_source, depth: depth + 1)
    end
    count
  end

  def fetch_and_process_thread(conversation_id, author_id, anchor_source, retries: 0)
    return 0 if conversation_id.blank?

    # Check if we already have thread tweets for this conversation
    existing_count = ContentSource.in_conversation(conversation_id).count
    return 0 if existing_count >= MAX_THREAD_TWEETS

    log "      Fetching thread #{conversation_id}..."

    begin
      thread_tweets = x_api_service.fetch_thread(
        conversation_id,
        author_id: author_id,
        max_results: MAX_THREAD_TWEETS
      )
      sleep(API_DELAY)  # Rate limit: don't hammer the API

      return 0 if thread_tweets.empty?
      log "      Found #{thread_tweets.count} tweets in thread"

      # Cache all thread tweets to XPost
      thread_tweets.each do |tweet_data|
        XPost.retrieve_from_data(tweet_data)
      end

      # Sort by created_at to establish thread position
      sorted_tweets = thread_tweets.sort_by { |t| Time.parse(t["created_at"]) }

      count = 0
      sorted_tweets.each_with_index do |thread_tweet, index|
        source = process_single_tweet(thread_tweet, role: :thread_item, parent: nil)
        next unless source
        count += 1

        # Update thread position
        source.update!(
          conversation_id: conversation_id,
          thread_position: index + 1
        )
      end

      # Update anchor source with thread position if in the thread
      if anchor_source.conversation_id == conversation_id
        position = sorted_tweets.index { |t| t["id"] == anchor_source.metadata["tweet_id"] }
        anchor_source.update!(thread_position: position + 1) if position
      end

      count
    rescue XApiService::ApiError => e
      if e.message.include?("Rate limited") && retries < MAX_API_RETRIES
        wait_time = parse_rate_limit_reset(e)
        log "      Rate limited. Waiting #{wait_time}s for reset..."
        sleep(wait_time)
        fetch_and_process_thread(conversation_id, author_id, anchor_source, retries: retries + 1)
      else
        log "      ERROR fetching thread: #{e.message}"
        0
      end
    end
  end

  def collect_urls_from_tweet(tweet, source)
    urls = x_api_service.extract_all_urls(tweet)
    urls.each do |url|
      @urls_to_crawl << { url: url, tweet_source: source }
    end
  end

  def crawl_all_urls(primary_source)
    @urls_to_crawl.uniq { |item| item[:url] }.each do |item|
      crawl_linked_url(item[:url], item[:tweet_source])
    end
  end

  def crawl_linked_url(url, tweet_source)
    # Check if we already have this URL
    existing_source = ContentSource.find_by_url(url)

    if existing_source
      log "      [URL] CACHED: #{url.truncate(60)}"
      create_tweet_link(tweet_source, existing_source)

      # Process body images if never done (backfill for old articles)
      if existing_source.body_images_processed_at.nil? && existing_source.raw_content.present?
        log "      Processing article body images: #{existing_source.source_url.truncate(50)}"
        ContentMediaProcessor.process(existing_source, verbose: @verbose)
        existing_source.update!(body_images_processed_at: Time.current)
      end

      return existing_source
    end

    log "      [URL] CRAWLING: #{url.truncate(60)}"
    Rails.logger.info "[ThreadIngestion] Crawling linked URL: #{url}"

    begin
      article_data = FirecrawlService.scrape(url)

      unless article_data[:content].present?
        log "      [URL] NO CONTENT: #{url.truncate(60)}"
        return nil
      end

      org = OrganizationMatcher.find_for_url(url)

      linked_source = ContentSource.create!(
        source_url: url,
        source_type: determine_source_type(url),
        title: article_data[:title],
        author: article_data[:author],
        raw_content: article_data[:content],
        published_at: article_data[:published_at],
        organization: org,
        metadata: article_data[:metadata].merge(
          linked_from_tweet: tweet_source.id,
          crawled_via: "x_thread_link"
        )
      )

      log "      [URL] CREATED: #{linked_source.title&.truncate(40) || 'untitled'} (#{article_data[:content].length} chars)"

      ContentIngestionService.new(linked_source).ingest

      # Download og:image and body images, run OCR
      ContentMediaProcessor.process(linked_source, verbose: @verbose)
      linked_source.update!(body_images_processed_at: Time.current)

      create_tweet_link(tweet_source, linked_source)
      AffinityScoreAgent.new(linked_source).score!

      linked_source
    rescue FirecrawlService::Error => e
      log "      [URL] FIRECRAWL ERROR: #{e.message.truncate(60)}"
      Rails.logger.error "[ThreadIngestion] Failed to crawl #{url}: #{e.message}"
      nil
    rescue => e
      log "      [URL] ERROR: #{e.message.truncate(60)}"
      Rails.logger.error "[ThreadIngestion] Unexpected error crawling #{url}: #{e.message}"
      nil
    end
  end

  def create_tweet_link(tweet_source, linked_source)
    # Check if link already exists for this x_account + linked_content
    # (uniqueness is scoped to those two fields, not tweet)
    existing = TweetLink.find_by(linked_content: linked_source, x_account: x_account)
    if existing
      # Update the tweet reference if this is a newer/different tweet
      existing.update(tweet: tweet_source) if existing.tweet_id != tweet_source.id
      return existing
    end

    sentiment_result = AffinityScoreAgent.analyze_tweet_sentiment(
      tweet_text: tweet_source.raw_content,
      article_title: linked_source.title || linked_source.source_url,
      username: x_account.username
    )

    TweetLink.create!(
      tweet: tweet_source,
      linked_content: linked_source,
      x_account: x_account,
      sentiment: sentiment_result[:sentiment],
      commentary: sentiment_result[:commentary],
      sentiment_confidence: sentiment_result[:confidence]
    )

    # Re-score linked content if it already has a score
    if linked_source.affinity_score.present?
      AffinityScoreAgent.new(linked_source).score!
    end
  end

  def update_thread_info(source, tweet, role, parent)
    updates = {}
    updates[:conversation_id] = tweet["conversation_id"] if tweet["conversation_id"] && source.conversation_id.blank?
    updates[:parent_content_source_id] = parent.id if parent && source.parent_content_source_id.blank?
    updates[:relationship_type] = role.to_s if source.relationship_type.blank?

    source.update!(updates) if updates.any?
  end

  def is_thread_starter_or_continuation?(tweet)
    # A tweet is part of a thread if:
    # 1. It's a self-reply (replying to own tweet)
    # 2. It starts a conversation that has replies
    in_reply_to_user_id = tweet["in_reply_to_user_id"]
    author_id = tweet["author_id"]

    # Self-reply: author is replying to themselves
    return true if in_reply_to_user_id.present? && in_reply_to_user_id == author_id

    # Could be thread starter - let fetch_thread determine if there are more tweets
    true
  end

  def extract_reply_to_id(tweet)
    replied_to = tweet["referenced_tweets"]&.find { |r| r["type"] == "replied_to" }
    replied_to&.dig("id")
  end

  def determine_tweet_type(tweet)
    referenced = tweet["referenced_tweets"]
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

  def build_tweet_content(tweet, tweet_type)
    parts = []
    # Use full text from note_tweet for long tweets
    parts << x_api_service.full_text(tweet)

    if tweet_type == :quote && tweet["referenced_tweets"]
      quoted = tweet["referenced_tweets"].find { |r| r["type"] == "quoted" }
      if quoted && quoted["tweet"]
        quoted_author = quoted.dig("tweet", "author", "username") || "unknown"
        # Use full text for quoted tweets too
        quoted_text = x_api_service.full_text(quoted["tweet"])
        parts << "\n\n[Quoting @#{quoted_author}]:\n#{quoted_text}"
      end
    elsif tweet_type == :retweet && tweet["referenced_tweets"]
      retweeted = tweet["referenced_tweets"].find { |r| r["type"] == "retweeted" }
      if retweeted && retweeted["tweet"]
        rt_author = retweeted.dig("tweet", "author", "username") || "unknown"
        # Use full text for retweeted tweets too
        rt_text = x_api_service.full_text(retweeted["tweet"])
        parts << "\n\n[Reposted from @#{rt_author}]:\n#{rt_text}"
      end
    end

    parts.join
  end

  def determine_source_type(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    if host.include?("substack.com")
      :substack
    elsif host.include?("sfstandard.com") || host.include?("sfexaminer.com") ||
          host.include?("sfchronicle.com") || host.include?("missionlocal.org")
      :news
    else
      :blog_post
    end
  rescue URI::InvalidURIError
    :blog_post
  end

  def log(message)
    if @verbose
      puts message
      $stdout.flush
    end
    Rails.logger.info "[ThreadIngestion] #{message}"
  end

  def parse_rate_limit_reset(error)
    # Extract reset time from error message like "Reset at: 1769342529"
    if error.message =~ /Reset at: (\d+)/
      reset_timestamp = $1.to_i
      wait_seconds = reset_timestamp - Time.now.to_i
      return [wait_seconds + 2, 5].max  # At least 5s, with 2s buffer
    end

    # Try to get from response header
    if error.respond_to?(:response) && error.response
      reset_header = error.response["x-rate-limit-reset"]
      if reset_header
        reset_timestamp = reset_header.to_i
        wait_seconds = reset_timestamp - Time.now.to_i
        return [wait_seconds + 2, 5].max
      end
    end

    # Fallback: 60 seconds
    60
  end
end
