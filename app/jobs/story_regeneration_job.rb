# Regenerates a Story's title, TLDR, representative post, and per-post commentary via LLM.
#
# Usage:
#   StoryRegenerationJob.perform_later(story.id)
#   StoryRegenerationJob.perform_later(story.id, revision_instructions: "Focus on housing")
#
class StoryRegenerationJob < ApplicationJob
  include AsyncStatusSafetyNet

  self.priority = Priority::Admin::Waiting
  limits_concurrency to: 1, key: ->(story_id, **) { "story_regen_#{story_id}" }

  def safety_net_record = @story

  def perform(story_id, revision_instructions: nil)
    begin
      @story = Story.find(story_id)
    rescue ActiveRecord::RecordNotFound
      Rails.logger.warn("[StoryRegenerationJob] Story##{story_id} not found, skipping")
      return
    end
    StoryRegenerationService.new(@story).regenerate!(revision_instructions: revision_instructions)
  end
end
