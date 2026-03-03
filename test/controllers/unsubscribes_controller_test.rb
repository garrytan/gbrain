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

  test "one_click with unknown email_type returns 200 but changes nothing" do
    @user.update!(email_frequency: "daily", event_notifications: true, comment_notifications: true)
    token = generate_token(@user, "unknown_type")

    post one_click_unsubscribe_path(token: token), params: { "List-Unsubscribe" => "One-Click" }

    assert_response :ok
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
end
