namespace :x do
  desc "Sync all active X accounts"
  task sync_all: :environment do
    puts "Syncing all active X accounts..."
    XSyncAllJob.perform_now
    puts "Done!"
  end

  desc "Sync a specific X account by username"
  task :sync, [:username] => :environment do |_task, args|
    username = args[:username]&.downcase&.gsub("@", "")

    if username.blank?
      puts "Usage: rails x:sync[username]"
      puts "Example: rails x:sync[garrytan]"
      exit 1
    end

    account = XAccount.find_by(username: username)

    unless account
      puts "X account @#{username} not found. Available accounts:"
      XAccount.all.each do |acc|
        status = acc.active? ? "active" : "inactive"
        puts "  @#{acc.username} (#{status})"
      end
      exit 1
    end

    puts "Syncing @#{username}..."
    XIngestionJob.perform_now(account.id, verbose: true)
    puts "Done!"
  end

  desc "List all X accounts and their sync status"
  task list: :environment do
    puts "X Accounts:"
    puts "-" * 60

    XAccount.all.order(:username).each do |account|
      status = account.active? ? "✓" : "○"
      garry = account.is_garry? ? " ⭐" : ""
      affinity = account.affinity_score
      org = account.organization&.name || "No org"
      synced = account.last_synced_at&.strftime("%Y-%m-%d %H:%M") || "never"

      puts "#{status} @#{account.username}#{garry}"
      puts "    Affinity: #{affinity} | Org: #{org}"
      puts "    Last synced: #{synced}"
      puts ""
    end

    puts "-" * 60
    puts "Total: #{XAccount.count} accounts (#{XAccount.active.count} active)"
  end

  desc "Add a new X account to track"
  task :add, [:username, :org_slug] => :environment do |_task, args|
    username = args[:username]&.downcase&.gsub("@", "")
    org_slug = args[:org_slug]

    if username.blank?
      puts "Usage: rails x:add[username,org_slug]"
      puts "Example: rails x:add[growsf,growsf]"
      exit 1
    end

    org = org_slug.present? ? Organization.find_by(slug: org_slug) : nil
    if org_slug.present? && org.nil?
      puts "Organization '#{org_slug}' not found."
      exit 1
    end

    account = XAccount.find_or_initialize_by(username: username)
    account.organization = org
    account.active = true

    # Try to lookup the user to get display name
    begin
      service = XApiService.new
      user_data = service.lookup_user(username)
      if user_data
        account.user_id = user_data["id"]
        account.display_name = user_data["name"]
      end
    rescue => e
      puts "Warning: Could not lookup user info: #{e.message}"
    end

    if account.save
      puts "✓ Added @#{username}"
      puts "  Organization: #{org&.name || 'None'}"
      puts "  Affinity: #{account.affinity_score}"
    else
      puts "✗ Failed to add @#{username}: #{account.errors.full_messages.join(', ')}"
    end
  end

  desc "Remove an X account from tracking"
  task :remove, [:username] => :environment do |_task, args|
    username = args[:username]&.downcase&.gsub("@", "")

    if username.blank?
      puts "Usage: rails x:remove[username]"
      exit 1
    end

    account = XAccount.find_by(username: username)

    unless account
      puts "X account @#{username} not found."
      exit 1
    end

    if account.destroy
      puts "✓ Removed @#{username}"
    else
      puts "✗ Failed to remove @#{username}"
    end
  end

  desc "Full archive sync (Pro tier) - fetch ALL tweets since a date"
  task :full_sync, [:username, :since_date, :skip_filter] => :environment do |_task, args|
    username = args[:username]&.downcase&.gsub("@", "")
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : Date.new(2026, 1, 1)
    skip_filter = args[:skip_filter] == "true"

    if username.blank?
      puts "Usage: rails 'x:full_sync[username,2026-01-01]'"
      puts "Example: rails 'x:full_sync[garrytan,2026-01-01]'"
      puts "Add 'true' as 3rd arg to skip politics filter"
      exit 1
    end

    account = XAccount.find_by(username: username)
    unless account
      puts "X account @#{username} not found."
      exit 1
    end

    puts "=" * 60
    puts "Full Archive Sync for @#{username}"
    puts "Since: #{since_date}"
    puts "Politics filter: #{skip_filter ? 'OFF' : 'ON'}"
    puts "=" * 60
    puts ""

    x_api = XApiService.new

    # Fetch all tweets using full archive search (Pro tier)
    puts "Fetching tweets from X API (full archive search)..."
    start_time = since_date.beginning_of_day

    tweets = x_api.search_user_tweets(
      username: username,
      start_time: start_time
    )

    puts "Found #{tweets.count} tweets from X API"

    if tweets.empty?
      puts "No tweets found in date range."
      exit 0
    end

    # Apply politics filter (for Garry's account)
    if !skip_filter && username == "garrytan"
      puts "\nApplying politics filter..."
      politics_filter = PoliticsFilterService.new(verbose: true)

      # Convert to format expected by filter
      tweets_for_filter = tweets.map do |t|
        { "full_text" => t["text"], "id_str" => t["id"], "_original" => t }
      end

      filtered = politics_filter.filter_tweets(tweets_for_filter)
      tweets = filtered.map { |t| t["_original"] }

      puts "After filter: #{tweets.count} political tweets\n\n"
    else
      puts ""
    end

    # Process with ThreadIngestionService
    thread_service = ThreadIngestionService.new(account, verbose: true)

    stats = { processed: 0, new: 0, existing: 0, filtered: 0, errors: 0 }

    tweets.each_with_index do |tweet, index|
      tweet_id = tweet["id"]
      tweet_date = tweet["created_at"] ? Time.parse(tweet["created_at"]).strftime("%Y-%m-%d") : "unknown"

      puts "[#{index + 1}/#{tweets.count}] Processing tweet #{tweet_id} (#{tweet_date})..."

      begin
        # Check if exists
        tweet_url = "https://x.com/#{username}/status/#{tweet_id}"
        existing = ContentSource.find_by_url(tweet_url)

        if existing
          stats[:existing] += 1
          # Still process to fill in missing media/context
          thread_service.ingest_tweet_with_context(tweet)
        else
          stats[:new] += 1
          thread_service.ingest_tweet_with_context(tweet)
        end

        stats[:processed] += 1
      rescue => e
        puts "  ERROR: #{e.message}"
        stats[:errors] += 1
      end
    end

    # Update last sync time
    account.update!(last_synced_at: Time.current)

    puts ""
    puts "=" * 60
    puts "Sync Complete!"
    puts "=" * 60
    puts "Processed: #{stats[:processed]}"
    puts "New tweets: #{stats[:new]}"
    puts "Existing (updated): #{stats[:existing]}"
    puts "Errors: #{stats[:errors]}"

    # Show media stats
    media_count = ContentMedia.joins(:content_source)
      .where("content_sources.metadata->>'author_username' = ?", username)
      .where("content_media.created_at > ?", 1.hour.ago)
      .count
    puts "Media downloaded this session: #{media_count}"
  end

  desc "Clean up non-political tweets from database"
  task :cleanup_non_political, [:username, :since_date] => :environment do |_task, args|
    username = args[:username] || "garrytan"
    since_date = args[:since_date] ? Date.parse(args[:since_date]) : nil

    puts "=" * 60
    puts "Cleaning up non-political tweets for @#{username}"
    puts "Since: #{since_date || 'ALL TIME'}"
    puts "=" * 60
    puts ""

    filter = PoliticsFilterService.new(verbose: true)

    # Get tweets to check
    tweets_query = ContentSource.where(source_type: :tweet)
      .where("metadata->>'author_username' = ?", username)

    if since_date
      tweets_query = tweets_query.where("published_at >= ?", since_date)
    end

    total = tweets_query.count
    puts "Found #{total} tweets to check\n\n"

    kept = 0
    deleted = 0

    tweets_query.find_each.with_index do |source, index|
      print "\r[#{index + 1}/#{total}] Checking..."
      $stdout.flush

      tweet_data = {
        "full_text" => source.raw_content,
        "id_str" => source.metadata&.dig("tweet_id")
      }

      result = filter.classify_tweet(tweet_data)

      if result[:is_political]
        kept += 1
        puts "\r[#{index + 1}/#{total}] Kept (#{result[:category]}): #{source.raw_content&.truncate(50)}"
      else
        deleted += 1
        puts "\r[#{index + 1}/#{total}] DELETING (#{result[:category]}): #{source.raw_content&.truncate(50)}"

        # Delete associated records
        ContentBundle.where(root_content_source: source).destroy_all
        ContentBundleItem.where(content_source: source).destroy_all
        TweetLink.where(tweet: source).destroy_all
        TweetLink.where(linked_content: source).destroy_all
        source.content_media.destroy_all
        source.content_chunks.destroy_all
        source.destroy!
      end

      sleep(0.1)  # Rate limit
    end

    puts ""
    puts "=" * 60
    puts "Done! Kept: #{kept}, Deleted: #{deleted}"
    puts "=" * 60
  end

  desc "Test X API connection"
  task test: :environment do
    puts "Testing X API connection..."

    begin
      service = XApiService.new
      user = service.lookup_user("garrytan")

      if user
        puts "✓ API connection successful!"
        puts "  User: #{user['name']} (@#{user['username']})"
        puts "  ID: #{user['id']}"
        puts "  Followers: #{user.dig('public_metrics', 'followers_count')}"
      else
        puts "✗ Could not lookup test user"
      end
    rescue XApiService::ApiError => e
      puts "✗ API error: #{e.message}"
    rescue => e
      puts "✗ Error: #{e.message}"
    end
  end

  desc "Score all unscored content sources"
  task score_all: :environment do
    puts "Scoring unscored content sources..."

    sources = ContentSource.needs_scoring.where.not(raw_content: nil)
    total = sources.count

    puts "Found #{total} unscored content sources"

    sources.find_each.with_index do |source, index|
      print "  [#{index + 1}/#{total}] #{source.title || source.source_url.truncate(50)}... "

      begin
        result = AffinityScoreAgent.new(source).score!
        puts "score: #{result[:score]}"
      rescue => e
        puts "ERROR: #{e.message}"
      end

      # Small delay to avoid rate limits
      sleep 0.5
    end

    puts "Done!"
  end
end
