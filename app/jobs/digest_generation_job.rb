class DigestGenerationJob < ApplicationJob
  queue_as :low

  def perform(frequency = "daily", triggered_by = "manual")
    DigestGenerationService.new.generate!(frequency, triggered_by)
  end
end
