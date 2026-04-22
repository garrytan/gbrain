require "test_helper"

class Admin::EventsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @event = events(:launch_party)
    sign_in_as @admin
  end

  # ─── Index ────────────────────────────────────────────────

  test "index renders event list" do
    get admin_events_path
    assert_response :success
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
    assert_select ".stat-card", 6
  end

  test "show displays active members with invitation status" do
    get admin_event_path(@event)
    assert_response :success
    assert_select "select[name='status'] option[selected][value='confirmed']"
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

  test "show displays invite list section" do
    get admin_event_path(@event)
    assert_response :success
    assert_select "h2", text: "Invite List"
  end

  test "show displays Opted Out badge for user with event_notifications off" do
    member = users(:verified_user)
    member.update!(event_notifications: false)

    # Use status=all explicitly — the event has confirmed invitations so
    # the no-status landing page now defaults to the Confirmed tab, which
    # won't include verified_user (awaiting_reply in the fixture).
    get admin_event_path(@event, status: "all")
    assert_response :success
    assert_select "span.badge-neutral", text: "Opted Out"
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

  test "invite creates invitation and adds to invite list" do
    user = users(:regular_user)

    assert_difference "EventInvitation.count", 1 do
      post invite_admin_event_path(@event), params: { user_id: user.id }
    end

    invitation = EventInvitation.find_by(event: @event, user: user)
    assert_equal "awaiting_reply", invitation.status
    assert_match "added to invite list", flash[:notice]
  end

  test "invite does not duplicate for already invited user" do
    user = users(:verified_user) # already has an invitation fixture

    assert_no_difference "EventInvitation.count" do
      post invite_admin_event_path(@event), params: { user_id: user.id }
    end
  end

  test "invite shows error flash on failure" do
    post invite_admin_event_path(@event), params: { user_id: 999999 }

    assert_match "Failed to add to invite list", flash[:alert]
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

  test "campaign_settings with auto_invite creates invitations synchronously" do
    user = users(:regular_user)
    Membership.create!(
      user: user, status: "active", membership_type: "standard",
      activation_source: "admin", activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: user, screening_status: "completed",
      affinity_score: 75, screened_at: Time.current
    )

    assert_difference "EventInvitation.count" do
      patch campaign_settings_admin_event_path(@event), params: {
        event: { score_threshold: 50, auto_invite_enabled: true }
      }
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "member", flash[:notice]
  end

  # ─── Batch Invite ───────────────────────────────────────

  test "batch_invite_above_threshold creates invitations" do
    @event.update!(score_threshold: 50)
    user = users(:regular_user)
    Membership.create!(
      user: user, status: "active", membership_type: "standard",
      activation_source: "admin", activated_at: Time.current,
      expires_at: 1.year.from_now
    )
    ApplicantScreening.create!(
      user: user, screening_status: "completed",
      affinity_score: 75, screened_at: Time.current
    )

    assert_difference "EventInvitation.count" do
      post batch_invite_above_threshold_admin_event_path(@event)
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "member", flash[:notice]
  end

  test "batch_invite_above_threshold with no eligible members" do
    @event.update!(score_threshold: 100)

    assert_no_difference "EventInvitation.count" do
      post batch_invite_above_threshold_admin_event_path(@event)
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "No new eligible", flash[:notice]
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

  # ─── Date/Time TBD ────────────────────────────────────

  test "create with date only sets time_tbd to true" do
    assert_difference "Event.count" do
      post admin_events_path, params: {
        event: { name: "Date Only Event", event_date_date: "2026-04-27", event_time: "" }
      }
    end
    event = Event.last
    assert event.time_tbd
    assert_equal 2026, event.event_date.year
    assert_equal 4, event.event_date.month
    assert_equal 27, event.event_date.day
  end

  test "create with date and time sets time_tbd to false" do
    assert_difference "Event.count" do
      post admin_events_path, params: {
        event: { name: "Full DateTime Event", event_date_date: "2026-04-27", event_time: "18:30" }
      }
    end
    event = Event.last
    refute event.time_tbd
    # Admin input is interpreted as Pacific Time — assert against the PT wall clock.
    pt = event.event_date.in_time_zone(Event::TIMEZONE)
    assert_equal 18, pt.hour
    assert_equal 30, pt.min
  end

  test "update TBD event with time flips time_tbd to false" do
    @event.update!(
      time_tbd: true,
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 00:00")
    )
    patch admin_event_path(@event), params: {
      event: { event_date_date: "2026-04-27", event_time: "19:00" }
    }
    assert_redirected_to admin_event_path(@event)
    @event.reload
    refute @event.time_tbd
    assert_equal 19, @event.event_date.in_time_zone(Event::TIMEZONE).hour
  end

  test "edit form renders date and time in Pacific Time" do
    # Event stored as a PT wall clock: March 4, 2026 at 7:00 PM Pacific.
    # In UTC this is 2026-03-05 03:00 (PST = UTC-8 in March).
    @event.update!(
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-03-04 19:00"),
      time_tbd: false
    )

    get edit_admin_event_path(@event)
    assert_response :success
    # The form date + time fields must reflect the admin's original PT input,
    # not the raw UTC representation (which would be "2026-03-05" and "03:00").
    assert_select "input[name='event[event_date_date]'][value='2026-03-04']"
    assert_select "input[name='event[event_time]'][value='19:00']"
  end

  test "edit form for TBD event renders the PT calendar date" do
    @event.update!(
      event_date: ActiveSupport::TimeZone[Event::TIMEZONE].parse("2026-04-27 00:00"),
      time_tbd: true
    )

    get edit_admin_event_path(@event)
    assert_response :success
    assert_select "input[name='event[event_date_date]'][value='2026-04-27']"
  end

  test "create with location_confirmed checkbox" do
    assert_difference "Event.count" do
      post admin_events_path, params: {
        event: { name: "Confirmed Location Event", location: "The Pearl, 601 19th St, SF", location_confirmed: "1" }
      }
    end
    assert Event.last.location_confirmed
  end

  # ─── Empty state ─────────────────────────────────────────

  test "show with no invitations shows all members as not invited" do
    event = Event.create!(name: "Empty Event")
    get admin_event_path(event)
    assert_response :success
    assert_select ".badge-neutral", minimum: 1
  end

  # ─── Update Invitation Status ──────────────────────────

  test "update_invitation_status confirms awaiting_reply invitation and sends confirmation email" do
    invitation = event_invitations(:verified_user_launch)
    assert_equal "awaiting_reply", invitation.status

    assert_enqueued_emails 1 do
      patch update_invitation_status_admin_event_path(@event), params: {
        invitation_id: invitation.id, status: "confirmed"
      }
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "Confirmed", flash[:notice]

    invitation.reload
    assert_equal "confirmed", invitation.status
    assert_not_nil invitation.confirmed_at
    assert_not_nil invitation.responded_at
  end

  test "update_invitation_status declines awaiting_reply invitation" do
    invitation = event_invitations(:verified_user_launch)

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "declined"
    }

    assert_redirected_to admin_event_path(@event)
    invitation.reload
    assert_equal "declined", invitation.status
    assert_not_nil invitation.declined_at
    assert_not_nil invitation.responded_at
  end

  test "update_invitation_status reopens confirmed invitation to awaiting_reply" do
    invitation = event_invitations(:admin_user_launch)
    assert_equal "confirmed", invitation.status

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "awaiting_reply"
    }

    assert_redirected_to admin_event_path(@event)
    invitation.reload
    assert_equal "awaiting_reply", invitation.status
    assert_nil invitation.responded_at
    assert_nil invitation.confirmed_at
    assert_nil invitation.declined_at
  end

  test "update_invitation_status rejects invalid status" do
    invitation = event_invitations(:verified_user_launch)

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "garbage"
    }

    assert_redirected_to admin_event_path(@event)
    assert_match "Invalid status", flash[:alert]
    assert_equal "awaiting_reply", invitation.reload.status
  end

  test "update_invitation_status returns 404 for invalid invitation_id" do
    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: 999999, status: "confirmed"
    }
    assert_response :not_found
  end

  test "update_invitation_status requires admin" do
    sign_out
    sign_in_as users(:verified_user)
    invitation = event_invitations(:verified_user_launch)

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "confirmed"
    }

    assert_redirected_to root_path
    assert_equal "awaiting_reply", invitation.reload.status
  end

  test "show renders select dropdown with correct options for invited members" do
    get admin_event_path(@event)
    assert_response :success
    selects = css_select("select[name='status']")
    assert selects.size >= 1, "Expected at least one status select"
    first_select = selects.first
    options = css_select(first_select, "option")
    assert_equal 3, options.size
    assert_equal %w[awaiting_reply confirmed declined], options.map { |o| o["value"] }.sort
  end

  test "update_invitation_status does not send duplicate email for already-confirmed" do
    invitation = event_invitations(:admin_user_launch)
    assert_equal "confirmed", invitation.status

    assert_no_enqueued_emails do
      patch update_invitation_status_admin_event_path(@event), params: {
        invitation_id: invitation.id, status: "confirmed"
      }
    end
    assert_redirected_to admin_event_path(@event)
  end

  test "update_invitation_status does not send confirmation email for ticketed (ActBlue) events" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/launch-party-test")
    invitation = event_invitations(:verified_user_launch)
    assert_equal "awaiting_reply", invitation.status

    assert_no_enqueued_emails do
      patch update_invitation_status_admin_event_path(@event), params: {
        invitation_id: invitation.id, status: "confirmed"
      }
    end

    invitation.reload
    assert_equal "confirmed", invitation.status
  end

  test "update_invitation_status reopen does not send email" do
    invitation = event_invitations(:admin_user_launch)

    assert_no_enqueued_emails do
      patch update_invitation_status_admin_event_path(@event), params: {
        invitation_id: invitation.id, status: "awaiting_reply"
      }
    end
    assert_redirected_to admin_event_path(@event)
  end

  test "update_invitation_status handles RecordInvalid gracefully" do
    invitation = event_invitations(:verified_user_launch)
    EventInvitation.any_instance.stubs(:confirm!).raises(ActiveRecord::RecordInvalid.new(invitation))

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "confirmed"
    }
    assert_redirected_to admin_event_path(@event)
    assert_match "Failed", flash[:alert]
  end

  # ─── Review flow: clearing needs_review + seats updates ──────────────────

  test "update_invitation_status clears needs_review when confirming a flagged invitation" do
    invitation = event_invitations(:verified_user_launch)
    invitation.update!(needs_review: true, review_reason: "non_member")

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "confirmed"
    }

    invitation.reload
    assert_equal "confirmed", invitation.status
    assert_not invitation.needs_review?
    assert_nil invitation.review_reason
  end

  test "update_invitation_status clears needs_review when declining a flagged invitation" do
    invitation = event_invitations(:verified_user_launch)
    invitation.update!(needs_review: true, review_reason: "shadow_user")

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "declined"
    }

    invitation.reload
    assert_equal "declined", invitation.status
    assert_not invitation.needs_review?
    assert_nil invitation.review_reason
  end

  test "update_invitation_status updates seats when seats param is provided" do
    invitation = event_invitations(:verified_user_launch)
    invitation.update!(needs_review: true, review_reason: "repeat_purchase", seats: 1)

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "confirmed", seats: "3"
    }

    invitation.reload
    assert_equal 3, invitation.seats
    assert_equal "confirmed", invitation.status
    assert_not invitation.needs_review?
  end

  test "update_invitation_status rejects seats below 1" do
    invitation = event_invitations(:verified_user_launch)

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "confirmed", seats: "0"
    }

    assert_redirected_to admin_event_path(@event)
    assert_match "Seats", flash[:alert]
    invitation.reload
    assert_equal 1, invitation.seats
  end

  test "update_invitation_status rolls back confirm when clear_review! raises (atomicity)" do
    # Regression for atomicity: confirm! / clear_review! / seats update used
    # to run as 3 separate writes. If clear_review! raised mid-flight, the
    # row could end up confirmed + needs_review: true, which silently
    # double-counts against capacity. The transaction wrapper guarantees
    # either all writes land or none do.
    invitation = event_invitations(:verified_user_launch)
    invitation.update!(status: "awaiting_reply", needs_review: true, review_reason: "non_member")
    original_status = invitation.status

    EventInvitation.any_instance.stubs(:clear_review!).raises(
      ActiveRecord::RecordInvalid.new(invitation)
    )

    patch update_invitation_status_admin_event_path(@event), params: {
      invitation_id: invitation.id, status: "confirmed"
    }

    invitation.reload
    # The status change must have been rolled back along with clear_review!.
    assert_equal original_status, invitation.status,
                 "transaction must roll back confirm! when clear_review! fails"
    assert invitation.needs_review?, "review flag must remain set on rollback"
  end

  test "update_invitation_status writes an AdminAuditEvent with context metadata" do
    invitation = event_invitations(:verified_user_launch)
    invitation.update!(status: "awaiting_reply", needs_review: true, review_reason: "shadow_user")

    assert_difference "AdminAuditEvent.count", 1 do
      patch update_invitation_status_admin_event_path(@event), params: {
        invitation_id: invitation.id, status: "confirmed"
      }
    end

    audit = AdminAuditEvent.order(created_at: :desc).first
    assert_equal @admin, audit.admin_user
    assert_equal invitation.user, audit.target_user
    assert_equal "event_invitation_confirmed", audit.action
    assert_equal @event.id, audit.metadata["event_id"]
    assert_equal "shadow_user", audit.metadata["review_reason"]
    assert_equal true, audit.metadata["needs_review_before"]
  end

  test "update_invitation_status does NOT enqueue confirmation email on transaction rollback" do
    invitation = event_invitations(:verified_user_launch)
    invitation.update!(status: "awaiting_reply")

    EventInvitation.any_instance.stubs(:clear_review!).raises(
      ActiveRecord::RecordInvalid.new(invitation)
    )

    assert_no_enqueued_emails do
      patch update_invitation_status_admin_event_path(@event), params: {
        invitation_id: invitation.id, status: "confirmed"
      }
    end
  end
end
