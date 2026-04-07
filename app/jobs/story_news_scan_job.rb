# Daily cron: runs story-targeted news scans for the top 5 active stories.
# Each story gets its own Exa search (by story title) and LLM clustering
# scored by relevance to THAT story, not generic channel worthiness.
#
# Runs at 8am PT (after story clustering at 7am, news scan at 6am).
# Per-story errors are rescued so one failure doesn't block the rest.
#
class StoryNewsScanJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled

  CRON_KEY = "story-news-scan"
  CRON_MONITOR_INTERVAL = 1500  # 25 hours (daily scan)

  def perform
    perform_with_cron_tracking
  end

  def perform_cron
    stories = Story.where(status: %w[published on_deck]).by_latest.limit(5)
    Rails.logger.info "[StoryNewsScanJob] #{stories.length} stories to scan"

    service = NewsScanService.new(verbose: true)
    stories.each do |story|
      service.run_for_story!(story)
    rescue => e
      Rails.logger.error "[StoryNewsScanJob] Story scan failed for '#{story.title.truncate(30)}': #{e.class}: #{e.message}"
    end
  end
end
