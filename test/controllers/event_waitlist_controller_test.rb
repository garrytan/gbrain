require "test_helper"

class EventWaitlistControllerTest < ActionDispatch::IntegrationTest
  setup do
    @event = events(:launch_party)
    @user = users(:verified_user)
    @token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
  end

  # ─── Valid token ─────────────────────────────────────────

  test "creates waitlist entry and redirects with waitlisted param" do
    assert_difference "EventWaitlistEntry.count", 1 do
      get event_waitlist_path(token: @token)
    end
    assert_redirected_to root_path(waitlisted: 1)

    entry = EventWaitlistEntry.last
    assert_equal @event.id, entry.event_id
    assert_equal @user.id, entry.user_id
  end

  test "idempotent — second click does not create duplicate" do
    EventWaitlistEntry.create!(event: @event, user: @user)
    assert_no_difference "EventWaitlistEntry.count" do
      get event_waitlist_path(token: @token)
    end
    assert_redirected_to root_path(waitlisted: 1)
  end

  test "creates session for unauthenticated user" do
    get event_waitlist_path(token: @token)
    assert cookies[CookieNames.session].present?
  end

  test "does not require authentication" do
    # No sign_in_as call — should still work
    get event_waitlist_path(token: @token)
    assert_redirected_to root_path(waitlisted: 1)
  end

  # ─── Invalid/expired token ──────────────────────────────

  test "invalid token redirects to root silently" do
    assert_no_difference "EventWaitlistEntry.count" do
      get event_waitlist_path(token: "bad-token")
    end
    assert_redirected_to root_path
  end

  test "expired token redirects to root silently" do
    old_token = nil
    travel_to 31.days.ago do
      old_token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: @event.id)
    end
    assert_no_difference "EventWaitlistEntry.count" do
      get event_waitlist_path(token: old_token)
    end
    assert_redirected_to root_path
  end

  # ─── Missing user/event ─────────────────────────────────

  test "missing user redirects to root" do
    token = EventWaitlistEntry.generate_waitlist_token(user_id: 999999, event_id: @event.id)
    assert_no_difference "EventWaitlistEntry.count" do
      get event_waitlist_path(token: token)
    end
    assert_redirected_to root_path
  end

  test "missing event redirects to root" do
    token = EventWaitlistEntry.generate_waitlist_token(user_id: @user.id, event_id: 999999)
    assert_no_difference "EventWaitlistEntry.count" do
      get event_waitlist_path(token: token)
    end
    assert_redirected_to root_path
  end

  # ─── Blocked user ────────────────────────────────────────

  test "blocked user redirects to root without creating entry" do
    blocked = users(:blocked_user)
    token = EventWaitlistEntry.generate_waitlist_token(user_id: blocked.id, event_id: @event.id)
    assert_no_difference "EventWaitlistEntry.count" do
      get event_waitlist_path(token: token)
    end
    assert_redirected_to root_path
  end
end
