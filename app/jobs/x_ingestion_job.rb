class XIngestionJob < ApplicationJob
  queue_as :default

  def perform(x_account_id, verbose: false)
    @verbose = verbose
    setup_file_logging

    x_account = XAccount.find(x_account_id)
    return log_warn("Account @#{x_account.username} is inactive, skipping") unless x_account.active?

    log "Starting sync for @#{x_account.username}..."

    service = XApiService.new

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

    # Fetch tweets since last sync
    log "  Fetching tweets#{x_account.last_tweet_id ? " since #{x_account.last_tweet_id}" : " (full history)"}..."
    tweets = service.fetch_user_tweets(
      user_id: x_account.user_id,
      since_id: x_account.last_tweet_id
    )

    log "  Found #{tweets.count} tweets to process"

    if tweets.empty?
      x_account.update!(last_synced_at: Time.current)
      log "  No new tweets, done!"
      return
    end

    # Filter for political/civic content first
    # This saves resources by not downloading articles/images for non-political tweets
    log "  Applying politics filter..."
    tweets = filter_political_tweets(tweets, x_account.username)
    log "  #{tweets.count} political tweets to ingest"

    if tweets.empty?
      x_account.update!(last_synced_at: Time.current)
      log "  No political tweets, done!"
      return
    end

    # Use ThreadIngestionService for full context capture
    thread_service = ThreadIngestionService.new(x_account, verbose: @verbose)

    start_time = Time.current
    tweets.each_with_index do |tweet, index|
      # Progress header
      elapsed = Time.current - start_time
      avg_per_tweet = index > 0 ? elapsed / index : 0
      remaining = (tweets.count - index) * avg_per_tweet
      eta = remaining > 0 ? "ETA: #{(remaining / 60).to_i}m #{(remaining % 60).to_i}s" : ""
      pct = ((index + 1).to_f / tweets.count * 100).round(1)
      tweet_date = Time.parse(tweet["created_at"]).strftime("%m/%d %H:%M") rescue "?"
      tweet_preview = tweet["text"].to_s.gsub(/\s+/, " ").truncate(50)

      log "============================================================"
      log "[#{index + 1}/#{tweets.count}] (#{pct}%) #{eta}"
      log "  [#{tweet_date}] #{tweet_preview}"
      log "============================================================"

      thread_service.ingest_tweet_with_context(tweet)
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

      # Update last_tweet_id after each tweet so we don't re-process on crash
      x_account.update!(last_tweet_id: tweet["id"], last_synced_at: Time.current)
    end

    log "Completed sync for @#{x_account.username}"

  rescue XApiService::ApiError => e
    log_error "API error for @#{x_account.username}: #{e.message}"
    raise
  rescue => e
    log_error "Unexpected error: #{e.message}"
    log_error e.backtrace.first(5).join("\n")
    raise
  ensure
    cleanup_file_logging
  end

  private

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

  def filter_political_tweets(tweets, username)
    politics_filter = PoliticsFilterService.new(verbose: @verbose)

    # Convert to format expected by filter
    tweets_for_filter = tweets.map do |t|
      { "full_text" => t["text"], "id_str" => t["id"], "_original" => t }
    end

    filtered = politics_filter.filter_tweets(tweets_for_filter, username: username)
    filtered.map { |t| t["_original"] }
  end

  def generate_post_for_bundle(bundle)
    is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
    if is_worthy
      post = PostGenerationService.new(bundle).generate!
      log "    → Draft post: #{post.title.truncate(50)}"
    else
      log "    → Not post-worthy, skipped"
    end
  rescue => e
    log "    → Post generation error: #{e.message}"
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
