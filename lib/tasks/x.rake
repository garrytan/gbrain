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
