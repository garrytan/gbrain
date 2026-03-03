require "test_helper"

class EventAutoInviteJobTest < ActiveJob::TestCase
  setup do
    @event = events(:launch_party)
    @event.update!(auto_invite_enabled: true, score_threshold: 50)
    @user = users(:regular_user)
    # Stub service — auto-invite job delegates to EventEmailSendService
    @mock_service = mock("event_email_send_service")
    @mock_service.stubs(:send_single!)
    EventEmailSendService.stubs(:new).returns(@mock_service)
  end

  # ─── Happy path ─────────────────────────────────────────

  test "creates invitation and sends via service for eligible user" do
    setup_eligible_user!
    @mock_service.expects(:send_single!).once

    assert_difference "EventInvitation.count", 1 do
      EventAutoInviteJob.perform_now(@user.id)
    end

    invitation = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "awaiting_reply", invitation.status
  end

  # ─── Guard: score below threshold ──────────────────────

  test "skips user below threshold" do
    setup_membership!
    ApplicantScreening.create!(
      user: @user, screening_status: "completed",
      affinity_score: 30, screened_at: Time.current
    )
    @mock_service.expects(:send_single!).never

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  # ─── Guard: already invited ─────────────────────────────

  test "skips already invited user" do
    setup_eligible_user!
    EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    @mock_service.expects(:send_single!).never

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  # ─── Guard: auto_invite disabled ────────────────────────

  test "skips events without auto_invite_enabled" do
    @event.update!(auto_invite_enabled: false)
    setup_eligible_user!
    @mock_service.expects(:send_single!).never

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  # ─── Guard: missing user / no membership ────────────────

  test "handles missing user gracefully" do
    assert_nothing_raised do
      EventAutoInviteJob.perform_now(-1)
    end
  end

  test "skips user without active membership" do
    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  # ─── Guard: event notifications opted out ───────────────

  test "skips user who opted out of event notifications" do
    setup_eligible_user!
    @user.update!(event_notifications: false)
    @mock_service.expects(:send_single!).never

    assert_no_difference "EventInvitation.count" do
      EventAutoInviteJob.perform_now(@user.id)
    end
  end

  # ─── Per-event error rescue ─────────────────────────────

  test "continues after service error for one event" do
    setup_eligible_user!
    @mock_service.stubs(:send_single!).raises(RuntimeError, "Resend API error")

    # Job should NOT raise — rescue catches per-event errors
    assert_nothing_raised do
      EventAutoInviteJob.perform_now(@user.id)
    end

    # Invitation was still created (error happens after create)
    assert EventInvitation.exists?(event: @event, user: @user)
  end

  private

  def setup_membership!
    Membership.create!(
      user: @user, status: "active", membership_type: "standard",
      activation_source: "admin", activated_at: Time.current,
      expires_at: 1.year.from_now
    )
  end

  def setup_eligible_user!
    setup_membership!
    ApplicantScreening.create!(
      user: @user, screening_status: "completed",
      affinity_score: 75, screened_at: Time.current
    )
  end
end
