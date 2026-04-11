require "test_helper"

class EventWaitlistEntryTest < ActiveSupport::TestCase
  setup do
    @event = events(:launch_party)
    @user = users(:regular_user)
  end

  # ─── Associations ────────────────────────────────────────

  test "belongs to event and user" do
    entry = EventWaitlistEntry.create!(event: @event, user: @user)
    assert_equal @event, entry.event
    assert_equal @user, entry.user
  end

  # ─── Uniqueness ──────────────────────────────────────────

  test "enforces uniqueness on event_id and user_id" do
    EventWaitlistEntry.create!(event: @event, user: @user)
    duplicate = EventWaitlistEntry.new(event: @event, user: @user)
    assert_not duplicate.valid?
    assert duplicate.errors[:user_id].any?
  end

  test "unique constraint at DB level" do
    EventWaitlistEntry.create!(event: @event, user: @user)
    duplicate = EventWaitlistEntry.new(event: @event, user: @user)
    assert_raises(ActiveRecord::RecordNotUnique) { duplicate.save!(validate: false) }
  end

  test "same user can join waitlist for different events" do
    other_event = Event.create!(name: "Other Event #{SecureRandom.hex(4)}")
    EventWaitlistEntry.create!(event: @event, user: @user)
    entry2 = EventWaitlistEntry.create!(event: other_event, user: @user)
    assert entry2.persisted?
  end

  # ─── Token Generation & Verification ─────────────────────

  test "generate_waitlist_token produces a non-empty string" do
    token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    assert token.is_a?(String)
    assert token.present?
  end

  test "verify_waitlist_token round-trips correctly" do
    token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    payload = EventWaitlistEntry.verify_waitlist_token(token)

    assert_equal @user.id, payload[:user_id]
    assert_equal @event.id, payload[:event_id]
  end

  test "verify_waitlist_token returns nil for tampered token" do
    token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    assert_nil EventWaitlistEntry.verify_waitlist_token(token.reverse)
  end

  test "verify_waitlist_token returns nil for garbage input" do
    assert_nil EventWaitlistEntry.verify_waitlist_token("not-a-real-token")
    assert_nil EventWaitlistEntry.verify_waitlist_token("")
  end

  test "verify_waitlist_token returns nil for expired token" do
    token = nil
    travel_to 31.days.ago do
      token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    end
    assert_nil EventWaitlistEntry.verify_waitlist_token(token)
  end

  test "token still valid just before expiry" do
    token = nil
    travel_to 29.days.ago do
      token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    end
    payload = EventWaitlistEntry.verify_waitlist_token(token)
    assert_not_nil payload
    assert_equal @user.id, payload[:user_id]
  end

  test "waitlist token is not valid as RSVP token" do
    token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    assert_nil EventInvitation.verify_rsvp_token(token)
  end

  # ─── Event association ──────────────────────────────────

  test "event has_many event_waitlist_entries" do
    entry = EventWaitlistEntry.create!(event: @event, user: @user)
    assert_includes @event.event_waitlist_entries, entry
  end

  test "destroying event destroys waitlist entries" do
    event = Event.create!(name: "Temp Event #{SecureRandom.hex(4)}")
    EventWaitlistEntry.create!(event: event, user: @user)
    assert_difference "EventWaitlistEntry.count", -1 do
      event.destroy
    end
  end
end
