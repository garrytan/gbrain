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

  test "show displays campaign settings section" do
    get admin_event_path(@event)
    assert_response :success
    assert_select "h2", text: "Email Invite Settings"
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

  test "invite creates invitation and starts drip" do
    user = users(:regular_user)
    assert_difference "EventInvitation.count", 1 do
      assert_enqueued_emails 1 do
        post invite_admin_event_path(@event), params: { user_id: user.id }
      end
    end

    assert_redirected_to admin_event_path(@event)
    invitation = EventInvitation.find_by(event: @event, user: user)
    assert_equal "awaiting_reply", invitation.status
    assert_equal 1, invitation.drip_step
    assert_not_nil invitation.next_drip_at
    assert_not_nil invitation.invited_at
  end

  test "invite does not re-send for already invited user" do
    user = users(:verified_user) # already has an invitation fixture
    assert_no_difference "EventInvitation.count" do
      assert_no_enqueued_emails do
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

  # ─── Campaign Settings ──────────────────────────────────

  test "campaign_settings updates event settings" do
    patch campaign_settings_admin_event_path(@event), params: {
      event: { score_threshold: 50, auto_invite_enabled: false }
    }

    assert_redirected_to admin_event_path(@event)
    @event.reload
    assert_equal 50, @event.score_threshold
    assert_equal false, @event.auto_invite_enabled
  end

  test "campaign_settings rejects invalid threshold" do
    patch campaign_settings_admin_event_path(@event), params: {
      event: { score_threshold: 200 }
    }

    assert_redirected_to admin_event_path(@event)
    assert_match "Failed to save", flash[:alert]
  end

  test "campaign_settings with auto_invite backfills eligible users" do
    user = users(:regular_user)
    Membership.create!(
      user: user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: user,
      screening_status: "completed",
      affinity_score: 75,
      screened_at: Time.current
    )

    assert_difference "EventInvitation.count" do
      patch campaign_settings_admin_event_path(@event), params: {
        event: { score_threshold: 50, auto_invite_enabled: true }
      }
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "1 new invitation sent", flash[:notice]
  end

  # ─── Batch Invite ───────────────────────────────────────

  test "batch_invite_above_threshold invites eligible members" do
    @event.update!(score_threshold: 50)
    user = users(:regular_user)
    Membership.create!(
      user: user,
      status: "active",
      membership_type: "standard",
      activation_source: "admin",
      activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: user,
      screening_status: "completed",
      affinity_score: 75,
      screened_at: Time.current
    )

    assert_difference "EventInvitation.count" do
      assert_enqueued_emails 1 do
        post batch_invite_above_threshold_admin_event_path(@event)
      end
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "invitation", flash[:notice]
  end

  test "batch_invite_above_threshold with no eligible members" do
    @event.update!(score_threshold: 100)

    assert_no_difference "EventInvitation.count" do
      post batch_invite_above_threshold_admin_event_path(@event)
    end

    assert_redirected_to admin_event_path(@event)
  end

  # ─── Drip Templates ──────────────────────────────────────

  test "update_drip_templates saves all 6 fields" do
    patch update_drip_templates_admin_event_path(@event), params: {
      event: {
        drip_1_subject: "Custom subject 1",
        drip_1_body: "Custom body 1 {{first_name}}",
        drip_2_subject: "Custom subject 2",
        drip_2_body: "Custom body 2",
        drip_3_subject: "Custom subject 3",
        drip_3_body: "Custom body 3"
      }
    }

    assert_redirected_to admin_event_path(@event)
    assert_match "Email templates saved", flash[:notice]

    @event.reload
    assert_equal "Custom subject 1", @event.drip_1_subject
    assert_equal "Custom body 1 {{first_name}}", @event.drip_1_body
    assert_equal "Custom subject 2", @event.drip_2_subject
    assert_equal "Custom body 2", @event.drip_2_body
    assert_equal "Custom subject 3", @event.drip_3_subject
    assert_equal "Custom body 3", @event.drip_3_body
  end

  test "update_drip_templates clears fields with blank values" do
    @event.update!(drip_1_subject: "Old subject", drip_1_body: "Old body")

    patch update_drip_templates_admin_event_path(@event), params: {
      event: { drip_1_subject: "", drip_1_body: "" }
    }

    @event.reload
    assert_equal "", @event.drip_1_subject
    assert_equal "", @event.drip_1_body
  end

  test "campaign_settings accepts drip_interval_days" do
    patch campaign_settings_admin_event_path(@event), params: {
      event: { drip_interval_days: 5 }
    }

    assert_redirected_to admin_event_path(@event)
    @event.reload
    assert_equal 5, @event.drip_interval_days
  end

  test "invite uses event drip_interval_days" do
    @event.update!(drip_interval_days: 5)
    user = users(:regular_user)

    post invite_admin_event_path(@event), params: { user_id: user.id }

    invitation = EventInvitation.find_by(event: @event, user: user)
    assert_in_delta 5.days.from_now, invitation.next_drip_at, 5.seconds
  end

  # ─── Location ──────────────────────────────────────────

  test "create accepts location" do
    assert_difference "Event.count" do
      post admin_events_path, params: {
        event: { name: "Location Test", location: "The Pearl, SF" }
      }
    end
    assert_equal "The Pearl, SF", Event.last.location
  end

  test "update accepts location" do
    patch admin_event_path(@event), params: {
      event: { location: "City Hall, SF" }
    }
    assert_redirected_to admin_event_path(@event)
    assert_equal "City Hall, SF", @event.reload.location
  end

  # ─── Confirmation templates ──────────────────────────────

  test "update_drip_templates saves confirmation fields" do
    patch update_drip_templates_admin_event_path(@event), params: {
      event: {
        confirmation_subject: "You're in, {{first_name}}!",
        confirmation_body: "See you at {{event_name}} at {{location}}."
      }
    }

    assert_redirected_to admin_event_path(@event)
    @event.reload
    assert_equal "You're in, {{first_name}}!", @event.confirmation_subject
    assert_equal "See you at {{event_name}} at {{location}}.", @event.confirmation_body
  end

  # ─── Empty state ─────────────────────────────────────────

  test "show with no invitations shows all members as not invited" do
    event = Event.create!(name: "Empty Event")
    get admin_event_path(event)
    assert_response :success
    assert_select ".badge-neutral", minimum: 1
  end
end
