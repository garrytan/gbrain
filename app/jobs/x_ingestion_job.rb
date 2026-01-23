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

  rescue XApiService::ApiError => e
    log_error "API error for @#{x_account.username}: #{e.message}"
    raise
  rescue => e
    log_error "Unexpected error: #{e.message}"
    log_error e.backtrace.first(5).join("\n")
    raise
  end

  private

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
