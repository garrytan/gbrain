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

  test "invalid review_reason rejected" do
    invitation = EventInvitation.new(event: @event, user: @user, status: "awaiting_reply", review_reason: "mystery")
    assert_not invitation.valid?
    assert invitation.errors[:review_reason].any?
  end

  test "review_reason allows nil" do
    invitation = EventInvitation.new(event: @event, user: @user, status: "awaiting_reply", review_reason: nil)
    assert invitation.valid?
  end

  test "seats defaults to 1 and rejects values below 1" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    assert_equal 1, invitation.seats

    invitation.seats = 0
    assert_not invitation.valid?
    assert invitation.errors[:seats].any?
  end

  test "flag_for_review! sets needs_review and review_reason" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    invitation.flag_for_review!("shadow_user")

    assert invitation.needs_review?
    assert_equal "shadow_user", invitation.review_reason
  end

  test "flag_for_review! rejects unknown reasons" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    assert_raises(ArgumentError) { invitation.flag_for_review!("nope") }
  end

  test "clear_review! clears needs_review and review_reason" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply",
                                          needs_review: true, review_reason: "non_member")

    invitation.clear_review!
    assert_not invitation.needs_review?
    assert_nil invitation.review_reason
  end

  test "needs_review scope finds flagged invitations only" do
    flagged = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply",
                                       needs_review: true, review_reason: "non_member")
    # Use a fresh user to avoid colliding with fixtures like admin_user_launch
    other = User.create!(email_address: "scope-test-#{SecureRandom.hex(4)}@example.com",
                         password: SecureRandom.hex(16))
    unflagged = EventInvitation.create!(event: @event, user: other, status: "awaiting_reply")

    scope = EventInvitation.needs_review
    assert_includes scope, flagged
    assert_not_includes scope, unflagged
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
      status: "sent"
    )

    assert_includes invitation.user_emails, ue
  end

  test "latest_email_status returns most recent UserEmail status" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "sent",
      created_at: 2.days.ago
    )
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "failed",
      error_message: "API error",
      created_at: 1.day.ago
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
      error_message: "Resend timeout"
    )

    assert_equal "Resend timeout", invitation.latest_email_error
  end

  test "latest_email_error returns nil when no failures" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "sent"
    )

    assert_nil invitation.latest_email_error
  end

  test "destroying invitation nullifies user_emails" do
    invitation = EventInvitation.create!(event: @event, user: @user, status: "awaiting_reply")
    ue = UserEmail.create!(
      event_invitation: invitation, user: @user,
      email_type: "event_invitation", status: "sent"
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
end
