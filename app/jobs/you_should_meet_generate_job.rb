class YouShouldMeetGenerateJob < ApplicationJob
  queue_as :low

  def perform(event_id)
    event = Event.find(event_id)
    attendee_count = event.event_invitations.where(status: "confirmed").count
    event.update!(you_should_meet_status: "generating")
    Rails.logger.info("[YouShouldMeetGenerateJob] Starting for event #{event_id} (#{attendee_count} attendees)")
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    YouShouldMeetService.new(event: event, verbose: true).generate!
    elapsed = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - start).round(1)
    Rails.logger.info("[YouShouldMeetGenerateJob] Completed for event #{event_id} in #{elapsed}s (#{attendee_count} attendees)")
  rescue => e
    event&.update!(you_should_meet_status: "failed")
    Rails.logger.error("[YouShouldMeetGenerateJob] Failed for event #{event_id}: #{e.class} - #{e.message}\n#{e.backtrace&.first(10)&.join("\n")}")
    raise
  end
end
