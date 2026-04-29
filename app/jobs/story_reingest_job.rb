# Re-clusters ALL published posts into stories via StoryClusteringService,
# then enqueues StoryRegenerationJob for stories with missing commentary.
#
# Pipeline:
#   compute! (cluster posts → stories)
#       │
#       ▼
#   For each touched story with NULL commentary:
#       └─ StoryRegenerationJob (LLM → per-post commentary)
#
# Usage:
#   StoryReingestJob.perform_later
#   StoryReingestJob.perform_later(revision_instructions: "Focus on housing stories")
#
class StoryReingestJob < ApplicationJob
  include CronRunnable

  self.priority = Priority::Admin::Scheduled
  limits_concurrency to: 1, key: ->(**) { "story_reingest" }

  CRON_KEY = "story-clustering"
  CRON_MONITOR_INTERVAL = 1500  # daily (25 hours)

  def perform(revision_instructions: nil)
    perform_with_cron_tracking(revision_instructions: revision_instructions)
  end

  def perform_cron(revision_instructions: nil)
    # Run clustering once per newsroom — Stories are per-newsroom, and the
    # LLM should never see cross-newsroom posts in one clustering call.
    all_touched_story_ids = []
    Newsroom.find_each do |newsroom|
      result = StoryClusteringService.new.compute!(
        newsroom: newsroom,
        revision_instructions: revision_instructions
      )
      all_touched_story_ids.concat(Array(result&.dig(:touched_story_ids)))
    end

    # Auto-regenerate stories that have posts missing commentary
    Story.where(id: all_touched_story_ids).find_each do |story|
      if story.story_posts.where(commentary: [nil, ""]).exists?
        StoryRegenerationJob.perform_later(story.id)
      end
    end
  end
end
