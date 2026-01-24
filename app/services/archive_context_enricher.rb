# Enriches archive tweets with thread/quote context from X API
# Used for replies and quote tweets that need full context
class ArchiveContextEnricher
  include GracefulShutdown

  def kill_file_name; "enricher"; end
  # X API rate limits (requests per 15 min window):
  # - Free: 15 requests → 1 per 60 sec
  # - Basic ($100/mo): ~100 requests → 1 per 9 sec (use 1 per 10 sec to be safe)
  # - Pro ($5k/mo): ~900 requests → 1 per 1 sec
  RATE_LIMIT_DELAY = 1.0  # seconds between API calls (for Pro tier)
  BASIC_TIER_DELAY = 10.0  # seconds between API calls (for Basic tier)
  MAX_RETRIES = 3

  attr_reader :verbose, :delay

  def initialize(verbose: false, tier: :pro, log_file: nil)
    @x_api = XApiService.new
    @x_account = XAccount.find_by(username: "garrytan")
    @verbose = verbose
    @delay = tier == :basic ? BASIC_TIER_DELAY : RATE_LIMIT_DELAY
    @stats = { enriched: 0, skipped: 0, failed: 0 }
    @log_file = log_file
    log "[Enricher] Using #{tier} tier rate limit: #{@delay}s between requests"
  end

  # Enrich all archive tweets that need context
  def enrich_all
    cleanup_kill_file
    archive_tweets = find_tweets_needing_enrichment
    total = archive_tweets.count
    @start_time = Time.current

    log "[Enricher] Found #{total} tweets needing enrichment"
    log "[Enricher] #{kill_file_instructions}"

    archive_tweets.find_each.with_index do |source, index|
      if should_stop?
        log_shutdown(->(msg) { log(msg) })
        report_shutdown(processed: @stats[:enriched], remaining: total - index, log_method: ->(msg) { log(msg) })
        return @stats
      end

      current = index + 1
      pct = ((current.to_f / total) * 100).round(1)
      elapsed = Time.current - @start_time
      rate = current > 0 ? (elapsed / current) : 0
      eta_seconds = rate > 0 ? ((total - current) * rate).to_i : 0
      eta = format_duration(eta_seconds)

      log "[Enricher] [#{current}/#{total}] (#{pct}%) ETA: #{eta} - #{source.metadata['tweet_id']}"
      enrich_tweet_with_retry(source)
      sleep(@delay)
    end

    elapsed = Time.current - @start_time
    log "[Enricher] Complete in #{format_duration(elapsed.to_i)}: #{@stats[:enriched]} enriched, #{@stats[:skipped]} skipped, #{@stats[:failed]} failed"
    @stats
  end

  # Enrich with automatic rate limit handling
  def enrich_tweet_with_retry(source, retries: 0)
    enrich_tweet(source)
  rescue XApiService::ApiError => e
    if e.message.include?("Rate limited") && retries < MAX_RETRIES
      # Wait for actual reset time if available, otherwise exponential backoff
      reset_wait = parse_rate_limit_reset(e)
      if reset_wait && reset_wait > 0 && reset_wait < 900  # max 15 min
        log "[Enricher] Rate limited. Waiting #{reset_wait}s for window reset..."
        sleep(reset_wait + 2)  # buffer
      else
        # Fallback exponential backoff
        wait_time = [2 ** (retries + 1), 30].min
        log "[Enricher] Rate limited. Backoff #{wait_time}s (attempt #{retries + 1}/#{MAX_RETRIES})..."
        sleep(wait_time)
      end
      enrich_tweet_with_retry(source, retries: retries + 1)
    else
      log "[Enricher] API error for #{source.metadata['tweet_id']}: #{e.message}"
      @stats[:failed] += 1
      nil
    end
  end

  # Enrich a single tweet with X API context
  def enrich_tweet(source)
    tweet_id = source.metadata["tweet_id"]
    return @stats[:skipped] += 1 unless tweet_id

    # Fetch full tweet with context from X API
    api_tweet = @x_api.fetch_tweet(tweet_id)

    if api_tweet.nil?
      log "[Enricher] Could not fetch tweet #{tweet_id} from API"
      @stats[:failed] += 1
      return nil
    end

    # Update the source with thread/conversation info
    updates = {}

    if api_tweet["conversation_id"].present? && source.conversation_id.blank?
      updates[:conversation_id] = api_tweet["conversation_id"]
    end

    if updates.any?
      source.update!(updates)
      log "[Enricher] Updated #{tweet_id} with conversation_id: #{updates[:conversation_id]}"
    end

    # If this is part of a thread, try to fetch the full thread
    if api_tweet["conversation_id"] && is_part_of_thread?(api_tweet, source)
      fetch_thread_context(api_tweet, source)
    end

    @stats[:enriched] += 1
    source
  rescue XApiService::ApiError
    # Let API errors bubble up for retry logic
    raise
  rescue => e
    log "[Enricher] Error enriching #{source.id}: #{e.message}"
    @stats[:failed] += 1
    nil
  end

  private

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

  def parse_rate_limit_reset(error)
    # Try to extract reset time from error message like "Reset at: 1769236282"
    if error.message =~ /Reset at: (\d+)/
      reset_timestamp = $1.to_i
      wait_seconds = reset_timestamp - Time.now.to_i
      return [wait_seconds, 1].max  # At least 1 second
    end

    # Try to get from response header
    if error.respond_to?(:response) && error.response
      reset_header = error.response["x-rate-limit-reset"]
      if reset_header
        reset_timestamp = reset_header.to_i
        wait_seconds = reset_timestamp - Time.now.to_i
        return [wait_seconds, 1].max
      end
    end

    nil  # Couldn't parse, caller will use default
  end

  def find_tweets_needing_enrichment
    # Find archive tweets that are replies or quotes without full context
    ContentSource.where(source_type: :tweet)
      .where("metadata->>'source' IN (?)", %w[twitter_archive twitter_archive_note])
      .where("metadata->>'tweet_type' IN (?)", %w[reply quote])
      .where(conversation_id: nil)
  end

  def is_part_of_thread?(api_tweet, source)
    # A tweet is part of a thread if it's a self-reply or has referenced_tweets
    return true if source.metadata["tweet_type"] == "reply"

    in_reply_to_user = api_tweet["in_reply_to_user_id"]
    author_id = api_tweet["author_id"]

    # Self-reply: same author
    in_reply_to_user.present? && in_reply_to_user == author_id
  end

  def fetch_thread_context(api_tweet, source)
    return unless @x_account

    conversation_id = api_tweet["conversation_id"]
    author_id = api_tweet["author_id"]

    # Use ThreadIngestionService to process the full thread
    thread_service = ThreadIngestionService.new(@x_account, verbose: verbose)

    begin
      thread_tweets = @x_api.fetch_thread(
        conversation_id,
        author_id: author_id,
        max_results: 20
      )

      return if thread_tweets.empty?

      log "[Enricher] Found #{thread_tweets.count} tweets in thread #{conversation_id}"

      # Process each thread tweet
      sorted_tweets = thread_tweets.sort_by { |t| Time.parse(t["created_at"]) }
      sorted_tweets.each_with_index do |tweet, position|
        process_thread_tweet(tweet, conversation_id, position + 1)
      end

      # Update position for the original source
      source_position = sorted_tweets.index { |t| t["id"] == source.metadata["tweet_id"] }
      source.update!(thread_position: source_position + 1) if source_position
    rescue XApiService::ApiError => e
      log "[Enricher] Failed to fetch thread #{conversation_id}: #{e.message}"
    end
  end

  def process_thread_tweet(tweet, conversation_id, position)
    tweet_id = tweet["id"]
    author_username = tweet.dig("author", "username") || "unknown"
    url = "https://x.com/#{author_username}/status/#{tweet_id}"

    # Check if already exists
    existing = ContentSource.find_by_url(url)
    if existing
      # Update thread position if needed
      existing.update!(
        conversation_id: conversation_id,
        thread_position: position
      ) if existing.thread_position.nil?
      return existing
    end

    # Only create new sources for garrytan tweets (don't create others' tweets)
    return nil unless author_username.downcase == "garrytan"

    # Create new source for thread tweet
    source = ContentSource.create!(
      source_url: url,
      source_type: :tweet,
      title: "Tweet by @#{author_username}",
      author: tweet.dig("author", "name") || author_username,
      raw_content: tweet["text"],
      published_at: tweet["created_at"] ? Time.parse(tweet["created_at"]) : nil,
      conversation_id: conversation_id,
      thread_position: position,
      in_reply_to_tweet_id: extract_reply_to_id(tweet),
      metadata: {
        "tweet_id" => tweet_id,
        "author_id" => tweet["author_id"],
        "author_username" => author_username,
        "author_name" => tweet.dig("author", "name"),
        "tweet_type" => "thread_item",
        "public_metrics" => tweet["public_metrics"],
        "source" => "x_api_enrichment"
      }
    )

    ContentIngestionService.new(source).ingest
    source
  end

  def extract_reply_to_id(tweet)
    replied_to = tweet["referenced_tweets"]&.find { |r| r["type"] == "replied_to" }
    replied_to&.dig("id")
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
