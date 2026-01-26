# DEPRECATED: Channel classification now happens during post generation (v0.12)
# Kept for backward compatibility but does nothing
class ClassifyContentJob < ApplicationJob
  queue_as :default

  def perform(content_bundle_id)
    Rails.logger.info "[ClassifyContentJob] Skipping - classification now happens during post generation"
  end
end
