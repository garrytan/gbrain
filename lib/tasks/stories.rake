namespace :stories do
  desc "Compute story clusters from published posts (daily cronjob)"
  task compute: :environment do
    log_path = Rails.root.join("log/stories_compute.log")
    log_file = File.open(log_path, "w")
    log_file.sync = true
    log = ->(msg) {
      line = "[#{Time.current.strftime('%H:%M:%S.%L')}] #{msg}"
      puts line
      log_file.puts(line)
    }

    begin
      task_start = Time.current
      log.call "═" * 60
      log.call "▶ STORIES COMPUTE"
      log.call "  Log file: #{log_path}"
      log.call "═" * 60

      published_count = Post.published.count
      existing_count = Story.active.count
      log.call "  Published posts: #{published_count}"
      log.call "  Existing active stories: #{existing_count}"
      log.call ""

      service = StoryClusteringService.new(logger: log)
      result = service.compute!

      log.call ""
      log.call "─" * 60
      log.call "  Created: #{result[:created]} stories"
      log.call "  Updated: #{result[:updated]} stories"
      log.call "  Archived: #{result[:archived]} stories"
      log.call ""

      # Summary of current state
      Story.published.by_latest.each do |story|
        log.call "  → \"#{story.title}\" (#{story.post_count} posts, latest #{story.latest_post_at&.strftime('%b %d')})"
        log.call "    Channels: #{story.channels.pluck(:display_name).join(', ')}"
      end

      orphan_count = Post.published.left_joins(:story_posts).where(story_posts: { id: nil }).count
      log.call ""
      log.call "  Orphan posts (no story): #{orphan_count}"

      duration = (Time.current - task_start).round(1)
      log.call ""
      log.call "═" * 60
      log.call "✓ STORIES COMPUTE COMPLETE (#{duration}s)"
      log.call "═" * 60
    rescue => e
      log.call "✗ FATAL: #{e.class}: #{e.message}"
      log.call e.backtrace.first(5).join("\n")
      raise
    ensure
      log_file.close
    end
  end
end
