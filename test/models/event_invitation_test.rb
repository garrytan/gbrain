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
