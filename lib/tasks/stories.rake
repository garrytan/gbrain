namespace :stories do
  desc "Cluster posts into stories and regenerate. Default: async via job. SYNC=1 for inline. Usage: bin/rails stories:regenerate / bin/rails 'stories:regenerate[42]' / SYNC=1 bin/rails stories:regenerate"
  task :regenerate, [:story_id] => :environment do |_t, args|
    if args[:story_id].present?
      # Single-story mode: always synchronous
      sync_regenerate(story_ids: [args[:story_id].to_i])
    elsif ENV["SYNC"]
      # Full pipeline, synchronous (blocking with verbose logging)
      sync_regenerate
    else
      # Default: enqueue the job and return immediately
      StoryReingestJob.perform_later
      puts "Enqueued StoryReingestJob. Watch logs or /admin/stories for progress."
    end
  end
end

def sync_regenerate(story_ids: nil)
  log_path = Rails.root.join("log/stories_regenerate.log")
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
    log.call "▶ STORIES REGENERATE (sync)"
    log.call "  Log file: #{log_path}"
    log.call "═" * 60

    if story_ids
      stories = Story.where(id: story_ids).to_a
      log.call "  Single story mode: #{story_ids.join(', ')}"
    else
      # Full pipeline: cluster first, then regenerate touched stories
      log.call ""
      log.call "▶ Phase 1: Clustering"
      log.call "─" * 60

      published_count = Post.published.count
      existing_count = Story.active.count
      log.call "  Published posts: #{published_count}"
      log.call "  Existing active stories: #{existing_count}"

      service = StoryClusteringService.new(logger: log)
      result = service.compute!

      log.call ""
      log.call "  Created: #{result[:created]} stories"
      log.call "  Updated: #{result[:updated]} stories"
      log.call "  Archived: #{result[:archived]} stories"

      # Summary of current state
      log.call ""
      Story.published.by_latest.each do |story|
        log.call "  → \"#{story.title}\" (#{story.post_count} posts, latest #{story.latest_post_at&.strftime('%b %d')})"
        log.call "    Channels: #{story.channels.pluck(:display_name).join(', ')}"
      end

      orphan_count = Post.published.left_joins(:story_posts).where(story_posts: { id: nil }).count
      log.call ""
      log.call "  Orphan posts (no story): #{orphan_count}"

      touched_ids = result[:touched_story_ids] || []
      stories = touched_ids.any? ? Story.where(id: touched_ids).to_a : []
      log.call ""
      log.call "  Stories to regenerate: #{stories.size} (touched by clustering)"
    end

    # Phase 2: Regenerate
    if stories.any?
      log.call ""
      log.call "▶ Phase 2: Regeneration"
      log.call "─" * 60
      log.call "  Stories to regenerate: #{stories.size}"
      log.call ""

      stories.each_with_index do |story, idx|
        step_start = Time.current
        log.call "─" * 60
        log.call "▶ [#{idx + 1}/#{stories.size}] \"#{story.title}\" (#{story.post_count} posts)"

        story.update_column(:generation_status, "generating")

        begin
          service = StoryRegenerationService.new(story, logger: log)
          service.regenerate!

          story.reload
          duration = (Time.current - step_start).round(1)
          log.call "✓ Done (#{duration}s) → \"#{story.title.truncate(60)}\""
          log.call "  TLDR: #{story.tldr.to_s.truncate(100)}"

          commentary_count = story.story_posts.where.not(commentary: nil).count
          log.call "  Commentaries: #{commentary_count}/#{story.post_count}"
        rescue => e
          story.update_column(:generation_status, "failed")
          log.call "✗ FAILED: #{e.class}: #{e.message}"
          log.call e.backtrace.first(3).join("\n")
        end
      end
    else
      log.call ""
      log.call "  No stories to regenerate."
    end

    total_duration = (Time.current - task_start).round(1)
    log.call ""
    log.call "═" * 60
    log.call "✓ STORIES REGENERATE COMPLETE: #{stories.size} stories (#{total_duration}s)"
    log.call "═" * 60
  rescue => e
    log.call "✗ FATAL: #{e.class}: #{e.message}"
    log.call e.backtrace.first(5).join("\n")
    raise
  ensure
    log_file.close
  end
end
