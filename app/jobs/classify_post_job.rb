# DEPRECATED (v0.12): Channel classification for generated posts now happens during post generation.
# Manual posts (without content_bundle) can have channels set manually in the admin interface.
class ClassifyPostJob < ApplicationJob
  queue_as :default

  def perform(post_id)
    # No-op: Manual posts don't get auto-classified anymore.
    # Generated posts get channels from the LLM during generation.
    Rails.logger.info "[ClassifyPostJob] Skipping - manual posts should have channels set in admin"
  end
end
