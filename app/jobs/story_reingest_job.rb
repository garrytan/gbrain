# Re-clusters ALL published posts into stories via StoryClusteringService.
#
# Unlike StoryRegenerationJob (which regenerates a single story),
# this job runs the full clustering pipeline globally.
#
# Usage:
#   StoryReingestJob.perform_later
#   StoryReingestJob.perform_later(revision_instructions: "Focus on housing stories")
#
class StoryReingestJob < ApplicationJob
  queue_as :low
  limits_concurrency to: 1, key: -> (**) { "story_reingest" }

  def perform(revision_instructions: nil)
    StoryClusteringService.new.compute!(revision_instructions: revision_instructions)
  end
end
