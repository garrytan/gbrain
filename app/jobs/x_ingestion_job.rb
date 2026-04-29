class XIngestionJob < ApplicationJob
  include ProcessingRunnable

  self.priority = Priority::Pipeline

  def proctitle_description
    x_account_id = arguments.first
    "XIngestionJob(XAccount##{x_account_id})"
  end

  # Parameters:
  #   x_account_id   - Required: the XAccount to sync
  #   since_date     - Optional: start date for backfill (Date)
  #   until_date     - Optional: end date for backfill (Date)
  #   skip_fetch     - Optional: skip X API fetch, use cached XPosts (requires since_date)
  #   verbose        - Optional: enable verbose logging
  #   sequential     - Optional: run ProcessJob.perform_now instead of perform_later
  #   api_service    - Optional: inject API service for testing
  #   rate_limit_retries - Internal: tracks retry count for rate limit backoff
  #
  # newsroom_id    - Optional: scope the per-newsroom fan-out to a single
  #                  subscribing newsroom. Default (nil) fans out to every
  #                  active subscribing newsroom (cron + admin behavior).
  #                  Used by the per-newsroom Sync button so triggering
  #                  Sync from GL's UI doesn't also rerun RA's pipeline.
  # Backwards compatible: old callers using (id, verbose:, sequential:, api_service:) still work
  def perform(x_account_id, since_date: nil, until_date: nil, skip_fetch: false,
              verbose: false, sequential: false, api_service: nil, rate_limit_retries: 0,
              newsroom_id: nil)
    @verbose = verbose
    @sequential = sequential
    @since_date = since_date.is_a?(String) ? Date.parse(since_date) : since_date
    @until_date = (until_date.is_a?(String) ? Date.parse(until_date) : until_date) || Date.current
    @skip_fetch = skip_fetch
    @rate_limit_retries = rate_limit_retries
    @scoped_newsroom_id = newsroom_id
    setup_file_logging

    x_account = XAccount.find(x_account_id)
    return log_warn("Account @#{x_account.username} is inactive, skipping") unless x_account.active?

    # Validate: skip_fetch requires since_date
    if @skip_fetch && @since_date.nil?
      raise ArgumentError, "skip_fetch: true requires since_date to be specified"
    end

    # Start tracking. Stash x_account_id + scoped newsroom_id in metadata so
    # per-newsroom UIs (e.g. /sources/x/:id/posts/sync) can filter recent
    # ingestion runs without joining to SolidQueue's argument JSON.
    start_processing_run!(metadata: {
      "x_account_id" => x_account.id,
      "scoped_newsroom_id" => @scoped_newsroom_id
    }.compact)

    log "Starting sync for @#{x_account.username} (mode: #{sequential ? 'sequential' : 'concurrent'})..."
    if @since_date
      log "  Date range: #{@since_date} -> #{@until_date}"
      log "  Skip fetch: #{@skip_fetch}"
    end

    service = api_service || XApiService.new(rate_limit_retry_count: @rate_limit_retries)

    # Ensure we have the user_id (unless skip_fetch)
    if x_account.user_id.blank? && !@skip_fetch
      log "  Looking up user ID..."
      user_data = with_outcome(:x_api, service_name: "x_api") do
        service.lookup_user(x_account.username)
      end
      if user_data
        x_account.update!(
          user_id: user_data["id"],
          display_name: user_data["name"]
        )
        log "  Found user ID: #{user_data['id']}"
      else
        log_error "Could not lookup user @#{x_account.username}"
        complete_processing_run!(final_step: "user_lookup_failed")
        return
      end
    end

    # Branch: skip_fetch uses cached XPosts, otherwise fetch from API
    if @skip_fetch
      log "  Using cached XPosts (skip_fetch=true)..."
      tweets = []  # Empty - we'll use XPosts directly
      ingestion_tweets = XPost.should_ingest
        .where(x_account: x_account)
        .where(content_bundle_id: nil)  # Not yet processed
        .where(tweeted_at: @since_date.beginning_of_day..@until_date.end_of_day)
        .recent_first

      log "  Found #{ingestion_tweets.count} cached XPosts to process"
    else
      tweets = fetch_tweets(x_account, service)

      if tweets.empty?
        x_account.update!(last_synced_at: Time.current) unless @since_date
        log "  No new tweets, done!"
        complete_processing_run!(final_step: "no_new_tweets")
        return
      end

      # Advance last_tweet_id only for incremental syncs (no date range)
      unless @since_date
        newest_fetched_id = tweets.map { |t| t["id"].to_i }.max.to_s
        x_account.update!(last_tweet_id: newest_fetched_id, last_synced_at: Time.current)
        log "  Advanced last_tweet_id to #{newest_fetched_id}"
      end

      # Classify into channels (replaces old politics filter)
      log "  Classifying tweets into channels..."
      with_outcome(:classify, service_name: "classifier") do
        classify_tweets(tweets, x_account)
      end
      ingestion_tweets = XPost.where(tweet_id: tweets.map { |t| t["id"] }).should_ingest
      log "  #{ingestion_tweets.count} tweets to ingest (#{tweets.count - ingestion_tweets.count} ignored)"
    end

    if ingestion_tweets.count == 0
      log "  No tweets to ingest, done!"
      complete_processing_run!(final_step: "all_ignored: #{tweets.count} tweets classified, 0 to ingest")
      return
    end

    # Per-newsroom independence: fan out one pipeline run per
    # (xpost, active subscribed newsroom) pair. No silent fallback — an
    # account with zero active subscriptions is a configuration bug, not a
    # legacy case (the create_newsroom_x_accounts migration backfilled GL
    # for every active account that existed at cutover).
    target_newsrooms = if @scoped_newsroom_id
      # Manual sync from a single newsroom's UI: scope to that newsroom only.
      # Validate the requested newsroom is actually subscribed; otherwise the
      # ingestion would run against an orphaned row space.
      scoped = x_account.active_newsrooms.where(id: @scoped_newsroom_id).to_a
      if scoped.empty?
        log_warn "Newsroom##{@scoped_newsroom_id} not actively subscribed to @#{x_account.username} — refusing scoped sync"
        complete_processing_run!(final_step: "newsroom_not_subscribed")
        return
      end
      scoped
    else
      x_account.active_newsrooms.to_a
    end

    if target_newsrooms.empty?
      log_warn "No active newsroom subscriptions for @#{x_account.username} — skipping fan-out"
      Sentry.capture_message(
        "XIngestionJob: x_account has no active newsroom subscriptions",
        level: :warning,
        extra: { x_account_id: x_account.id, username: x_account.username }
      )
      complete_processing_run!(final_step: "no_active_newsroom_subscriptions")
      return
    end
    log "  Fan-out across #{target_newsrooms.count} newsroom(s): #{target_newsrooms.map(&:slug).join(', ')}#{@scoped_newsroom_id ? ' (scoped)' : ''}"

    if @sequential
      process_sequential(x_account, ingestion_tweets, tweets, target_newsrooms)
    else
      fan_out_concurrent(x_account, ingestion_tweets, target_newsrooms)
    end

    log "Completed sync for @#{x_account.username}"
    complete_processing_run!(final_step: "complete: #{tweets.count} fetched, #{ingestion_tweets.count} to ingest")

  rescue XApiService::RateLimitError => e
    handle_rate_limit(x_account_id, e,
      since_date: since_date, until_date: until_date, skip_fetch: skip_fetch,
      verbose: verbose, sequential: sequential)

  rescue XApiService::ApiError => e
    # Transient API error - don't report to Sentry (re-raise lets retry_on handle it;
    # Sentry auto-captures after retries exhausted)
    log_error "API error for @#{x_account.username}: #{e.message}"
    fail_processing_run!(error: e, final_step: "x_api_error")
    raise
  rescue => e
    Sentry.capture_exception(e, extra: { x_account_id: x_account_id })
    log_error "Unexpected error: #{e.message}"
    log_error e.backtrace.join("\n")
    fail_processing_run!(error: e, final_step: "unexpected_error")
    raise
  ensure
    cleanup_file_logging
  end

  private

  # ═══════════════════════════════════════════════════════════════════════════
  # Rate limit handling - re-enqueue with exponential backoff
  # ═══════════════════════════════════════════════════════════════════════════

  def handle_rate_limit(x_account_id, error, **options)
    if @rate_limit_retries >= XApiService::MAX_RATE_LIMIT_RETRIES
      log_error "Rate limited after #{XApiService::MAX_RATE_LIMIT_RETRIES} retries, giving up"
      fail_processing_run!(error: error, final_step: "rate_limit_exhausted")
      raise error
    end

    delay = error.retry_delay
    next_retry = @rate_limit_retries + 1
    log_warn "Rate limited. Re-enqueueing with #{delay}s delay (retry #{next_retry}/#{XApiService::MAX_RATE_LIMIT_RETRIES})"

    # Re-enqueue with incremented retry count
    self.class.set(wait: delay.seconds).perform_later(
      x_account_id,
      rate_limit_retries: next_retry,
      **options
    )

    complete_processing_run!(final_step: "rate_limited_requeued")
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Sequential mode - runs ProcessJob inline with verbose logging
  # ═══════════════════════════════════════════════════════════════════════════

  def process_sequential(_x_account, ingestion_tweets, all_tweets, target_newsrooms)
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

      # Run ProcessJob inline once per subscribed newsroom — each pass is
      # an independent pipeline writing into its own row space.
      target_newsrooms.each do |newsroom|
        log "  → newsroom: #{newsroom.slug}"
        # Concurrency key is per-newsroom too: GL and RA can process the
        # same conversation in parallel without contention.
        concurrency_key = "#{newsroom.id}:#{xpost.conversation_id || xpost.tweet_id}"
        ProcessJob.perform_now(
          xpost.id, concurrency_key,
          { verbose: @verbose, newsroom_id: newsroom.id }
        )

        ingestion = xpost.ingestions.find_by(newsroom_id: newsroom.id)
        log "    → #{ingestion&.processing_step || 'unknown'}"
        log "    → Post: #{ingestion&.post&.title&.truncate(40) || 'none'}" if ingestion&.post_id
      end
    end
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Concurrent mode - fan out to ProcessJob per XPost
  # Uses conversation_id as concurrency key to prevent duplicate work
  # ═══════════════════════════════════════════════════════════════════════════

  def fan_out_concurrent(_x_account, ingestion_tweets, target_newsrooms)
    job_count = 0
    is_backfill = @since_date.present?

    ingestion_tweets.find_each do |xpost|
      target_newsrooms.each do |newsroom|
        # Per-newsroom concurrency key: ProcessJob.limits_concurrency keys on
        # this string, so GL and RA can process the same conversation_id in
        # parallel without colliding.
        concurrency_key = "#{newsroom.id}:#{xpost.conversation_id || xpost.tweet_id}"
        opts = { newsroom_id: newsroom.id }

        if is_backfill
          # Backfill: route through BulkJob to cap concurrent heavy work
          BulkJob.perform_later("ProcessJob", xpost.id, concurrency_key, opts)
        else
          # Cron: enqueue directly for faster processing
          ProcessJob.perform_later(xpost.id, concurrency_key, opts)
        end
        job_count += 1
      end
    end

    queue_name = is_backfill ? "default (via BulkJob, priority 40)" : "default (direct, priority 40)"
    log "  Fan-out: #{job_count} ProcessJob(s) queued across #{target_newsrooms.count} newsroom(s) to #{queue_name}"
  end

  # ═══════════════════════════════════════════════════════════════════════════
  # Tweet Fetching - incremental or date-range based
  # ═══════════════════════════════════════════════════════════════════════════

  def fetch_tweets(x_account, service)
    if @since_date
      # Date range mode: use archive search
      log "  Fetching tweets via archive search (#{@since_date} -> #{@until_date})..."
      # X API requires end_time to be at least 10 seconds in the past
      end_time = [@until_date.end_of_day, Time.current - 30.seconds].min

      tweets = with_outcome(:x_api, service_name: "x_api") do
        service.search_user_tweets(
          username: x_account.username,
          start_time: @since_date.beginning_of_day,
          end_time: end_time,
          include_retweets: true
        )
      end
      log "  Found #{tweets.count} tweets from archive search"
      tweets
    else
      # Incremental mode: timeline + search fallback
      log "  Fetching tweets#{x_account.last_tweet_id ? " since #{x_account.last_tweet_id}" : " (full history)"}..."
      tweets = with_outcome(:x_api, service_name: "x_api") do
        service.fetch_user_tweets(
          user_id: x_account.user_id,
          since_id: x_account.last_tweet_id
        )
      end

      # Timeline fallback to search (unreliable endpoint)
      if tweets.empty? && x_account.last_synced_at.present?
        search_start = 25.hours.ago
        log "  Timeline returned 0, falling back to search (since #{search_start.strftime('%Y-%m-%d %H:%M')})..."
        search_tweets = with_outcome(:x_api, service_name: "x_api") do
          service.search_user_tweets(
            username: x_account.username,
            start_time: search_start,
            include_retweets: true
          )
        end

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
      tweets
    end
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
