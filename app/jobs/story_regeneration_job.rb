# Regenerates a Story's title, TLDR, representative post, and per-post commentary via LLM.
#
# Usage:
#   StoryRegenerationJob.perform_later(story.id)
#   StoryRegenerationJob.perform_later(story.id, revision_instructions: "Focus on housing")
#
class StoryRegenerationJob < ApplicationJob
  queue_as :high
  limits_concurrency to: 1, key: ->(story_id, **) { "story_regen_#{story_id}" }

  def perform(story_id, revision_instructions: nil)
    story = Story.find(story_id)
    StoryRegenerationService.new(story).regenerate!(revision_instructions: revision_instructions)
  rescue ActiveRecord::RecordNotFound
    Rails.logger.warn("[StoryRegenerationJob] Story##{story_id} not found, skipping")
  rescue => e
    story&.update_column(:generation_status, "failed") if story&.persisted?
    raise
  end
end
