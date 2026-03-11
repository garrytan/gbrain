class BlockListEnrichmentService
  BATCH_SIZE = 100
  RATE_LIMIT_THRESHOLD = 850 # sleep at 850 of 900 per 15min
  RATE_LIMIT_WINDOW = 15.minutes
  MAX_TWEETS = 5

  attr_reader :enriched_count, :error_count, :skipped_count

  def initialize(verbose: false)
    @verbose = verbose
    @llm = LlmClient.new(adapter: AnthropicAdapter.new(model: AnthropicAdapter::MODEL_HAIKU))
    @enriched_count = 0
    @error_count = 0
    @skipped_count = 0
    @request_count = 0
    @window_start = Time.current
  end

  def enrich_pending
    scope = BlockedAccount.hydrated.unenriched
    total = scope.count
    return { enriched: 0, errors: 0, skipped: 0, total: 0 } if total == 0

    log "Enriching #{total} accounts..."

    scope.find_each do |account|
      enrich_account(account)

      if @enriched_count % 50 == 0 && @enriched_count > 0
        write_progress(total)
        log "  Progress: #{@enriched_count}/#{total} enriched, #{@error_count} errors, #{@skipped_count} skipped"
      end
    end

    clear_progress
    log "Done: #{@enriched_count} enriched, #{@error_count} errors, #{@skipped_count} skipped"

    { enriched: @enriched_count, errors: @error_count, skipped: @skipped_count, total: total }
  end

  private

  def enrich_account(account)
    check_rate_limit!

    # Phase 1: Fetch tweets (count request regardless of outcome for rate limiting)
    @request_count += 1
    tweets = fetch_tweets(account)

    if tweets.nil?
      @skipped_count += 1
      return
    end

    tweet_data = tweets.first(MAX_TWEETS).map do |t|
      {
        text: t["text"],
        created_at: t["created_at"],
        like_count: t.dig("public_metrics", "like_count").to_i,
        retweet_count: t.dig("public_metrics", "retweet_count").to_i
      }
    end

    # Phase 2: Diarize with Haiku
    summary = diarize(account, tweet_data)

    account.update!(
      recent_tweets: tweet_data,
      diarized_summary: summary,
      enriched_at: Time.current
    )
    @enriched_count += 1
  rescue => e
    @error_count += 1
    Rails.logger.error("[BlockListEnrichmentService] Error enriching #{account.x_user_id}: #{e.message}")
    Sentry.capture_exception(e, extra: { blocked_account_id: account.id })
  end

  def fetch_tweets(account)
    api = XApiService.new
    api.fetch_user_tweets(user_id: account.x_user_id, max_results: MAX_TWEETS)
  rescue XApiService::ApiError => e
    if e.message.include?("403") || e.message.include?("suspended")
      log "  Skipping #{account.username || account.x_user_id}: #{e.message}"
      nil
    else
      raise
    end
  end

  def diarize(account, tweet_data)
    return nil if tweet_data.blank?

    tweets_text = tweet_data.map { |t| "- #{t[:text]}" }.join("\n")

    response = @llm.chat(
      system: "You write concise profile summaries of X/Twitter accounts based on their bio and recent tweets. Write 2-3 sentences describing who they are, what they care about, and their general tone/stance. Be objective and factual.",
      messages: [{
        role: :user,
        content: <<~PROMPT
          Username: @#{account.username}
          Display name: #{account.display_name}
          Bio: #{account.bio}
          Followers: #{account.followers_count}

          Recent tweets:
          #{tweets_text}

          Write a 2-3 sentence profile summary.
        PROMPT
      }]
    )

    response[:content]&.strip
  end

  def check_rate_limit!
    return unless @request_count >= RATE_LIMIT_THRESHOLD

    elapsed = Time.current - @window_start
    if elapsed < RATE_LIMIT_WINDOW
      wait = (RATE_LIMIT_WINDOW - elapsed).ceil
      log "  Rate limit approaching (#{@request_count} requests in #{elapsed.round}s), sleeping #{wait}s..."
      sleep(wait)
    end

    @request_count = 0
    @window_start = Time.current
  end

  def write_progress(total)
    Rails.cache.write("block_list_enrich_progress", {
      enriched: @enriched_count,
      total: total,
      started_at: @window_start
    }, expires_in: 1.hour)
  end

  def clear_progress
    Rails.cache.delete("block_list_enrich_progress")
  end

  def log(msg)
    puts msg if @verbose
    Rails.logger.info("[BlockListEnrichmentService] #{msg}")
  end
end
