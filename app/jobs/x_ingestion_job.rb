class XIngestionJob < ApplicationJob
  queue_as :low

  # sequential: false (default) = fan-out to TweetIngestionJob per conversation
  # sequential: true = sequential processing with full logging
  def perform(x_account_id, verbose: false, sequential: false, api_service: nil)
    @verbose = verbose
    @sequential = sequential
    setup_file_logging

    x_account = XAccount.find(x_account_id)
    return log_warn("Account @#{x_account.username} is inactive, skipping") unless x_account.active?

    log "Starting sync for @#{x_account.username} (mode: #{sequential ? 'sequential' : 'concurrent'})..."

    service = api_service || XApiService.new

    # Ensure we have the user_id
    if x_account.user_id.blank?
      log "  Looking up user ID..."
      user_data = service.lookup_user(x_account.username)
      if user_data
        x_account.update!(
          user_id: user_data["id"],
          display_name: user_data["name"]
        )
        log "  Found user ID: #{user_data['id']}"
      else
        log_error "Could not lookup user @#{x_account.username}"
        return
      end
    end

    # Fetch tweets since last sync via user timeline (fast, cheap)
    log "  Fetching tweets#{x_account.last_tweet_id ? " since #{x_account.last_tweet_id}" : " (full history)"}..."
    tweets = service.fetch_user_tweets(
      user_id: x_account.user_id,
      since_id: x_account.last_tweet_id
    )

    # The user timeline endpoint is unreliable — it can silently return 0 when
    # tweets exist. Fall back to full archive search (Pro tier) with a generous
    # overlap window. Re-fetching known tweets is harmless; missing them is not.
    if tweets.empty? && x_account.last_synced_at.present?
      search_start = 25.hours.ago
      log "  Timeline returned 0, falling back to search (since #{search_start.strftime('%Y-%m-%d %H:%M')})..."
      search_tweets = service.search_user_tweets(
        username: x_account.username,
        start_time: search_start,
        include_retweets: true
      )

      # Dedupe against tweets already in x_posts
      existing_ids = XPost.where(tweet_id: search_tweets.map { |t| t["id"] }).pluck(:tweet_id).to_set
      new_tweets = search_tweets.reject { |t| existing_ids.include?(t["id"]) }

      if new_tweets.any?
        log_warn "User timeline returned 0 but search found #{new_tweets.count} new tweets (#{existing_ids.size} already known)"
        Sentry.capture_message(
          "X user timeline missed #{new_tweets.count} tweets, caught by search fallback",
          level: :warning,
          extra: { username: x_account.username, since_id: x_account.last_tweet_id, search_count: search_tweets.count, new_count: new_tweets.count }
        )
        tweets = new_tweets
      end
    end

    log "  Found #{tweets.count} tweets to process"

    if tweets.empty?
      x_account.update!(last_synced_at: Time.current)
      log "  No new tweets, done!"
      return
    end

    # Advance last_tweet_id to the newest FETCHED tweet immediately,
    # regardless of worthiness. Otherwise not-worthy tweets at the end
    # of a batch prevent the cursor from advancing and get re-fetched forever.
    newest_fetched_id = tweets.map { |t| t["id"].to_i }.max.to_s
    x_account.update!(last_tweet_id: newest_fetched_id, last_synced_at: Time.current)
    log "  Advanced last_tweet_id to #{newest_fetched_id}"

    # Classify into channels (replaces old politics filter)
    log "  Classifying tweets into channels..."
    classify_tweets(tweets, x_account)
    ingestion_tweets = XPost.where(tweet_id: tweets.map { |t| t["id"] }).should_ingest
    log "  #{ingestion_tweets.count} tweets to ingest (#{tweets.count - ingestion_tweets.count} ignored)"

    if ingestion_tweets.empty?
      log "  No tweets to ingest, done!"
      return
    end

    if @sequential
      process_sequential(x_account, ingestion_tweets, tweets)
    else
      fan_out_concurrent(x_account, ingestion_tweets)
    end

    log "Completed sync for @#{x_account.username}"

  rescue XApiService::ApiError => e
    # Transient API error - don't report to Sentry (re-raise lets retry_on handle it;
    # Sentry auto-captures after retries exhausted)
    log_error "API error for @#{x_account.username}: #{e.message}"
    raise
  rescue => e
    Sentry.capture_exception(e, extra: { x_account_id: x_account_id })
    log_error "Unexpected error: #{e.message}"
    log_error e.backtrace.join("\n")
    raise
  ensure
    cleanup_file_logging
  end

  private

  # ═══════════════════════════════════════════════════════════════════════════
  # Sequential mode (default) - full logging, inline post generation
  # ═══════════════════════════════════════════════════════════════════════════

  def process_sequential(x_account, ingestion_tweets, all_tweets)
    thread_service = ThreadIngestionService.new(x_account, verbose: @verbose)
    tweet_data_map = all_tweets.index_by { |t| t["id"] }

    start_time = Time.current
    count = ingestion_tweets.count

    ingestion_tweets.find_each.with_index do |xpost, index|
      tweet_data = tweet_data_map[xpost.tweet_id] || xpost.raw_api_response
      next unless tweet_data

      # Progress header
      elapsed = Time.current - start_time
      avg_per_tweet = index > 0 ? elapsed / index : 0
      remaining = (count - index) * avg_per_tweet
      eta = remaining > 0 ? "ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
      pct = ((index + 1).to_f / count * 100).round(1)
      tweet_date = Time.parse(tweet_data["created_at"]).strftime("%m/%d %H:%M") rescue "?"
      tweet_preview = tweet_data["text"].to_s.gsub(/\s+/, " ").truncate(50)

      log "============================================================"
      log "[#{index + 1}/#{count}] (#{pct}%) #{eta}"
      log "  [#{tweet_date}] #{tweet_preview}"
      log "============================================================"

      thread_service.ingest_tweet_with_context(tweet_data)
      bundle = thread_service.created_bundle

      # Generate post inline for Garry's tweets
      if !bundle
        log "  [SKIP] No bundle created"
      elsif !x_account.is_garry?
        log "  [SKIP] Not Garry's account"
      elsif bundle.worthiness_evaluated_at.present?
        log "  [SKIP] Bundle #{bundle.id} already evaluated"
      else
        log "  [GENERATING] Bundle #{bundle.id} - evaluating and generating post..."
        generate_post_for_bundle(bundle)
      end

    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Concurrent mode - fan out by conversation_id to TweetIngestionJob
  # ═══════════════════════════════════════════════════════════════════════════

  def fan_out_concurrent(x_account, ingestion_tweets)
    # Group tweets by conversation_id
    conversations = ingestion_tweets.group_by(&:conversation_id)

    # Tweets without conversation_id get their own group
    no_conv = conversations.delete(nil) || []

    job_count = 0

    conversations.each do |conv_id, xposts|
      tweet_ids = xposts.map(&:tweet_id)
      TweetIngestionJob.perform_later(x_account.id, conv_id, tweet_ids)
      job_count += 1
      log "  Queued conversation #{conv_id}: #{tweet_ids.count} tweets"
    end

    # Each orphan tweet gets its own job
    no_conv.each do |xpost|
      TweetIngestionJob.perform_later(x_account.id, "single_#{xpost.tweet_id}", [xpost.tweet_id])
      job_count += 1
    end

    log "  Fan-out: #{job_count} jobs queued for #{ingestion_tweets.count} tweets"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Classification
  # ═══════════════════════════════════════════════════════════════════════════

  def classify_tweets(tweets, x_account)
    # Store tweets as XPosts first (needed for classification)
    tweets.each do |tweet_data|
      XPost.retrieve_from_data(tweet_data, x_account: x_account)
    end

    # Run channel-based classification
    classifier = XPostClassifierService.new(verbose: @verbose)
    classifier.classify_pending
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Post generation
  # ═══════════════════════════════════════════════════════════════════════════

  def generate_post_for_bundle(bundle)
    is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
    if is_worthy
      post = PostGenerationService.new(bundle).generate!
      log "    → Draft post: #{post.title.truncate(50)}"
    else
      log "    → Not post-worthy, skipped"
    end
  rescue => e
    Sentry.capture_exception(e, level: :warning, extra: { bundle_id: bundle.id })
    log "    → Post generation error: #{e.message}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Logging
  # ═══════════════════════════════════════════════════════════════════════════

  def setup_file_logging
    @log_file_path = Rails.root.join("log", "x_ingestion.log")
    @log_file = File.open(@log_file_path, "a")
    @log_file.sync = true
    @log_file.puts "\n#{'=' * 60}"
    @log_file.puts "[#{Time.current}] XIngestionJob started"
    @log_file.puts "#{'=' * 60}"
  end

  def cleanup_file_logging
    return unless @log_file
    @log_file.puts "[#{Time.current}] XIngestionJob finished"
    @log_file.close
    @log_file = nil
  end

  def log(message)
    ts_short = Time.current.strftime('%H:%M:%S')
    ts_full = Time.current.strftime('%Y-%m-%d %H:%M:%S')
    puts "[#{ts_short}] #{message}"
    $stdout.flush
    @log_file&.puts("[#{ts_full}] #{message}")
    Rails.logger.info "[XIngestionJob] #{message}"
  end

  def log_warn(message)
    ts_short = Time.current.strftime('%H:%M:%S')
    ts_full = Time.current.strftime('%Y-%m-%d %H:%M:%S')
    puts "[#{ts_short}] WARNING: #{message}"
    $stdout.flush
    @log_file&.puts("[#{ts_full}] WARNING: #{message}")
    Rails.logger.warn "[XIngestionJob] #{message}"
  end

  def log_error(message)
    ts_short = Time.current.strftime('%H:%M:%S')
    ts_full = Time.current.strftime('%Y-%m-%d %H:%M:%S')
    puts "[#{ts_short}] ERROR: #{message}"
    $stdout.flush
    @log_file&.puts("[#{ts_full}] ERROR: #{message}")
    Rails.logger.error "[XIngestionJob] #{message}"
  end
end
