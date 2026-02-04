namespace :posthog do
  desc "Test PostHog API connectivity"
  task test: :environment do
    puts "Testing PostHog API connection..."
    begin
      PosthogViewSyncService.new.test_connection!
      puts "Success! PostHog API is accessible."
    rescue => e
      puts "FAILED: #{e.message}"
      exit 1
    end
  end

  desc "Sync view counts from PostHog to posts database"
  task sync_views: :environment do
    puts "Syncing view counts from PostHog..."
    puts "Started at: #{Time.current}"
    puts

    results = PosthogViewSyncService.new.sync_all

    puts
    puts "Completed at: #{Time.current}"
    puts "Results: #{results[:success]} updated, #{results[:failed]} failed, #{results[:skipped]} skipped"

    exit 1 if results[:failed] > 0
  end
end
