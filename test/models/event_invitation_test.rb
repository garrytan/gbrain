require "test_helper"

class EventInvitationTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @user = users(:regular_user)
  end

  # ─── Validations ──────────────────────────────────────────

  test "valid with required fields" do
    invitation = EventInvitation.new(event: @event, user: @user, status: "awaiting_reply")
    assert invitation.valid?
  end

  test "invalid status rejected" do
    invitation = EventInvitation.new(event: @event, user: @user, status: "maybe")
    assert_not invitation.valid?
    assert invitation.errors[:status].any?
  end

  test "unique constraint on event_id and user_id" do
    EventInvitation.create!(event: @event, user: @user)
    duplicate = EventInvitation.new(event: @event, user: @user)
    assert_raises(ActiveRecord::RecordNotUnique) { duplicate.save!(validate: false) }
  end

  # ─── State transitions ───────────────────────────────────

  test "confirm! sets status and timestamps" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")

    invitation.confirm!

    assert_equal "confirmed", invitation.status
    assert_not_nil invitation.responded_at
    assert_not_nil invitation.confirmed_at
  end

  test "decline! sets status and timestamps" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")

    invitation.decline!

    assert_equal "declined", invitation.status
    assert_not_nil invitation.responded_at
    assert_not_nil invitation.declined_at
  end

  test "confirm! stops drip campaign" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    invitation.start_drip!(3)
    assert_not_nil invitation.next_drip_at

    invitation.confirm!

    assert_nil invitation.next_drip_at
  end

  test "decline! stops drip campaign" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    invitation.start_drip!(3)

    invitation.decline!

    assert_nil invitation.next_drip_at
  end

  # ─── Scopes ──────────────────────────────────────────────

  test "awaiting_reply scope" do
    awaiting = EventInvitation.awaiting_reply
    assert awaiting.include?(event_invitations(:verified_user_launch))
    assert_not awaiting.include?(event_invitations(:admin_user_launch))
  end

  test "confirmed scope" do
    confirmed = EventInvitation.confirmed
    assert confirmed.include?(event_invitations(:admin_user_launch))
    assert_not confirmed.include?(event_invitations(:verified_user_launch))
  end

  test "declined scope" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "declined")
    declined = EventInvitation.declined
    assert declined.include?(invitation)
    assert_not declined.include?(event_invitations(:verified_user_launch))
  end

  test "needs_drip scope finds due invitations" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply", drip_step: 1, next_drip_at: 1.hour.ago)
    assert EventInvitation.needs_drip.include?(invitation)
  end

  test "needs_drip scope excludes future drips" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply", drip_step: 1, next_drip_at: 1.day.from_now)
    assert_not EventInvitation.needs_drip.include?(invitation)
  end

  test "needs_drip scope excludes completed drips" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply", drip_step: 3, next_drip_at: 1.hour.ago)
    assert_not EventInvitation.needs_drip.include?(invitation)
  end

  test "needs_drip scope excludes confirmed invitations" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "confirmed", drip_step: 1, next_drip_at: 1.hour.ago)
    assert_not EventInvitation.needs_drip.include?(invitation)
  end

  # ─── Drip Methods ───────────────────────────────────────

  test "start_drip! sets drip_step to 1 and schedules next" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")

    freeze_time do
      invitation.start_drip!(3)

      assert_equal 1, invitation.drip_step
      assert_equal Time.current, invitation.last_drip_at
      assert_equal 3.days.from_now, invitation.next_drip_at
      assert_equal Time.current, invitation.invited_at
    end
  end

  test "advance_drip! increments step and schedules next" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply", drip_step: 1)

    freeze_time do
      invitation.advance_drip!(3)

      assert_equal 2, invitation.drip_step
      assert_equal Time.current, invitation.last_drip_at
      assert_equal 3.days.from_now, invitation.next_drip_at
    end
  end

  test "advance_drip! nils next_drip_at at final step" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply", drip_step: 2)

    invitation.advance_drip!(3)

    assert_equal 3, invitation.drip_step
    assert_nil invitation.next_drip_at
  end

  test "drip_complete? returns true when all drips sent" do
    invitation = EventInvitation.new(drip_step: 3)
    assert invitation.drip_complete?
  end

  test "drip_complete? returns false when drips remaining" do
    invitation = EventInvitation.new(drip_step: 1)
    assert_not invitation.drip_complete?
  end

  test "in_drip? returns true when actively dripping" do
    invitation = EventInvitation.new(drip_step: 1, next_drip_at: 1.day.from_now)
    assert invitation.in_drip?
  end

  test "in_drip? returns false when drip complete" do
    invitation = EventInvitation.new(drip_step: 3, next_drip_at: nil)
    assert_not invitation.in_drip?
  end

  test "in_drip? returns false when not started" do
    invitation = EventInvitation.new(drip_step: 0, next_drip_at: nil)
    assert_not invitation.in_drip?
  end

  # ─── Idempotent Transitions ───────────────────────────────

  test "confirm! is idempotent when already confirmed" do
    invitation = event_invitations(:admin_user_launch) # already confirmed
    original_confirmed_at = invitation.confirmed_at

    travel 1.hour do
      invitation.confirm!
    end

    assert_equal original_confirmed_at, invitation.reload.confirmed_at
  end

  test "decline! is idempotent when already declined" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    invitation.decline!
    original_declined_at = invitation.declined_at

    travel 1.hour do
      invitation.decline!
    end

    assert_equal original_declined_at, invitation.reload.declined_at
  end

  test "can change from confirmed to declined" do
    invitation = event_invitations(:admin_user_launch)
    invitation.decline!
    assert_equal "declined", invitation.reload.status
    assert_not_nil invitation.declined_at
  end

  test "can change from declined to confirmed" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    invitation.decline!
    invitation.confirm!
    assert_equal "confirmed", invitation.reload.status
    assert_not_nil invitation.confirmed_at
  end

  # ─── Token Generation & Verification ──────────────────────

  test "generate_rsvp_token produces a non-empty string" do
    token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    assert token.is_a?(String)
    assert token.present?
  end

  test "verify_rsvp_token round-trips correctly" do
    token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    payload = EventInvitation.verify_rsvp_token(token)

    assert_equal @user.id, payload[:user_id]
    assert_equal @event.id, payload[:event_id]
  end

  test "verify_rsvp_token returns nil for tampered token" do
    token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    assert_nil EventInvitation.verify_rsvp_token(token.reverse)
  end

  test "verify_rsvp_token returns nil for garbage input" do
    assert_nil EventInvitation.verify_rsvp_token("not-a-real-token")
    assert_nil EventInvitation.verify_rsvp_token("")
  end

  test "verify_rsvp_token returns nil for expired token" do
    token = nil
    travel_to 31.days.ago do
      token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    end
    assert_nil EventInvitation.verify_rsvp_token(token)
  end

  test "token still valid just before expiry" do
    token = nil
    travel_to 29.days.ago do
      token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    end
    payload = EventInvitation.verify_rsvp_token(token)
    assert_not_nil payload
    assert_equal @user.id, payload[:user_id]
  end

  # ─── UserEmail association ────────────────────────────────

  test "has_many user_emails" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    ue = UserEmail.create!(
      event_invitation: invitation,
      user: @user,
      email_type: "event_invitation",
      status: "sent",
      user_context: { "drip_step" => 1 }
    )

    assert_includes invitation.user_emails, ue
  end

  test "latest_email_status returns most recent UserEmail status" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "sent",
      user_context: { "drip_step" => 1 }, created_at: 2.days.ago
    )
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "failed",
      error_message: "API error",
      user_context: { "drip_step" => 2 }, created_at: 1.day.ago
    )

    assert_equal "failed", invitation.latest_email_status
  end

  test "latest_email_status returns nil when no UserEmails" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    assert_nil invitation.latest_email_status
  end

  test "latest_email_error returns most recent failed error" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "failed",
      error_message: "Resend timeout",
      user_context: { "drip_step" => 1 }
    )

    assert_equal "Resend timeout", invitation.latest_email_error
  end

  test "latest_email_error returns nil when no failures" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "sent",
      user_context: { "drip_step" => 1 }
    )

    assert_nil invitation.latest_email_error
  end

  test "destroying invitation nullifies user_emails" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    ue = UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "sent",
      user_context: { "drip_step" => 1 }
    )

    invitation.destroy
    assert_nil ue.reload.event_invitation_id
  end

  # ─── Event methods ───────────────────────────────────────

  test "event confirmed_count" do
    assert_equal 1, @event.confirmed_count
  end

  test "event at_capacity?" do
    assert_not @event.at_capacity?

    @event.update!(capacity: 1)
    assert @event.at_capacity?
  end

  # ─── Event validations ──────────────────────────────────

  test "event validates score_threshold range" do
    @event.score_threshold = 101
    assert_not @event.valid?

    @event.score_threshold = -101
    assert_not @event.valid?

    @event.score_threshold = 50
    assert @event.valid?

    @event.score_threshold = nil
    assert @event.valid?
  end

  test "event validates drip_interval_days positive" do
    @event.drip_interval_days = 0
    assert_not @event.valid?

    @event.drip_interval_days = 3
    assert @event.valid?
  end

  # ─── Event auto_invite_eligible_users ───────────────────

  test "auto_invite_eligible_users returns empty when no threshold" do
    @event.score_threshold = nil
    assert_empty @event.auto_invite_eligible_users
  end

  test "auto_invite_eligible_users excludes already invited users" do
    @event.update!(score_threshold: 0)
    user = users(:verified_user) # has active membership + fixture invitation
    # verified_user already has an invitation fixture
    assert_not @event.auto_invite_eligible_users.include?(user)
  end
end
