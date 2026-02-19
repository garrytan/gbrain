require "test_helper"

class Admin::EventsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @event = events(:launch_party)
    sign_in_as @admin
  end

  # ─── Index ────────────────────────────────────────────────

  test "index redirects to show when only one event" do
    get admin_events_path
    assert_redirected_to admin_event_path(@event)
  end

  test "index renders list when multiple events" do
    Event.create!(name: "Second Event")
    get admin_events_path
    assert_response :success
    assert_select "table"
  end

  # ─── Show ─────────────────────────────────────────────────

  test "show renders with members and invitations" do
    get admin_event_path(@event)
    assert_response :success
    assert_select ".stat-card", 5
  end

  test "show displays active members with invitation status" do
    get admin_event_path(@event)
    assert_response :success
    # Admin user has a confirmed invitation (fixture)
    assert_select ".badge-success", text: "Confirmed"
  end

  test "show filters by not_invited" do
    get admin_event_path(@event, status: "not_invited")
    assert_response :success
  end

  test "show filters by awaiting_reply" do
    get admin_event_path(@event, status: "awaiting_reply")
    assert_response :success
  end

  test "show filters by confirmed" do
    get admin_event_path(@event, status: "confirmed")
    assert_response :success
  end

  test "show filters by declined" do
    get admin_event_path(@event, status: "declined")
    assert_response :success
  end

  # ─── Authorization ───────────────────────────────────────

  test "non-admin redirected from index" do
    sign_out
    sign_in_as users(:verified_user)
    get admin_events_path
    assert_redirected_to root_path
  end

  test "non-admin redirected from show" do
    sign_out
    sign_in_as users(:verified_user)
    get admin_event_path(@event)
    assert_redirected_to root_path
  end

  # ─── Invite Action ──────────────────────────────────────

  test "invite creates invitation and enqueues email" do
    user = users(:regular_user)
    # Ensure user has active membership for show page
    assert_difference "EventInvitation.count", 1 do
      assert_enqueued_emails 1 do
        post invite_admin_event_path(@event), params: { user_id: user.id }
      end
    end

    assert_redirected_to admin_event_path(@event)
    invitation = EventInvitation.find_by(event: @event, user: user)
    assert_equal "awaiting_reply", invitation.status
    assert_not_nil invitation.invited_at
  end

  test "invite re-sends email for existing invitation" do
    user = users(:verified_user) # already has an invitation fixture
    assert_no_difference "EventInvitation.count" do
      assert_enqueued_emails 1 do
        post invite_admin_event_path(@event), params: { user_id: user.id }
      end
    end
    assert_redirected_to admin_event_path(@event)
  end

  test "invite requires admin" do
    sign_out
    sign_in_as users(:verified_user)
    post invite_admin_event_path(@event), params: { user_id: users(:regular_user).id }
    assert_redirected_to root_path
  end

  # ─── Empty state ─────────────────────────────────────────

  test "show with no invitations shows all members as not invited" do
    event = Event.create!(name: "Empty Event")
    get admin_event_path(event)
    assert_response :success
    assert_select ".badge-neutral", minimum: 1
  end
end
