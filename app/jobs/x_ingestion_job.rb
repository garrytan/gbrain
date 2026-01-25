class XIngestionJob < ApplicationJob
  queue_as :default

  def perform(x_account_id, verbose: false)
    @verbose = verbose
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

    tweets.each_with_index do |tweet, index|
      log "  [#{index + 1}/#{tweets.count}] Processing tweet #{tweet['id']}..."
      thread_service.ingest_tweet_with_context(tweet)
    end

    # Update last sync info
    x_account.update!(
      last_tweet_id: tweets.first["id"],
      last_synced_at: Time.current
    )

    log "Completed sync for @#{x_account.username}"

    # For Garry's account, evaluate and generate posts from new bundles
    if x_account.is_garry?
      log "  Evaluating post worthiness and generating drafts..."
      evaluate_and_generate_posts(x_account)
    end

  rescue XApiService::ApiError => e
    log_error "API error for @#{x_account.username}: #{e.message}"
    raise
  rescue => e
    log_error "Unexpected error: #{e.message}"
    log_error e.backtrace.first(5).join("\n")
    raise
  end

  private

  def filter_political_tweets(tweets, username)
    politics_filter = PoliticsFilterService.new(verbose: @verbose)

    # Convert to format expected by filter
    tweets_for_filter = tweets.map do |t|
      { "full_text" => t["text"], "id_str" => t["id"], "_original" => t }
    end

    filtered = politics_filter.filter_tweets(tweets_for_filter, username: username)
    filtered.map { |t| t["_original"] }
  end

  def evaluate_and_generate_posts(x_account)
    # Find bundles from this account that haven't been evaluated yet
    bundles = ContentBundle
      .joins(:root_content_source)
      .where("content_sources.metadata->>'author_username' = ?", x_account.username)
      .where(worthiness_evaluated_at: nil)
      .order(created_at: :desc)
      .limit(50)  # Process most recent 50 unevaluated bundles

    return log("  No new bundles to evaluate") if bundles.empty?

    log "  Found #{bundles.count} bundles to evaluate"

    bundles.each do |bundle|
      begin
        is_worthy = PostWorthinessEvaluator.new(bundle).evaluate!
        if is_worthy
          post = PostGenerationService.new(bundle).generate!
          log "    Bundle #{bundle.id} → Draft post: #{post.title.truncate(50)}"
        end
      rescue => e
        log "    Bundle #{bundle.id} ERROR: #{e.message}"
      end
    end
  end

  def log(message)
    puts message
    $stdout.flush
    Rails.logger.info "[XIngestionJob] #{message}"
  end

  def log_warn(message)
    puts "WARNING: #{message}"
    $stdout.flush
    Rails.logger.warn "[XIngestionJob] #{message}"
  end

  def log_error(message)
    puts "ERROR: #{message}"
    $stdout.flush
    Rails.logger.error "[XIngestionJob] #{message}"
  end
end
