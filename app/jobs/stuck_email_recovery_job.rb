class StuckEmailRecoveryJob < ApplicationJob
  queue_as :low

  def perform
    StuckEmailDetector.new.detect_and_recover!
  end
end
