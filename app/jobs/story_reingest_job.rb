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
  queue_as :low
  limits_concurrency to: 1, key: ->(**) { "story_reingest" }

  def perform(revision_instructions: nil)
    result = StoryClusteringService.new.compute!(revision_instructions: revision_instructions)

    # Auto-regenerate stories that have posts missing commentary
    story_ids = Array(result&.dig(:touched_story_ids))
    Story.where(id: story_ids).find_each do |story|
      if story.story_posts.where(commentary: [nil, ""]).exists?
        StoryRegenerationJob.perform_later(story.id)
      end
    end
  end
end
