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
