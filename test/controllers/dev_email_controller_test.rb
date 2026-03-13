require "test_helper"
require "robot_letter"

class DevEmailControllerTest < ActionDispatch::IntegrationTest
  setup do
    RobotLetter.base_dir = Rails.root.join("tmp/test_robot_letter_#{Process.pid}")

    @result = RobotLetter.store_outbound(
      from: "garry@garryslist.org",
      to: ["alice@example.com"],
      reply_to: ["email-42@reply.garryslist.org"],
      subject: "Welcome to Garry's List",
      html: '<p>Hey Alice</p><a href="http://localhost:3000/auth/magic_link/abc123">Sign in</a>',
      text: "Hey Alice"
    )
    @email_id = @result[:id]
  end

  teardown do
    RobotLetter.clear!
    FileUtils.rm_rf(Rails.root.join("tmp/test_robot_letter_#{Process.pid}"))
    RobotLetter.base_dir = nil
  end

  # ─── Index ───

  test "index lists outbound emails without authentication" do
    get dev_email_index_path
    assert_response :success
    assert_includes response.body, @email_id
    assert_includes response.body, "alice@example.com"
  end

  test "index shows empty state when no emails" do
    RobotLetter.clear!
    get dev_email_index_path
    assert_response :success
    assert_includes response.body, "No emails yet"
  end

  # ─── Show ───

  test "show renders email preview inline without authentication" do
    get dev_email_preview_path(@email_id)
    assert_response :success
    assert_select "div.email-body-content" # inline HTML (no iframe)
    assert_includes response.body, "Hey Alice"
    assert_includes response.body, 'target="_blank"'
    assert_includes response.body, "Resend Robot"
    assert_includes response.body, "alice@example.com"
    assert_includes response.body, "Simulate Reply"
  end

  test "show renders text-only email in pre tag" do
    text_only = RobotLetter.store_outbound(
      from: "garry@garryslist.org",
      to: ["bob@example.com"],
      subject: "Text only",
      text: "Plain text body"
    )
    get dev_email_preview_path(text_only[:id])
    assert_response :success
    assert_select "pre", "Plain text body"
  end

  test "show renders empty state when no body" do
    empty = RobotLetter.store_outbound(
      from: "garry@garryslist.org",
      to: ["bob@example.com"],
      subject: "Empty"
    )
    get dev_email_preview_path(empty[:id])
    assert_response :success
    assert_select "div.empty", "No email body"
  end

  test "show returns 404 for missing email" do
    get dev_email_preview_path("rl_nonexistent")
    assert_response :not_found
  end

  # ─── Reply ───

  test "reply attempts simulate_inbound and redirects" do
    post dev_email_reply_path(@email_id), params: { body: "Thanks Garry!" }
    assert_redirected_to dev_email_preview_path(@email_id)
    assert(flash[:notice].present? || flash[:alert].present?, "Expected flash notice or alert after reply")
  end

  test "reply returns 404 for missing email" do
    post dev_email_reply_path("rl_nonexistent"), params: { body: "Hello" }
    assert_response :not_found
  end

  # ─── Clear ───

  test "clear removes all emails and redirects" do
    delete dev_email_clear_path
    assert_redirected_to dev_email_index_path
    assert_match(/cleared/, flash[:notice])
    assert_equal 0, RobotLetter.list_outbound.length
  end
end
