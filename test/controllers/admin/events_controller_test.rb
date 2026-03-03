require "test_helper"

class Admin::EventsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @admin = users(:admin_user)
    @event = events(:launch_party)
    sign_in_as @admin
    # Stub service for actions that send emails inline (invite)
    @mock_service = mock("event_email_send_service")
    @mock_service.stubs(:send_single!)
    EventEmailSendService.stubs(:new).returns(@mock_service)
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

  test "show filters by failed" do
    invitation = event_invitations(:verified_user_launch)
    UserEmail.create!(
      event_invitation: invitation,
      user: invitation.user,
      email_type: "event_invitation",
      status: "failed",
      error_message: "Resend timeout",
      user_context: { "drip_step" => 1 }
    )

    get admin_event_path(@event, status: "failed")
    assert_response :success
  end

  test "show loads email delivery stats" do
    invitation = event_invitations(:verified_user_launch)
    UserEmail.create!(
      event_invitation: invitation,
      user: invitation.user,
      email_type: "event_invitation",
      status: "sent",
      sent_at: 1.day.ago,
      user_context: { "drip_step" => 1 }
    )

    get admin_event_path(@event)
    assert_response :success
    # Email delivery section should be visible
    assert_select "span", text: /sent/
  end

  test "show displays campaign settings section" do
    get admin_event_path(@event)
    assert_response :success
    assert_select "h2", text: "Email Invite Settings"
  end

  test "show displays Opted Out badge for user with event_notifications off" do
    member = users(:verified_user)
    member.update!(event_notifications: false)

    get admin_event_path(@event)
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

  test "invite creates invitation and sends via service" do
    user = users(:regular_user)
    @mock_service.expects(:send_single!).once

    assert_difference "EventInvitation.count", 1 do
      post invite_admin_event_path(@event), params: { user_id: user.id }
    end

    assert_redirected_to admin_event_path(@event)
    invitation = EventInvitation.find_by(event: @event, user: user)
    assert_equal "awaiting_reply", invitation.status
  end

  test "invite does not re-send for already invited user" do
    user = users(:verified_user) # already has an invitation fixture with drip_step: 1
    @mock_service.expects(:send_single!).never

    assert_no_difference "EventInvitation.count" do
      post invite_admin_event_path(@event), params: { user_id: user.id }
    end
    assert_redirected_to admin_event_path(@event)
  end

  test "invite shows error flash on service failure" do
    user = users(:regular_user)
    @mock_service.stubs(:send_single!).raises(RuntimeError, "Resend API timeout")

    post invite_admin_event_path(@event), params: { user_id: user.id }

    assert_redirected_to admin_event_path(@event)
    assert_match "Failed to send invitation", flash[:alert]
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

  test "campaign_settings with auto_invite creates invitations and enqueues job" do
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
      assert_enqueued_with(job: EventBatchInviteJob) do
        patch campaign_settings_admin_event_path(@event), params: {
          event: { score_threshold: 50, auto_invite_enabled: true }
        }
      end
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "queued", flash[:notice]
  end

  test "campaign_settings accepts drip_interval_days" do
    patch campaign_settings_admin_event_path(@event), params: {
      event: { drip_interval_days: 5 }
    }

    assert_redirected_to admin_event_path(@event)
    @event.reload
    assert_equal 5, @event.drip_interval_days
  end

  # ─── Batch Invite ───────────────────────────────────────

  test "batch_invite_above_threshold creates invitations and enqueues job" do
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
      assert_enqueued_with(job: EventBatchInviteJob) do
        post batch_invite_above_threshold_admin_event_path(@event)
      end
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "queued", flash[:notice]
  end

  test "batch_invite_above_threshold with no eligible members" do
    @event.update!(score_threshold: 100)

    assert_no_difference "EventInvitation.count" do
      post batch_invite_above_threshold_admin_event_path(@event)
    end

    assert_redirected_to admin_event_path(@event)
    assert_match "No new eligible", flash[:notice]
  end

  # ─── Retry Failed ───────────────────────────────────────

  test "retry_failed retries failed emails" do
    EventEmailSendService.expects(:retry_failed!).with(@event).returns({ sent: 2, failed: 1, skipped: 0, errors: [] })

    post retry_failed_admin_event_path(@event)

    assert_redirected_to admin_event_path(@event)
    assert_match "2 sent", flash[:notice]
    assert_match "1 failed", flash[:notice]
  end

  test "retry_failed with no failed emails" do
    EventEmailSendService.expects(:retry_failed!).with(@event).returns({ sent: 0, failed: 0, skipped: 0, errors: [] })

    post retry_failed_admin_event_path(@event)

    assert_redirected_to admin_event_path(@event)
    assert_match "No failed emails", flash[:notice]
  end

  # ─── Backfill Invitations ───────────────────────────────

  test "backfill_invitations runs backfill and shows results" do
    EventEmailSendService.expects(:backfill!).with(@event).returns({
      confirmed: 5, reset: 2,
      resent: { sent: 3, failed: 1, skipped: 0, errors: [] }
    })

    post backfill_invitations_admin_event_path(@event)

    assert_redirected_to admin_event_path(@event)
    assert_match "5 confirmed as delivered", flash[:notice]
    assert_match "2 drip steps corrected", flash[:notice]
    assert_match "3 re-sent", flash[:notice]
  end

  test "backfill_invitations with nothing to backfill" do
    EventEmailSendService.expects(:backfill!).with(@event).returns({
      confirmed: 0, reset: 0,
      resent: { sent: 0, failed: 0, skipped: 0, errors: [] }
    })

    post backfill_invitations_admin_event_path(@event)

    assert_redirected_to admin_event_path(@event)
    assert_match "No untracked invitations", flash[:notice]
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
    assert_nil invitation.next_drip_at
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
    # Verify first select has all 3 options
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
end
