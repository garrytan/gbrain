require "test_helper"

class EventRsvpsControllerTest < ActionDispatch::IntegrationTest
  setup do
    @event = events(:launch_party)
    @user = users(:verified_user)
    @invitation = event_invitations(:verified_user_launch)
    @token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
  end

  # ─── GET /rsvp/:token (show) ────────────────────────────

  test "show renders landing page with valid token" do
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match @event.name, response.body
    assert_match "Yes, I", response.body  # "Yes, I'll be there" (apostrophe HTML-encoded)
    assert_match "No, can", response.body  # "No, can't make it"
  end

  test "show renders expired error for invalid token" do
    get event_rsvp_path(token: "bad-token")
    assert_response :unprocessable_entity
    assert_match "expired", response.body.downcase
  end

  test "show renders expired error for expired token" do
    old_token = nil
    travel_to 31.days.ago do
      old_token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: @event.id)
    end
    get event_rsvp_path(token: old_token)
    assert_response :unprocessable_entity
  end

  test "show renders not found when user missing" do
    token = EventInvitation.generate_rsvp_token(user_id: 999999, event_id: @event.id)
    get event_rsvp_path(token: token)
    assert_response :not_found
  end

  test "show renders not found when event missing" do
    token = EventInvitation.generate_rsvp_token(user_id: @user.id, event_id: 999999)
    get event_rsvp_path(token: token)
    assert_response :not_found
  end

  test "show renders blocked for blocked user" do
    blocked = users(:blocked_user)
    EventInvitation.create!(event: @event, user: blocked)
    token = EventInvitation.generate_rsvp_token(user_id: blocked.id, event_id: @event.id)
    get event_rsvp_path(token: token)
    assert_response :forbidden
  end

  test "show renders already confirmed state" do
    @invitation.confirm!
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "Already Confirmed", response.body
    assert_match "Cancel RSVP", response.body
  end

  test "show renders already declined state" do
    @invitation.decline!
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "Invitation Declined", response.body
    assert_match "RSVP Yes", response.body
  end

  test "show does not require authentication" do
    # No sign_in_as call — should still work
    get event_rsvp_path(token: @token)
    assert_response :success
  end

  # ─── POST /rsvp/:token (update) ────────────────────────

  test "update confirms RSVP" do
    post event_rsvp_path(token: @token), params: { response: "confirm", date_of_birth: "1990-01-15" }
    assert_response :success
    assert_match "You're in!", response.body
    assert_equal "confirmed", @invitation.reload.status
  end

  test "update declines RSVP" do
    post event_rsvp_path(token: @token), params: { response: "decline", date_of_birth: "1990-01-15" }
    assert_response :success
    assert_match "Got it", response.body
    assert_equal "declined", @invitation.reload.status
  end

  test "update creates session for unauthenticated user" do
    post event_rsvp_path(token: @token), params: { response: "confirm", date_of_birth: "1990-01-15" }
    assert_response :success
    assert cookies[CookieNames.session].present?
  end

  test "update handles expired token" do
    post event_rsvp_path(token: "bad-token"), params: { response: "confirm" }
    assert_response :unprocessable_entity
  end

  test "update handles missing invitation" do
    @invitation.destroy!
    post event_rsvp_path(token: @token), params: { response: "confirm" }
    assert_response :not_found
  end

  test "update rejects at capacity" do
    @event.update!(capacity: 1)
    # admin_user_launch is already confirmed, so capacity is full
    post event_rsvp_path(token: @token), params: { response: "confirm", date_of_birth: "1990-01-15" }
    assert_response :unprocessable_entity
    assert_match "capacity", response.body.downcase
    assert_equal "awaiting_reply", @invitation.reload.status
  end

  test "update allows decline even at capacity" do
    @event.update!(capacity: 1)
    @invitation.confirm! # fill the spot with this user
    post event_rsvp_path(token: @token), params: { response: "decline" }
    assert_response :success
    assert_equal "declined", @invitation.reload.status
  end

  test "update allows re-confirm if already confirmed (idempotent)" do
    @invitation.confirm!
    post event_rsvp_path(token: @token), params: { response: "confirm" }
    assert_response :success
    assert_equal "confirmed", @invitation.reload.status
  end

  test "update allows changing from confirmed to declined" do
    @invitation.confirm!
    post event_rsvp_path(token: @token), params: { response: "decline" }
    assert_response :success
    assert_equal "declined", @invitation.reload.status
  end

  test "update allows changing from declined to confirmed" do
    @invitation.decline!
    post event_rsvp_path(token: @token), params: { response: "confirm" }
    assert_response :success
    assert_equal "confirmed", @invitation.reload.status
  end

  test "update handles blocked user" do
    blocked = users(:blocked_user)
    EventInvitation.create!(event: @event, user: blocked)
    token = EventInvitation.generate_rsvp_token(user_id: blocked.id, event_id: @event.id)
    post event_rsvp_path(token: token), params: { response: "confirm" }
    assert_response :forbidden
  end

  test "update rejects invalid response param" do
    post event_rsvp_path(token: @token), params: { response: "maybe" }
    assert_response :unprocessable_entity
  end

  # ─── Confirmation email ──────────────────────────────────

  test "confirm queues confirmation email" do
    assert_enqueued_emails 1 do
      post event_rsvp_path(token: @token), params: { response: "confirm", date_of_birth: "1990-01-15" }
    end
  end

  test "decline does not queue confirmation email" do
    assert_no_enqueued_emails do
      post event_rsvp_path(token: @token), params: { response: "decline", date_of_birth: "1990-01-15" }
    end
  end

  # ─── Location display ────────────────────────────────────

  test "show hides location on landing page (shown only after RSVP)" do
    @event.update!(location: "The Pearl, 601 19th St, SF")
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_no_match(/The Pearl/, response.body)
  end

  test "show displays location on confirmed page" do
    @event.update!(location: "The Pearl, 601 19th St, SF")
    @invitation.confirm!
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "The Pearl", response.body
  end

  # ─── Date of birth ──────────────────────────────────────

  test "landing page shows birthday field" do
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "date_of_birth", response.body
    assert_match "Date of birth", response.body
    assert_match "21 or older", response.body
  end

  test "confirm saves date_of_birth to user" do
    assert_nil @user.date_of_birth
    post event_rsvp_path(token: @token), params: { response: "confirm", date_of_birth: "1990-06-15" }
    assert_response :success
    assert_equal Date.new(1990, 6, 15), @user.reload.date_of_birth
  end

  test "decline saves date_of_birth to user" do
    assert_nil @user.date_of_birth
    post event_rsvp_path(token: @token), params: { response: "decline", date_of_birth: "1995-03-20" }
    assert_response :success
    assert_equal Date.new(1995, 3, 20), @user.reload.date_of_birth
  end

  test "change-mind confirm works without date_of_birth" do
    @user.update!(date_of_birth: Date.new(1990, 1, 1))
    @invitation.decline!
    post event_rsvp_path(token: @token), params: { response: "confirm" }
    assert_response :success
    assert_equal "confirmed", @invitation.reload.status
    assert_equal Date.new(1990, 1, 1), @user.reload.date_of_birth
  end

  test "change-mind decline works without date_of_birth" do
    @user.update!(date_of_birth: Date.new(1990, 1, 1))
    @invitation.confirm!
    post event_rsvp_path(token: @token), params: { response: "decline" }
    assert_response :success
    assert_equal "declined", @invitation.reload.status
    assert_equal Date.new(1990, 1, 1), @user.reload.date_of_birth
  end

  test "does not overwrite existing date_of_birth" do
    @user.update!(date_of_birth: Date.new(1990, 1, 1))
    post event_rsvp_path(token: @token), params: { response: "confirm", date_of_birth: "2000-12-25" }
    assert_response :success
    assert_equal Date.new(1990, 1, 1), @user.reload.date_of_birth
  end

  test "landing page pre-fills birthday if user has one" do
    @user.update!(date_of_birth: Date.new(1990, 6, 15))
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "1990-06-15", response.body
  end

  # ─── Elected official tests ──────────────────────────────

  test "confirm saves elected official to user" do
    post event_rsvp_path(token: @token), params: {
      response: "confirm", date_of_birth: "1990-06-15",
      elected_official: "1", elected_official_office: "Mayor of Mountain View"
    }
    assert_response :success
    @user.reload
    assert @user.elected_official?
    assert_equal "Mayor of Mountain View", @user.elected_official_office
  end

  test "decline saves elected official to user" do
    post event_rsvp_path(token: @token), params: {
      response: "decline", date_of_birth: "1990-06-15",
      elected_official: "1", elected_official_office: "City Council Member"
    }
    assert_response :success
    @user.reload
    assert @user.elected_official?
    assert_equal "City Council Member", @user.elected_official_office
  end

  test "elected official with blank description sets false (server guard)" do
    post event_rsvp_path(token: @token), params: {
      response: "confirm", date_of_birth: "1990-06-15",
      elected_official: "1", elected_official_office: "  "
    }
    assert_response :success
    assert_not @user.reload.elected_official?
  end

  test "unchecked elected official clears existing value" do
    @user.update!(elected_official: true, elected_official_office: "Former mayor")
    post event_rsvp_path(token: @token), params: {
      response: "confirm", date_of_birth: "1990-06-15",
      elected_official: "0"
    }
    assert_response :success
    @user.reload
    assert_not @user.elected_official?
    assert_nil @user.elected_official_office
  end

  test "landing page pre-fills elected official if user has it" do
    @user.update!(elected_official: true, elected_official_office: "State Senator, District 13")
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "State Senator, District 13", response.body
    assert_match "checked", response.body
  end

  test "landing page shows elected official checkbox" do
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "elected official", response.body.downcase
  end

  # ── Press member tests ──

  test "confirm saves press member to user" do
    post event_rsvp_path(token: @token), params: {
      response: "confirm", date_of_birth: "1990-06-15",
      member_of_press: "1", press_outlet: "SF Chronicle", press_role: "Reporter"
    }
    assert_response :success
    @user.reload
    assert @user.member_of_press?
    assert_equal "SF Chronicle", @user.press_outlet
    assert_equal "Reporter", @user.press_role
  end

  test "press member with blank outlet sets false (server guard)" do
    post event_rsvp_path(token: @token), params: {
      response: "confirm", date_of_birth: "1990-06-15",
      member_of_press: "1", press_outlet: "  "
    }
    assert_response :success
    assert_not @user.reload.member_of_press?
  end

  test "unchecked press clears existing value" do
    @user.update!(member_of_press: true, press_outlet: "KQED", press_role: "Editor")
    post event_rsvp_path(token: @token), params: {
      response: "confirm", date_of_birth: "1990-06-15",
      member_of_press: "0"
    }
    assert_response :success
    @user.reload
    assert_not @user.member_of_press?
    assert_nil @user.press_outlet
    assert_nil @user.press_role
  end

  test "landing page shows press member checkbox" do
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "press", response.body.downcase
  end

  # ─── Ticketed event (ActBlue) ──────────────────────────

  test "ticketed event shows Get Tickets button instead of RSVP form" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/test-event")
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "Get Tickets", response.body
    assert_match "secure.actblue.com/donate/test-event", response.body
    assert_match @token, response.body # refcode in URL
    assert_no_match(/Yes, I/, response.body) # No RSVP yes button
  end

  test "ticketed event still allows decline" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/test-event")
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "can't make it", response.body
  end

  test "ticketed event shows payment confirmation when paid" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/test-event")
    @invitation.mark_paid!(receipt_id: "AB-999", amount_cents: 5000, tier_name: "General Admission")
    @invitation.confirm!

    get event_rsvp_path(token: @token)
    assert_response :success
    assert_match "ticket", response.body.downcase
    assert_match "General Admission", response.body
    assert_match "$50.00", response.body
  end

  test "free event is unchanged — no Get Tickets button" do
    assert_equal "free", @event.ticketing_mode
    get event_rsvp_path(token: @token)
    assert_response :success
    assert_no_match(/Get Tickets/, response.body)
    assert_match "Yes, I", response.body
  end

  # ─── Free-ticket bypass guard (CRITICAL) ───
  # Without a backend check, anyone with a ticketed-event RSVP token could
  # POST response=confirm and get a confirmed invitation + confirmation email
  # without ever paying on ActBlue. The UI hides the confirm button, but the
  # endpoint must also refuse the request.
  test "ticketed event rejects direct confirm without paid payment_status" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/bypass-test")
    assert_equal "unpaid", @invitation.payment_status

    post event_rsvp_path(token: @token), params: { response: "confirm" }

    assert_response :unprocessable_entity
    @invitation.reload
    assert_equal "awaiting_reply", @invitation.status
    assert_nil @invitation.confirmed_at
  end

  test "ticketed event allows confirm when invitation is already paid" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/paid-test")
    @invitation.mark_paid!(receipt_id: "AB-TEST-9999", amount_cents: 5000, tier_name: "GA")

    post event_rsvp_path(token: @token), params: { response: "confirm" }

    assert_response :success
    assert_equal "confirmed", @invitation.reload.status
  end

  test "ticketed event still allows decline via POST endpoint" do
    @event.update!(ticketing_mode: "actblue", actblue_form_url: "https://secure.actblue.com/donate/decline-test")

    post event_rsvp_path(token: @token), params: { response: "decline" }

    assert_response :success
    assert_equal "declined", @invitation.reload.status
  end
end
