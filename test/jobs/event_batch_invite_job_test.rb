require "test_helper"

class EventBatchInviteJobTest < ActiveJob::TestCase
  setup do
    @event = events(:launch_party)
    @user = users(:regular_user)
    @invitation = EventInvitation.create!(
      event: @event,
      user: @user,
      status: "awaiting_reply"
    )
    @mock_service = mock("event_email_send_service")
    EventEmailSendService.stubs(:new).returns(@mock_service)
  end

  test "delegates to EventEmailSendService.send_batch! with drip_step 1" do
    @mock_service.expects(:send_batch!).with do |invitations, **kwargs|
      invitations.to_a.map(&:id).include?(@invitation.id) && kwargs[:drip_step] == 1
    end.returns({ sent: 1, failed: 0, skipped: 0, errors: [] })

    EventBatchInviteJob.perform_now(@event.id, [@invitation.id])
  end

  test "handles empty invitation list" do
    @mock_service.expects(:send_batch!).with do |invitations, **kwargs|
      invitations.to_a.empty? && kwargs[:drip_step] == 1
    end.returns({ sent: 0, failed: 0, skipped: 0, errors: [] })

    EventBatchInviteJob.perform_now(@event.id, [])
  end
end
