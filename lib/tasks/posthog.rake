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
    puts "Per-post breakdown:"
    puts "-" * 90
    printf "%-40s %10s %10s %10s %10s\n", "Slug", "7d Views", "Total", "7d Avg", "Avg Time"
    puts "-" * 90
    Post.published.where.not(view_count_synced_at: nil).order(view_count_7d: :desc).each do |post|
      next unless post.slug.present?
      fmt = ->(secs) { m, s = secs.to_i.divmod(60); m > 0 ? "#{m}m #{s}s" : "#{s}s" }
      avg_7d = post.median_time_on_page_7d&.positive? ? fmt.call(post.median_time_on_page_7d) : "-"
      avg_all = post.median_time_on_page&.positive? ? fmt.call(post.median_time_on_page) : "-"
      printf "%-40s %10s %10s %10s %10s\n",
        post.slug.truncate(40),
        ActiveSupport::NumberHelper.number_to_delimited(post.view_count_7d.to_i),
        ActiveSupport::NumberHelper.number_to_delimited(post.view_count.to_i),
        avg_7d,
        avg_all
    end
    puts "-" * 90

    puts
    puts "Completed at: #{Time.current}"
    puts "Results: #{results[:success]} updated, #{results[:failed]} failed, #{results[:skipped]} skipped"

    exit 1 if results[:failed] > 0
  end
end
