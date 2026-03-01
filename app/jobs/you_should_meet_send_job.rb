class YouShouldMeetSendJob < ApplicationJob
  queue_as :bulk

  def perform(event_id)
    event = Event.find(event_id)
    approved = event.event_meeting_emails.approved
    Rails.logger.info("[YouShouldMeetSendJob] Sending #{approved.count} emails for event=#{event_id}")

    results = ResendBatchSender.new.send_batch!(approved,
      mailer_method: ->(email) { EventMailer.you_should_meet(email) }
    )

    Rails.logger.info("[YouShouldMeetSendJob] Complete: sent=#{results[:sent]} failed=#{results[:failed]} skipped=#{results[:skipped]}")
  end
end
