# Fetches quoted tweet content for archive quote tweets
# Sets up parent_content_source relationships for proper bundle building
# Uses ThreadIngestionService to get full context (thread + links) for quoted tweets
class ArchiveQuoteFetcher
  include GracefulShutdown

  def kill_file_name; "quotes"; end
  RATE_LIMIT_DELAY = 1.0
  MAX_RETRIES = 3

  attr_reader :verbose, :stats

  def initialize(verbose: false, log_file: nil)
    @x_api = XApiService.new
    @x_account = XAccount.find_by(username: "garrytan")
    @verbose = verbose
    @log_file = log_file
    @stats = { fetched: 0, skipped: 0, failed: 0, already_exists: 0, threads_fetched: 0 }
    @start_time = nil
  end

  def fetch_all
    cleanup_kill_file
    quotes = find_quotes_needing_fetch
    total = quotes.count
    @start_time = Time.current

    log "[QuoteFetcher] Found #{total} quote tweets needing quoted content"
    log "[QuoteFetcher] #{kill_file_instructions}"

    quotes.find_each.with_index do |source, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:fetched], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      current = index + 1
      pct = ((current.to_f / total) * 100).round(1)
      elapsed = Time.current - @start_time
      rate = current > 0 ? (elapsed / current) : 0
      eta = format_duration(((total - current) * rate).to_i)

      log "[QuoteFetcher] [#{current}/#{total}] (#{pct}%) ETA: #{eta} - #{source.metadata['tweet_id']}"
      fetch_quoted_tweet_with_retry(source)
      sleep(RATE_LIMIT_DELAY)
    end

    # Crawl all collected URLs from quoted tweets
    crawl_collected_urls

    elapsed = Time.current - @start_time
    log "[QuoteFetcher] Complete in #{format_duration(elapsed.to_i)}: #{@stats.inspect}"
    @stats
  end

  private

  def find_quotes_needing_fetch
    ContentSource.where(source_type: :tweet)
      .where("metadata->>'source' LIKE ?", "twitter_archive%")
      .where("metadata->>'tweet_type' = ?", "quote")
      .where(parent_content_source_id: nil)
  end

  def fetch_quoted_tweet_with_retry(source, retries: 0)
    fetch_quoted_tweet(source)
  rescue XApiService::ApiError => e
    if e.message.include?("Rate limited") && retries < MAX_RETRIES
      reset_wait = parse_rate_limit_reset(e)
      if reset_wait && reset_wait > 0 && reset_wait < 900
        log "[QuoteFetcher] Rate limited. Waiting #{reset_wait}s for window reset..."
        sleep(reset_wait + 2)
      else
        wait_time = [2 ** (retries + 1), 30].min
        log "[QuoteFetcher] Rate limited. Backoff #{wait_time}s..."
        sleep(wait_time)
      end
      fetch_quoted_tweet_with_retry(source, retries: retries + 1)
    else
      log "[QuoteFetcher] API error for #{source.metadata['tweet_id']}: #{e.message}"
      @stats[:failed] += 1
    end
  end

  def fetch_quoted_tweet(source)
    # Extract quoted tweet URL from content
    quoted_url = extract_quoted_tweet_url(source.raw_content)
    unless quoted_url
      log "[QuoteFetcher] No quoted URL found in #{source.metadata['tweet_id']}"
      @stats[:skipped] += 1
      return
    end

    quoted_tweet_id = extract_tweet_id_from_url(quoted_url)
    unless quoted_tweet_id
      log "[QuoteFetcher] Could not extract tweet ID from #{quoted_url}"
      @stats[:skipped] += 1
      return
    end

    # Check if we already have this quoted tweet
    existing = ContentSource.where(source_type: :tweet)
      .where("metadata->>'tweet_id' = ?", quoted_tweet_id)
      .first

    if existing
      # Just set up the relationship
      source.update!(
        parent_content_source: existing,
        relationship_type: "quote"
      )
      log "[QuoteFetcher] Linked to existing tweet #{quoted_tweet_id}"
      @stats[:already_exists] += 1
      return
    end

    # Fetch the quoted tweet from X API with full expansions
    api_tweet = @x_api.fetch_tweet(quoted_tweet_id)
    unless api_tweet
      log "[QuoteFetcher] Could not fetch tweet #{quoted_tweet_id}"
      @stats[:failed] += 1
      return
    end

    # Create ContentSource for quoted tweet
    quoted_source = create_quoted_tweet_source(api_tweet)

    # Set up relationship
    source.update!(
      parent_content_source: quoted_source,
      relationship_type: "quote"
    )

    # If quoted tweet is part of a thread, fetch the full thread
    if api_tweet["conversation_id"].present?
      thread_count = fetch_quoted_thread(api_tweet, quoted_source)
      @stats[:threads_fetched] += 1 if thread_count > 0
    end

    log "[QuoteFetcher] Fetched and linked #{quoted_tweet_id}"
    @stats[:fetched] += 1
  end

  def fetch_quoted_thread(api_tweet, quoted_source)
    conversation_id = api_tweet["conversation_id"]
    author_id = api_tweet["author_id"]

    # Skip if we already have thread tweets for this conversation
    existing_count = ContentSource.where(conversation_id: conversation_id).count
    return 0 if existing_count >= 10  # Already have enough

    log "[QuoteFetcher] Fetching thread #{conversation_id} for quoted tweet..."

    begin
      thread_tweets = @x_api.fetch_thread(conversation_id, author_id: author_id, max_results: 10)
      return 0 if thread_tweets.empty?

      log "[QuoteFetcher] Found #{thread_tweets.count} tweets in quoted thread"

      # Sort by created_at and create ContentSources
      sorted = thread_tweets.sort_by { |t| Time.parse(t["created_at"]) }
      count = 0

      sorted.each_with_index do |tweet, index|
        tweet_id = tweet["id"]
        next if tweet_id == api_tweet["id"]  # Skip the one we already created

        author_username = tweet.dig("author", "username") || "unknown"
        url = "https://x.com/#{author_username}/status/#{tweet_id}"

        next if ContentSource.url_exists?(url)

        thread_source = ContentSource.create!(
          source_url: url,
          source_type: :tweet,
          title: "Tweet by @#{author_username}",
          author: tweet.dig("author", "name") || author_username,
          raw_content: tweet["text"],
          published_at: tweet["created_at"] ? Time.parse(tweet["created_at"]) : nil,
          conversation_id: conversation_id,
          thread_position: index + 1,
          metadata: {
            "tweet_id" => tweet_id,
            "author_id" => tweet["author_id"],
            "author_username" => author_username,
            "tweet_type" => "thread_item",
            "public_metrics" => tweet["public_metrics"],
            "source" => "x_api_quote_thread"
          }
        )

        ContentIngestionService.new(thread_source).ingest
        count += 1
      end

      # Update quoted_source with thread position
      position = sorted.index { |t| t["id"] == api_tweet["id"] }
      quoted_source.update!(thread_position: position + 1) if position

      count
    rescue XApiService::ApiError => e
      log "[QuoteFetcher] Failed to fetch thread: #{e.message}"
      0
    end
  end

  def create_quoted_tweet_source(tweet)
    tweet_id = tweet["id"]
    author_username = tweet.dig("author", "username") || "unknown"
    author_name = tweet.dig("author", "name") || author_username
    url = "https://x.com/#{author_username}/status/#{tweet_id}"

    # Check again for existing (race condition safety)
    existing = ContentSource.find_by_url(url)
    return existing if existing

    source = ContentSource.create!(
      source_url: url,
      source_type: :tweet,
      title: "Tweet by @#{author_username}",
      author: author_name,
      raw_content: tweet["text"],
      published_at: tweet["created_at"] ? Time.parse(tweet["created_at"]) : nil,
      conversation_id: tweet["conversation_id"],
      metadata: {
        "tweet_id" => tweet_id,
        "author_id" => tweet["author_id"],
        "author_username" => author_username,
        "author_name" => author_name,
        "tweet_type" => "quoted_content",
        "public_metrics" => tweet["public_metrics"],
        "source" => "x_api_quote_fetch"
      }
    )

    # Chunk and embed
    ContentIngestionService.new(source).ingest

    # Collect URLs from quoted tweet for crawling
    collect_urls_for_crawl(tweet, source)

    source
  end

  def collect_urls_for_crawl(tweet, source)
    # Extract URLs from tweet entities
    urls = @x_api.extract_all_urls(tweet)
    return if urls.empty?

    urls.each do |url|
      next if ContentSource.url_exists?(url)
      @urls_to_crawl ||= []
      @urls_to_crawl << { url: url, tweet_source: source }
    end
  end

  def crawl_collected_urls
    return if @urls_to_crawl.blank?

    unique_urls = @urls_to_crawl.uniq { |item| item[:url] }
    log "[QuoteFetcher] Crawling #{unique_urls.count} URLs from quoted tweets..."

    unique_urls.each do |item|
      crawl_url(item[:url], item[:tweet_source])
    end
  end

  def crawl_url(url, tweet_source)
    return if ContentSource.url_exists?(url)

    begin
      article_data = FirecrawlService.scrape(url)
      return unless article_data[:content].present?

      linked_source = ContentSource.create!(
        source_url: url,
        source_type: determine_source_type(url),
        title: article_data[:title],
        author: article_data[:author],
        raw_content: article_data[:content],
        published_at: article_data[:published_at],
        metadata: article_data[:metadata].merge(
          "linked_from_tweet" => tweet_source.id,
          "crawled_via" => "quote_fetch"
        )
      )

      ContentIngestionService.new(linked_source).ingest

      # Create TweetLink relationship
      if @x_account
        TweetLink.find_or_create_by!(
          tweet: tweet_source,
          linked_content: linked_source,
          x_account: @x_account
        )
      end

      @stats[:urls_crawled] = (@stats[:urls_crawled] || 0) + 1
      log "[QuoteFetcher] Crawled: #{url}"
    rescue => e
      log "[QuoteFetcher] Failed to crawl #{url}: #{e.message}"
    end
  end

  def determine_source_type(url)
    uri = URI.parse(url)
    host = uri.host.to_s.downcase

    if host.include?("substack.com")
      :substack
    elsif host.match?(/sfchronicle|sfstandard|sfexaminer|missionlocal|nytimes|latimes|washingtonpost/)
      :news
    else
      :blog_post
    end
  rescue URI::InvalidURIError
    :blog_post
  end

  def extract_quoted_tweet_url(content)
    return nil if content.blank?
    # Match x.com or twitter.com status URLs
    match = content.match(%r{https?://(?:x\.com|twitter\.com)/\w+/status/\d+})
    match&.[](0)
  end

  def extract_tweet_id_from_url(url)
    match = url.match(%r{/status/(\d+)})
    match&.[](1)
  end

  def parse_rate_limit_reset(error)
    if error.message =~ /Reset at: (\d+)/
      reset_timestamp = $1.to_i
      [reset_timestamp - Time.now.to_i, 1].max
    end
  end

  def format_duration(seconds)
    return "0s" if seconds <= 0
    hours = (seconds / 3600).to_i
    minutes = ((seconds % 3600) / 60).to_i
    secs = (seconds % 60).to_i
    parts = []
    parts << "#{hours}h" if hours > 0
    parts << "#{minutes}m" if minutes > 0
    parts << "#{secs}s" if secs > 0 || parts.empty?
    parts.join(" ")
  end

  def log(message)
    timestamp = Time.current.strftime("%Y-%m-%d %H:%M:%S")
    line = "[#{timestamp}] #{message}"

    if verbose
      puts line
      $stdout.flush
    end

    if @log_file
      @log_file.puts(line)
      @log_file.flush
    end

    Rails.logger.info message
  end
end
