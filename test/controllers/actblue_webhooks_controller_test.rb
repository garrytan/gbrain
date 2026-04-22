require "test_helper"

class ActblueWebhooksControllerTest < ActionDispatch::IntegrationTest
  setup do
    @event = events(:launch_party)
    @event.update!(
      ticketing_mode: "actblue",
      actblue_form_url: "https://secure.actblue.com/donate/launch-party-test",
      ticket_tiers: [
        { "name" => "Reserved Seat (GA)", "amount_cents" => 10000 },
        { "name" => "Standing Room Only", "amount_cents" => 5000 }
      ]
    )
    @user = users(:verified_user)
    @invitation = event_invitations(:verified_user_launch)
    ensure_active_member(@user)
    # Default: no configured credentials → local env auth-off fallback.
    # Individual auth tests call stub_credentials(...) to override.
    stub_credentials(username: nil, password: nil)
  end

  teardown do
    Rails.application.unstub(:credentials)
  end

  # ── auth ─────────────────────────────────────────────────────────────────

  test "unauthorized when basic auth is required but missing — does NOT persist a webhook event row" do
    stub_credentials(username: "ab-user", password: "ab-pass")

    # Unauthorized requests must not create DB rows — this prevents an
    # attacker from spamming the webhook endpoint and filling the table.
    assert_no_difference "ActblueWebhookEvent.count" do
      post webhooks_actblue_path, params: real_payload.to_json, headers: json_headers
    end
    assert_response :unauthorized
  end

  test "unauthorized when basic auth credentials are wrong — no webhook event row" do
    stub_credentials(username: "ab-user", password: "ab-pass")

    assert_no_difference "ActblueWebhookEvent.count" do
      post webhooks_actblue_path,
        params: real_payload.to_json,
        headers: json_headers.merge("Authorization" => basic_auth("ab-user", "wrong"))
    end
    assert_response :unauthorized
  end

  test "unauthorized short password (secure_compare length mismatch) does not crash and does not persist" do
    stub_credentials(username: "ab-user", password: "long-expected-password")

    assert_no_difference "ActblueWebhookEvent.count" do
      post webhooks_actblue_path,
        params: real_payload.to_json,
        headers: json_headers.merge("Authorization" => basic_auth("ab-user", "x"))
    end
    assert_response :unauthorized
  end

  test "accepts webhook with valid basic auth credentials" do
    stub_credentials(username: "ab-user", password: "secret-123")

    post webhooks_actblue_path,
      params: real_payload.to_json,
      headers: json_headers.merge("Authorization" => basic_auth("ab-user", "secret-123"))
    assert_response :ok
    assert_equal true, ActblueWebhookEvent.last.auth_ok
  end

  test "does not require authentication in local env without configured creds" do
    post webhooks_actblue_path, params: real_payload.to_json, headers: json_headers
    assert_response :ok
  end

  # ── parsing + classification ─────────────────────────────────────────────

  test "processes real payload and marks invitation paid at the matching tier" do
    assert_difference -> { ActblueWebhookEvent.count } => 1 do
      post webhooks_actblue_path,
        params: real_payload(amount: "100.0").to_json,
        headers: json_headers
    end
    assert_response :ok

    @invitation.reload
    assert_equal "paid", @invitation.payment_status
    assert_equal "confirmed", @invitation.status
    assert_equal 10000, @invitation.amount_cents
    assert_equal "Reserved Seat (GA)", @invitation.actblue_tier_name
    assert_equal "AB-TEST-42", @invitation.actblue_receipt_id

    row = ActblueWebhookEvent.last
    assert_equal "processed", row.match_status
    assert_equal @event, row.event
    assert_equal @invitation, row.event_invitation
    assert_equal 10000, row.amount_cents
    assert_equal @user.email_address, row.donor_email
  end

  test "returns bad_request for invalid JSON but still logs webhook event" do
    assert_difference "ActblueWebhookEvent.count", 1 do
      post webhooks_actblue_path, params: "not json", headers: json_headers
    end
    assert_response :bad_request
    assert_equal "invalid_payload", ActblueWebhookEvent.last.match_status
  end

  test "skips non-approved contributions" do
    post webhooks_actblue_path,
      params: real_payload(status: "refunded").to_json,
      headers: json_headers
    assert_response :ok

    row = ActblueWebhookEvent.last
    assert_equal "skipped_non_approved", row.match_status
    assert_equal "unpaid", @invitation.reload.payment_status
  end

  test "unmatched form slug" do
    post webhooks_actblue_path,
      params: real_payload(form_slug: "some-other-form").to_json,
      headers: json_headers
    assert_response :ok
    assert_equal "unmatched_form", ActblueWebhookEvent.last.match_status
    assert_equal "unpaid", @invitation.reload.payment_status
  end

  test "routes to event via alternate_form_slugs when primary slug does not match" do
    @event.update!(alternate_form_slugs: ["replacement-form-slug"])

    post webhooks_actblue_path,
      params: real_payload(amount: "100.0", form_slug: "replacement-form-slug").to_json,
      headers: json_headers

    assert_response :ok
    webhook_event = ActblueWebhookEvent.last
    assert_equal @event.id, webhook_event.event_id
    assert_equal "processed", webhook_event.match_status
    assert_equal "paid", @invitation.reload.payment_status
  end

  test "multi_lineitem transactions are flagged and not auto-processed" do
    payload = real_payload
    payload[:lineitems] = [
      { sequence: 0, amount: "100.0", committeeName: "Garry's List Action" },
      { sequence: 1, amount: "50.0", committeeName: "Garry's List Action" }
    ]

    post webhooks_actblue_path, params: payload.to_json, headers: json_headers
    assert_response :ok

    row = ActblueWebhookEvent.last
    assert_equal "multi_lineitem", row.match_status
    assert_equal "unpaid", @invitation.reload.payment_status
  end

  test "custom_amount when amount does not match any tier; invitation is flagged for review" do
    post webhooks_actblue_path,
      params: real_payload(amount: "1.0").to_json,
      headers: json_headers
    assert_response :ok

    row = ActblueWebhookEvent.last
    assert_equal "custom_amount", row.match_status

    # Existing invitation is reused and flagged. Admin adjudicates from the
    # event admin page rather than the webhook inbox.
    @invitation.reload
    assert_equal "paid", @invitation.payment_status
    assert @invitation.needs_review?
    assert_equal "custom_amount", @invitation.review_reason
  end

  test "unmatched_no_user when donor email has no matching user; shadow user is created" do
    unknown = "stranger.#{SecureRandom.hex(4)}@example.com"

    assert_difference "User.count", 1 do
      post webhooks_actblue_path,
        params: real_payload(donor_email: unknown).to_json,
        headers: json_headers
    end
    assert_response :ok
    assert_equal "unmatched_no_user", ActblueWebhookEvent.last.match_status
    assert_equal "unpaid", @invitation.reload.payment_status

    shadow = User.find_by_email_or_canonical(unknown)
    assert_equal "actblue_webhook", shadow.discovered_via
  end

  test "non-member with matching tier auto-confirms" do
    # verified_user's membership gets revoked — they can still show up but aren't a member.
    # They pay a recognized tier amount → auto-confirm as paying guest (no membership
    # granted; the "Non-member" pill in the admin list derives from display_member_status).
    @user.membership.delete
    @user.reload

    post webhooks_actblue_path,
      params: real_payload(amount: "100.0", donor_email: @user.email_address).to_json,
      headers: json_headers
    assert_response :ok
    assert_equal "processed", ActblueWebhookEvent.last.match_status

    @invitation.reload
    assert_equal "paid", @invitation.payment_status
    assert_equal "confirmed", @invitation.status
    assert_not @invitation.needs_review?
  end

  test "auto-creates EventInvitation for a member with no prior invitation" do
    @invitation.destroy

    assert_difference "EventInvitation.count", 1 do
      post webhooks_actblue_path,
        params: real_payload(amount: "100.0").to_json,
        headers: json_headers
    end
    assert_response :ok
    assert_equal "processed", ActblueWebhookEvent.last.match_status

    created = EventInvitation.find_by(event: @event, user: @user)
    assert_equal "paid", created.payment_status
    assert_equal "confirmed", created.status
    assert_equal "Reserved Seat (GA)", created.actblue_tier_name
  end

  test "matches member via linked email" do
    linked = "linked.#{SecureRandom.hex(4)}@example.com"
    LinkedEmail.create!(user: @user, email: linked, source: "manual", verified_at: Time.current)

    post webhooks_actblue_path,
      params: real_payload(amount: "100.0", donor_email: linked).to_json,
      headers: json_headers
    assert_response :ok
    assert_equal "processed", ActblueWebhookEvent.last.match_status
    assert_equal "paid", @invitation.reload.payment_status
  end

  test "is idempotent for duplicate receipt replay" do
    post webhooks_actblue_path,
      params: real_payload(amount: "100.0").to_json,
      headers: json_headers
    assert_response :ok
    first_invitation_id = @invitation.reload.id

    assert_difference "ActblueWebhookEvent.count", 1 do
      post webhooks_actblue_path,
        params: real_payload(amount: "100.0").to_json,
        headers: json_headers
    end
    assert_response :ok

    @invitation.reload
    assert_equal "paid", @invitation.payment_status
    assert_equal 10000, @invitation.amount_cents
    assert_equal first_invitation_id, @invitation.id
  end

  # ── helpers ──────────────────────────────────────────────────────────────

  private

  def json_headers
    { "Content-Type" => "application/json" }
  end

  def basic_auth(user, pass)
    ActionController::HttpAuthentication::Basic.encode_credentials(user, pass)
  end

  def stub_credentials(username:, password:)
    credentials_mock = mock
    credentials_mock.stubs(:dig).returns(nil)
    credentials_mock.stubs(:dig).with(:actblue, :webhook_username).returns(username)
    credentials_mock.stubs(:dig).with(:actblue, :webhook_password).returns(password)
    Rails.application.stubs(:credentials).returns(credentials_mock)
  end

  def ensure_active_member(user)
    if user.membership
      user.membership.update_column(:status, "active") unless user.membership.status == "active"
    else
      now = Time.current
      ActiveRecord::Base.connection.execute(<<~SQL)
        INSERT INTO memberships (user_id, status, created_at, updated_at)
        VALUES (#{user.id}, 'active', '#{now.to_fs(:db)}', '#{now.to_fs(:db)}')
      SQL
      user.reload
    end
  end

  # Mirrors the real ActBlue 2026 payload shape captured via webhook.site.
  # Tests override individual fields via keyword args.
  def real_payload(amount: "1.0", status: "approved", form_slug: nil, donor_email: nil)
    form_slug ||= @event.actblue_form_slug
    donor_email ||= @user.email_address

    {
      donor: {
        firstname: "Test",
        lastname: "Donor",
        addr1: "321 w 54th st",
        city: "New York",
        state: "NY",
        zip: "10019",
        country: "United States",
        employerData: {
          employer: "Garry's List",
          occupation: "Software Engineer"
        },
        email: donor_email
      },
      contribution: {
        createdAt: "2026-04-12T00:04:01-04:00",
        orderNumber: "AB-TEST-42",
        contributionForm: form_slug,
        refcodes: {},
        refcode: nil,
        status: status,
        isRecurring: false,
        uniqueIdentifier: "a6741bf3-5dd5-44c7-95a0-686e2f099e64"
      },
      lineitems: [
        {
          sequence: 0,
          entityId: 224192,
          committeeName: "Garry's List Action",
          amount: amount,
          paidAt: "2026-04-12T00:04:07-04:00",
          lineitemId: 791775677
        }
      ],
      form: {
        name: form_slug,
        kind: "event",
        managingEntityName: "Garry's List Action"
      }
    }
  end
end
