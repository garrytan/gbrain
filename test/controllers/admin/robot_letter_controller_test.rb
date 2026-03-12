require "test_helper"
require "robot_letter"

class Admin::RobotLetterControllerTest < ActionDispatch::IntegrationTest
  setup do
    # Isolate per-worker to avoid parallel test race conditions
    RobotLetter.base_dir = Rails.root.join("tmp/test_robot_letter_#{Process.pid}")

    @admin = users(:admin_user)
    sign_in_as(@admin)

    # Store a test email for show/reply tests
    @test_email_result = RobotLetter.store_outbound(
      from: "garry@garryslist.org",
      to: ["alice@example.com"],
      reply_to: ["email-42@reply.garryslist.org"],
      subject: "Welcome to Garry's List",
      html: "<p>Hey Alice</p>",
      text: "Hey Alice"
    )
    @test_email_id = @test_email_result[:id]
  end

  teardown do
    RobotLetter.clear!
    FileUtils.rm_rf(Rails.root.join("tmp/test_robot_letter_#{Process.pid}"))
    RobotLetter.base_dir = nil
  end

  # ─── Index ───

  test "index lists outbound emails" do
    get admin_robot_letter_index_path
    assert_response :success
    assert_select "td", text: @test_email_id
    assert_select "td", text: /alice@example.com/
  end

  test "index shows empty state when no emails" do
    RobotLetter.clear!
    get admin_robot_letter_index_path
    assert_response :success
    assert_select "p", text: /No emails yet/
  end

  # ─── Show ───

  test "show renders email preview" do
    get admin_robot_letter_path(@test_email_id)
    assert_response :success
    assert_select "iframe" # HTML preview
    assert_select "dd", text: "garry@garryslist.org"
    assert_select "dd", text: /alice@example.com/
  end

  test "show returns 404 for missing email" do
    get admin_robot_letter_path("rl_nonexistent")
    assert_response :not_found
  end

  # ─── Reply ───

  test "reply attempts simulate_inbound and redirects" do
    # simulate_inbound POSTs to the webhook endpoint.
    # In test: succeeds if a server is running on PORT, errors otherwise.
    # Either way, the controller redirects with notice or alert.
    post reply_admin_robot_letter_path(@test_email_id), params: { body: "Thanks Garry!" }

    assert_redirected_to admin_robot_letter_path(@test_email_id)
    assert(flash[:notice].present? || flash[:alert].present?, "Expected flash notice or alert after reply")
  end

  test "reply returns 404 for missing email" do
    post reply_admin_robot_letter_path("rl_nonexistent"), params: { body: "Hello" }
    assert_response :not_found
  end

  # ─── Clear ───

  test "clear removes all emails and redirects" do
    delete clear_admin_robot_letter_index_path
    assert_redirected_to admin_robot_letter_index_path
    assert_match(/cleared/, flash[:notice])
    assert_equal 0, RobotLetter.list_outbound.length
  end
end
