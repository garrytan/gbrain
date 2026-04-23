require "test_helper"

class UnsubscribesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
  end

  # ─── Token helpers ─────────────────────────────────────

  # Legacy payload shape — links already in inboxes.
  def legacy_token(user, email_type, expires_in: 90.days)
    Rails.application.message_verifier("email_unsubscribe").generate(
      { user_id: user.id, email_type: email_type },
      expires_in: expires_in
    )
  end

  # New payload shape — includes user_email_id + user_id (belt and suspenders).
  def email_token(user_email, expires_in: 90.days)
    Rails.application.message_verifier("email_unsubscribe").generate(
      { user_email_id: user_email.id, user_id: user_email.user_id },
      expires_in: expires_in
    )
  end

  def make_generic_run(event: nil)
    GenericEmailRun.create!(
      name: "Test run",
      email_type: "initial_invite",
      status: "pending",
      event: event,
      audience_filter: { "membership_status" => ["member"] }
    )
  end

  def make_user_email(type:, generic_run: nil)
    # Post-EventEmailRun consolidation: legacy "event_<type>" user_email types
    # all live under generic_email_run_id (the migration repointed historical
    # rows; new event-typed sends use the same FK). The validation requires
    # generic_email_run for both "generic" and EVENT_EMAIL_TYPES.
    run = generic_run
    run ||= make_event_attached_generic_run if UserEmail::EVENT_EMAIL_TYPES.include?(type)

    UserEmail.create!(
      user: @user,
      email_type: type,
      status: "sent",
      generated_body: "x",
      generic_email_run: run,
      digest_run: (type == "digest" ? make_digest_run : nil)
    )
  end

  def make_digest_run
    DigestRun.create!(status: "pending", frequency: "weekly", audience: "all")
  end

  def make_event_attached_generic_run
    GenericEmailRun.create!(
      name: "Test event-attached run",
      event: events(:launch_party),
      email_type: "save_the_date",
      status: "pending",
      audience_filter: {}
    )
  end

  # ─── one_click: new token shape ───────────────────────

  test "one_click with generic-with-event token flips event_notifications" do
    run = make_generic_run(event: events(:launch_party))
    email = make_user_email(type: "generic", generic_run: run)
    assert @user.event_notifications

    post one_click_unsubscribe_path(token: email_token(email)),
         params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_not @user.reload.event_notifications
    assert @user.marketing_notifications, "should not touch marketing flag"
  end

  test "one_click with generic-without-event token flips marketing_notifications and comment_notifications" do
    run = make_generic_run(event: nil)
    email = make_user_email(type: "generic", generic_run: run)
    assert @user.marketing_notifications

    post one_click_unsubscribe_path(token: email_token(email)),
         params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    @user.reload
    assert_not @user.marketing_notifications
    assert_not @user.comment_notifications
    assert @user.event_notifications, "should not touch event flag"
  end

  test "one_click with digest token sets email_frequency to off" do
    @user.update!(email_frequency: "daily")
    email = make_user_email(type: "digest")

    post one_click_unsubscribe_path(token: email_token(email)),
         params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_equal "off", @user.reload.email_frequency
  end

  # ─── one_click: legacy token shape (backward compat) ──

  test "one_click with legacy digest token still works" do
    @user.update!(email_frequency: "daily")
    post one_click_unsubscribe_path(token: legacy_token(@user, "digest")),
         params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_equal "off", @user.reload.email_frequency
  end

  test "one_click with legacy event token still flips event_notifications" do
    assert @user.event_notifications
    post one_click_unsubscribe_path(token: legacy_token(@user, "event")),
         params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_not @user.reload.event_notifications
  end

  test "one_click with legacy generic token flips marketing (best effort)" do
    assert @user.marketing_notifications
    post one_click_unsubscribe_path(token: legacy_token(@user, "generic")),
         params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_not @user.reload.marketing_notifications
  end

  # ─── one_click: error cases ───────────────────────────

  test "one_click without List-Unsubscribe body param returns 400" do
    email = make_user_email(type: "digest")
    post one_click_unsubscribe_path(token: email_token(email))
    assert_response :bad_request
  end

  test "one_click with expired token returns 410" do
    email = make_user_email(type: "digest")
    post one_click_unsubscribe_path(token: email_token(email, expires_in: -1.second)),
         params: { "List-Unsubscribe" => "One-Click" }
    assert_response :gone
  end

  test "one_click with tampered token returns 410" do
    post one_click_unsubscribe_path(token: "garbage-tampered-token"),
         params: { "List-Unsubscribe" => "One-Click" }
    assert_response :gone
  end

  test "one_click is idempotent — double unsubscribe does not error" do
    @user.update!(email_frequency: "daily")
    email = make_user_email(type: "digest")
    token = email_token(email)

    2.times do
      post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }
      assert_response :ok
    end

    assert_equal "off", @user.reload.email_frequency
  end

  # ─── GET show: MUST NOT mutate ────────────────────────

  test "GET show does not mutate state (guard against email prefetchers)" do
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: events(:launch_party)))
    token = email_token(email)

    3.times { get email_unsubscribe_path(token: token) }

    @user.reload
    assert @user.event_notifications, "event_notifications must not flip on GET"
    assert @user.marketing_notifications
    assert @user.comment_notifications
  end

  test "GET show renders 3-toggle preferences page for valid token" do
    email = make_user_email(type: "digest")
    get email_unsubscribe_path(token: email_token(email))

    assert_response :ok
    assert_select "h1", /preferences/i
    # Three toggle rows — one per category
    assert_select "button[role=switch]", count: 3
  end

  test "GET show highlights clicked category" do
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: nil))
    get email_unsubscribe_path(token: email_token(email))

    assert_response :ok
    # clicked category copy present
    assert_select "p", /You clicked unsubscribe/
  end

  test "GET show renders invalid page for tampered token" do
    get email_unsubscribe_path(token: "not-a-real-token")

    assert_response :ok
    assert_select "h1", "This link is no longer valid."
  end

  test "GET show renders invalid page for expired token" do
    email = make_user_email(type: "digest")
    get email_unsubscribe_path(token: email_token(email, expires_in: -1.second))

    assert_response :ok
    assert_select "h1", "This link is no longer valid."
  end

  # ─── PATCH update: per-category toggles ───────────────

  test "PATCH with category=events off flips event_notifications" do
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: events(:launch_party)))
    token = email_token(email)

    patch email_do_unsubscribe_path(token: token), params: { category: "events", value: "off" }

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: "events")
    assert_not @user.reload.event_notifications
  end

  test "PATCH with category=digests off sets email_frequency to off" do
    @user.update!(email_frequency: "weekly")
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: nil))
    token = email_token(email)

    patch email_do_unsubscribe_path(token: token), params: { category: "digests", value: "off" }

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: "digests")
    assert_equal "off", @user.reload.email_frequency
  end

  test "PATCH with category=all_others off flips marketing and comments and destroys comment subscriptions" do
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: nil))
    token = email_token(email)
    post_record = posts(:published_post)
    CommentSubscription.create!(user: @user, post: post_record)

    patch email_do_unsubscribe_path(token: token), params: { category: "all_others", value: "off" }

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: "all_others")
    @user.reload
    assert_not @user.marketing_notifications
    assert_not @user.comment_notifications
    assert_equal 0, @user.comment_subscriptions.count
  end

  test "PATCH with value=on re-subscribes" do
    @user.update!(event_notifications: false)
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: events(:launch_party)))

    patch email_do_unsubscribe_path(token: email_token(email)),
          params: { category: "events", value: "on" }

    assert @user.reload.event_notifications
  end

  test "PATCH with no category param uses the clicked email's category" do
    # Generic with event → should default to :events
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: events(:launch_party)))
    token = email_token(email)

    patch email_do_unsubscribe_path(token: token), params: { value: "off" }

    assert_not @user.reload.event_notifications
  end

  test "PATCH with expired token renders invalid page" do
    email = make_user_email(type: "digest")
    patch email_do_unsubscribe_path(token: email_token(email, expires_in: -1.second)),
          params: { category: "digests", value: "off" }

    assert_response :unprocessable_entity
    assert_select "h1", "This link is no longer valid."
  end

  test "PATCH is idempotent — toggle off twice stays off, no crash" do
    email = make_user_email(type: "generic", generic_run: make_generic_run(event: events(:launch_party)))
    token = email_token(email)

    2.times do
      patch email_do_unsubscribe_path(token: token), params: { category: "events", value: "off" }
    end

    assert_not @user.reload.event_notifications
  end

  # ─── No auth required ─────────────────────────────────

  test "show works without authentication" do
    email = make_user_email(type: "digest")
    get email_unsubscribe_path(token: email_token(email))
    assert_response :ok
  end

  test "update works without authentication" do
    email = make_user_email(type: "digest")
    token = email_token(email)
    patch email_do_unsubscribe_path(token: token), params: { category: "digests", value: "off" }
    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: "digests")
  end

  # ─── Digest re-subscribe remembers prior cadence ──────

  test "PATCH digest off then on restores previous cadence (weekly, not default daily)" do
    @user.update!(email_frequency: "weekly")
    email = make_user_email(type: "digest")
    token = email_token(email)

    patch email_do_unsubscribe_path(token: token), params: { category: "digests", value: "off" }
    assert_equal "off", @user.reload.email_frequency
    assert_equal "weekly", @user.previous_email_frequency

    patch email_do_unsubscribe_path(token: token), params: { category: "digests", value: "on" }
    assert_equal "weekly", @user.reload.email_frequency
  end

  test "PATCH digest on with no previous cadence falls back to DEFAULT_EMAIL_FREQUENCY" do
    @user.update!(email_frequency: "off", previous_email_frequency: nil)
    email = make_user_email(type: "digest")

    patch email_do_unsubscribe_path(token: email_token(email)),
          params: { category: "digests", value: "on" }

    assert_equal User::DEFAULT_EMAIL_FREQUENCY, @user.reload.email_frequency
  end

  # ─── Fallback redirect when category can't be resolved ──

  test "PATCH with no category param and no resolvable clicked category redirects to show" do
    # Legacy token with unknown email_type → legacy_email_type_to_category returns nil.
    token = Rails.application.message_verifier("email_unsubscribe").generate(
      { user_id: @user.id, email_type: "unknown_future_type" },
      expires_in: 90.days
    )

    patch email_do_unsubscribe_path(token: token)

    assert_redirected_to email_unsubscribe_path(token: token)
  end

  # ─── Deleted UserEmail fallback ───────────────────────

  test "show renders invalid page when UserEmail has been deleted and no user_id in payload" do
    email = make_user_email(type: "digest")
    token = Rails.application.message_verifier("email_unsubscribe").generate(
      { user_email_id: email.id },
      expires_in: 90.days
    )
    email.destroy!

    get email_unsubscribe_path(token: token)
    assert_response :ok
    assert_select "h1", "This link is no longer valid."
  end
end
