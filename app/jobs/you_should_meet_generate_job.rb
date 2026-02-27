class YouShouldMeetGenerateJob < ApplicationJob
  queue_as :low

  def perform(event_id)
    event = Event.find(event_id)
    event.update!(you_should_meet_status: "generating")
    YouShouldMeetService.new(event: event).generate!
  rescue => e
    event&.update!(you_should_meet_status: "failed")
    Rails.logger.error("[YouShouldMeetGenerateJob] Failed: #{e.class} - #{e.message}")
    raise
  end
end
