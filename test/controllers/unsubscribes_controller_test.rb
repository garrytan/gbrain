require "test_helper"

class UnsubscribesControllerTest < ActionDispatch::IntegrationTest
  setup do
    @user = users(:regular_user)
  end

  # ─── Helper ────────────────────────────────────────────

  def generate_token(user, email_type, expires_in: 90.days)
    Rails.application.message_verifier("email_unsubscribe").generate(
      { user_id: user.id, email_type: email_type },
      expires_in: expires_in
    )
  end

  # ─── Digest unsubscribe ────────────────────────────────

  test "one_click with valid digest token sets email_frequency to off" do
    @user.update!(email_frequency: "daily")
    token = generate_token(@user, "digest")

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_equal "off", @user.reload.email_frequency
  end

  # ─── Event unsubscribe ─────────────────────────────────

  test "one_click with valid event token sets event_notifications to false" do
    assert @user.event_notifications # default true
    token = generate_token(@user, "event")

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_not @user.reload.event_notifications
  end

  # ─── Comment unsubscribe ───────────────────────────────

  test "one_click with valid comment token disables notifications and destroys subscriptions" do
    @user.update!(comment_notifications: true)
    post_record = posts(:published_post)
    CommentSubscription.create!(user: @user, post: post_record)

    token = generate_token(@user, "comment")

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_not @user.reload.comment_notifications
    assert_equal 0, @user.comment_subscriptions.count
  end

  # ─── Error cases ───────────────────────────────────────

  test "one_click without List-Unsubscribe body param returns 400" do
    token = generate_token(@user, "digest")

    post one_click_unsubscribe_path(token: token)

    assert_response :bad_request
  end

  test "one_click with expired token returns 410" do
    token = generate_token(@user, "digest", expires_in: -1.second)

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :gone
  end

  test "one_click with tampered token returns 410" do
    post one_click_unsubscribe_path(token: "garbage-tampered-token"), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :gone
  end

  test "one_click with nonexistent user returns 410" do
    token = Rails.application.message_verifier("email_unsubscribe").generate(
      { user_id: -999, email_type: "digest" },
      expires_in: 90.days
    )

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :gone
  end

  # ─── Idempotency ───────────────────────────────────────

  test "one_click is idempotent — double unsubscribe does not error" do
    @user.update!(email_frequency: "daily")
    token = generate_token(@user, "digest")

    2.times do
      post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }
      assert_response :ok
    end

    assert_equal "off", @user.reload.email_frequency
  end

  # ─── Unknown email type ──────────────────────────────

  test "one_click with unknown email_type returns 410 and changes nothing" do
    @user.update!(email_frequency: "daily", event_notifications: true, comment_notifications: true)
    token = generate_token(@user, "unknown_type")

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :gone
    @user.reload
    assert_equal "daily", @user.email_frequency
    assert @user.event_notifications
    assert @user.comment_notifications
  end

  # ─── No auth required ─────────────────────────────────

  test "one_click works without authentication" do
    token = generate_token(@user, "digest")

    # No sign_in_as — request is unauthenticated
    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
  end

  # ─── Human-facing unsubscribe page (GET /unsubscribe/:token) ──

  test "show renders unsubscribe page for valid digest token" do
    token = generate_token(@user, "digest")

    get email_unsubscribe_path(token: token)

    assert_response :ok
    assert_select "h1", "Unsubscribe from the digest?"
    assert_select "button", "Yes, unsubscribe from the digest"
  end

  test "show renders expired page for invalid token" do
    get email_unsubscribe_path(token: "garbage-token")

    assert_response :ok
    assert_select "h1", "This link has expired."
    assert_select "p", /Unsubscribe links expire/
  end

  test "show renders expired page for expired token" do
    token = generate_token(@user, "digest", expires_in: -1.second)

    get email_unsubscribe_path(token: token)

    assert_response :ok
    assert_select "h1", "This link has expired."
  end

  test "show works without authentication" do
    token = generate_token(@user, "event")

    get email_unsubscribe_path(token: token)

    assert_response :ok
  end

  # ─── Browser unsubscribe (POST /unsubscribe/:token) ───

  test "unsubscribe with valid digest token sets email_frequency to off and redirects" do
    @user.update!(email_frequency: "daily")
    token = generate_token(@user, "digest")

    post email_do_unsubscribe_path(token: token)

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: 1)
    assert_equal "off", @user.reload.email_frequency
  end

  test "unsubscribe with valid event token sets event_notifications to false and redirects" do
    assert @user.event_notifications
    token = generate_token(@user, "event")

    post email_do_unsubscribe_path(token: token)

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: 1)
    assert_not @user.reload.event_notifications
  end

  test "unsubscribe with valid comment token disables notifications and redirects" do
    @user.update!(comment_notifications: true)
    post_record = posts(:published_post)
    CommentSubscription.create!(user: @user, post: post_record)
    token = generate_token(@user, "comment")

    post email_do_unsubscribe_path(token: token)

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: 1)
    assert_not @user.reload.comment_notifications
    assert_equal 0, @user.comment_subscriptions.count
  end

  test "unsubscribe with expired token renders expired page" do
    token = generate_token(@user, "digest", expires_in: -1.second)

    post email_do_unsubscribe_path(token: token)

    assert_response :unprocessable_entity
    assert_select "h1", "This link has expired."
  end

  test "unsubscribe shows confirmation message after redirect" do
    @user.update!(email_frequency: "daily")
    token = generate_token(@user, "digest")

    post email_do_unsubscribe_path(token: token)
    follow_redirect!

    assert_response :ok
    assert_select "h1", "Successfully unsubscribed from the digest."
    assert_select "p", /Digest emails will no longer be sent/
  end

  test "unsubscribe works without authentication" do
    token = generate_token(@user, "digest")

    post email_do_unsubscribe_path(token: token)

    assert_redirected_to email_unsubscribe_path(token: token, unsubscribed: 1)
  end

  # ─── Route isolation ───────────────────────────────────

  test "one_click route is not shadowed by browser unsubscribe route" do
    token = generate_token(@user, "digest")

    # RFC 8058 endpoint should still work — different path segment count
    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
    assert_equal "off", @user.reload.email_frequency
  end
end
