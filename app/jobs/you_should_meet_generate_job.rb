class YouShouldMeetGenerateJob < ApplicationJob
  include AsyncStatusSafetyNet

  self.priority = Priority::Admin::Waiting

  def safety_net_record = @event
  def safety_net_status_field = :you_should_meet_status
  def safety_net_active_values = %w[generating validating]

  def perform(event_id)
    @event = Event.find(event_id)
    attendee_count = @event.event_invitations.where(status: "confirmed").count
    @event.update!(you_should_meet_status: "generating")
    Rails.logger.info("[YouShouldMeetGenerateJob] Starting for event #{event_id} (#{attendee_count} attendees)")
    start = Process.clock_gettime(Process::CLOCK_MONOTONIC)
    YouShouldMeetService.new(event: @event, verbose: true).generate!
    elapsed = (Process.clock_gettime(Process::CLOCK_MONOTONIC) - start).round(1)
    Rails.logger.info("[YouShouldMeetGenerateJob] Completed for event #{event_id} in #{elapsed}s (#{attendee_count} attendees)")
  end
end
