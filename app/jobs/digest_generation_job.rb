class DigestGenerationJob < ApplicationJob
  queue_as :low

  def perform(frequency = "weekly", triggered_by = "manual")
    DigestGenerationService.new.generate!(frequency, triggered_by)
  end
end
