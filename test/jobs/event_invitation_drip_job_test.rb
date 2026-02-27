require "test_helper"

class EventInvitationDripJobTest < ActiveJob::TestCase
  setup do
    @event = events(:launch_party)
    @user = users(:regular_user)
    @invitation = EventInvitation.create!(
      event: @event,
      user: @user,
      status: "awaiting_reply",
      drip_step: 1,
      next_drip_at: 1.hour.ago
    )
    # Stub service — drip job delegates to EventEmailSendService
    @mock_service = mock("event_email_send_service")
    @mock_service.stubs(:send_single!)
    EventEmailSendService.stubs(:new).returns(@mock_service)
  end

  # ─── Delegation to service ──────────────────────────────

  test "sends drip_2 for step 1 invitation via service" do
    @mock_service.expects(:send_single!).with(@invitation, drip_step: 2)

    EventInvitationDripJob.perform_now(@invitation.id)
  end

  test "sends drip_3 for step 2 invitation via service" do
    @invitation.update!(drip_step: 2)
    @mock_service.expects(:send_single!).with(@invitation, drip_step: 3)

    EventInvitationDripJob.perform_now(@invitation.id)
  end

  # ─── Guards (RSVP status + drip state) ──────────────────

  test "skips confirmed invitations" do
    @invitation.update!(status: "confirmed")
    @mock_service.expects(:send_single!).never

    EventInvitationDripJob.perform_now(@invitation.id)
  end

  test "skips declined invitations" do
    @invitation.update!(status: "declined")
    @mock_service.expects(:send_single!).never

    EventInvitationDripJob.perform_now(@invitation.id)
  end

  test "skips completed drip campaigns" do
    @invitation.update!(drip_step: 3)
    @mock_service.expects(:send_single!).never

    EventInvitationDripJob.perform_now(@invitation.id)
  end

  test "handles missing invitation gracefully" do
    assert_nothing_raised do
      EventInvitationDripJob.perform_now(-1)
    end
  end
end
