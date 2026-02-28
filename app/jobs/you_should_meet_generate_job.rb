class YouShouldMeetGenerateJob < ApplicationJob
  queue_as :low

  def perform(event_id)
    event = Event.find(event_id)
    event.update!(you_should_meet_status: "generating")
    Rails.logger.info("[YouShouldMeetGenerateJob] Starting for event #{event_id}")
    YouShouldMeetService.new(event: event, verbose: true).generate!
    Rails.logger.info("[YouShouldMeetGenerateJob] Completed for event #{event_id}")
  rescue => e
    event&.update!(you_should_meet_status: "failed")
    Rails.logger.error("[YouShouldMeetGenerateJob] Failed: #{e.class} - #{e.message}")
    raise
  end
end
