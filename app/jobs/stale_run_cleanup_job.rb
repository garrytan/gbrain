class StaleRunCleanupJob < ApplicationJob
  queue_as :low

  def perform
    StaleRunCleanupService.new.detect_and_recover!
  end
end
